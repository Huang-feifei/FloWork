/** Real built renderer + preload + native design guest; no model calls or real user data. */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, nativeImage, webContents, type WebContents, WebContentsView } from "electron";
import type { DesignPreviewImage } from "../../src/shared/design";
import { Backend } from "../../src/core/backend";
import { registerIpc } from "../../src/main/ipc";
import { registerDesignPreviewScheme } from "../../src/main/design-preview";
import { createUtilitySpawner } from "../../src/main/spawn";

const work = process.env.FLOWORK_DESIGN_TEST_DIR!;
const build = process.env.FLOWORK_DESIGN_TEST_OUT!;
const project = join(work, "project");
const appPage = pathToFileURL(join(build, "renderer/index.html")).href;
app.setPath("userData", join(work, "data/electron"));
registerDesignPreviewScheme();

const backend = new Backend({ shell: "electron", version: "0.0.0", spawnWorker: createUtilitySpawner(join(build, "main/pi-worker.js")) });
let win: BrowserWindow | undefined;
let approvals = 0;
let rendererProjectId = "";

const run = <T = unknown>(code: string): Promise<T> => win!.webContents.executeJavaScript(code);
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until<T>(check: () => T | Promise<T>, message: string): Promise<NonNullable<T>> {
	for (let i = 0; i < 160; i++) {
		const value = await check();
		if (value) return value;
		await pause(80);
	}
	throw new Error(message);
}
async function click(name: string): Promise<void> {
	await run(`(() => {
		const button = [...document.querySelectorAll('button')].find(el => el.getAttribute('aria-label') === ${JSON.stringify(name)} || el.textContent?.trim() === ${JSON.stringify(name)});
		if (!button || button.disabled) throw new Error(${JSON.stringify(`找不到按钮：${name}`)});
		button.click();
	})()`);
}
const guests = (): WebContents[] => webContents.getAllWebContents().filter(item => item.getURL().startsWith("flowork-design://"));

app.whenReady().then(async () => {
	const added = await backend.projects.add([resolve(project)]);
	rendererProjectId = added.result.added[0]!.id;
	registerIpc(backend, () => win, () => undefined, url => url === appPage, () => undefined, async () => ++approvals > 1);
	win = new BrowserWindow({ width: 1440, height: 900, show: false, webPreferences: {
		preload: join(build, "preload/index.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false,
		additionalArguments: ["--flowork-ui-screenshot"], backgroundThrottling: false,
	} });
	await win.loadURL(appPage);
	win.showInactive();
	await until(() => run<boolean>(`window.__floworkStore?.getState().projects.projects.some(p => p.id === ${JSON.stringify(rendererProjectId)})`), "测试项目未加载");
	await run(`window.__floworkStore.setState({ activeProjectId: ${JSON.stringify(rendererProjectId)}, cwd: ${JSON.stringify(project)}, connecting: false, handleId: 'design-test-session', sendPrompt: async () => { throw new Error('不能自动发送'); } })`);
	await click("设计画布");
	await until(() => run<boolean>(`!!document.querySelector('button[aria-label="新建设计"]')`), "设计页没有新建入口");
	await click("新建设计");
	await until(() => run<boolean>(`!!document.querySelector('[role="dialog"] input')`), "未打开新建对话框");
	await run(`(() => { const dialog = document.querySelector('[role="dialog"]'); dialog.querySelector('input').value = '测试设计'; [...dialog.querySelectorAll('button')].find(b => b.textContent.trim() === '确定').click(); })()`);
	await until(() => run<boolean>(`!!document.querySelector('.fw-design-open')`), "新建设计后未打开画框");
	const home = join(project, "测试设计.vetd", "frames/home.tsx");
	assert.ok((await readFile(home, "utf8")).includes("export default"));
	assert.equal(guests().length, 0, "打开设计时不能自动启动访客");
	await click("启用实时预览");
	await until(async () => approvals === 1 && await run<boolean>(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '启用实时预览')`), "拒绝确认后未恢复快照模式");
	assert.equal(guests().length, 0, "拒绝授权后不得运行画框");
	await run(`void window.floworkDesignPreview.onState(state => { window.designTestState = state; })`);
	await click("启用实时预览");
	await until(() => run<boolean>(`document.querySelector('.fw-design-live-viewport')?.dataset.designPreviewState === 'ready'`), "沙箱预览未进入 ready");
	const guestReady = async (expected?: string) => {
		for (const guest of guests()) {
			const content = await guest.executeJavaScript(`document.querySelector('#root h1')?.textContent`).catch(() => null) as string | null;
			if (content && (!expected || content.includes(expected))) return guest;
		}
		return undefined;
	};
	const guest = await until(() => guestReady(), "React 启动后未渲染真实内容");
	assert.equal(await guest.executeJavaScript(`typeof window.require + '/' + typeof window.floworkTransport + '/' + typeof window.floworkDesignPreview`), "undefined/undefined/undefined");
	assert.equal(await guest.executeJavaScript(`fetch('http://127.0.0.1:9/design-test').then(() => 'allowed', () => 'blocked')`), "blocked");
	const native = await until(() => win?.contentView.children.find((view): view is WebContentsView => view instanceof WebContentsView && view.webContents === guest && view.getVisible()), "访客没有出现在设计预览视口");
	const bounds = native.getBounds();
	assert.ok(bounds.width > 200);
	await assert.rejects(run(`window.floworkDesignPreview.capture('stale-owner')`), /尚不可截图/);
	await click("新建设计");
	await until(() => !native.getVisible(), "对话框没有遮挡原生预览");
	await assert.rejects(run(`window.floworkDesignPreview.capture(window.designTestState.owner)`), /尚不可截图/);
	await click("取消");
	await until(() => native.getVisible(), "对话框关闭后没有恢复预览");
	// A known frame color lets us verify the screenshot contains rendered guest pixels, not a blank image or the host window.
	await guest.executeJavaScript(`document.body.style.background = '#123456'; document.getElementById('root').style.visibility = 'hidden';`);
	await pause(100);
	await click("截图让 AI 调整");
	await until(() => run<boolean>(`!!document.querySelector('#conversation-tools .fw-design-view') && document.querySelector('textarea[aria-label="输入任务"]')?.value.includes('测试设计.vetd/frames/home.tsx')`), "未在当前会话准备 AI 草稿与右侧设计面板");
	assert.equal(approvals, 2, "同窗口同设计换面板不应重复询问");
	assert.equal(await run<number>(`window.__floworkStore.getState().messages.length`), 0, "不能自动发送草稿");
	const images = await run<DesignPreviewImage[]>(`window.__floworkStore.getState().pendingImages`);
	assert.equal(images.length, 1, "截图应成为一张待发送附件");
	const imageBytes = Buffer.from(images[0]!.data, "base64");
	assert.ok(imageBytes.length > 0 && imageBytes.length <= 2 * 1024 * 1024);
	const screenshot = nativeImage.createFromBuffer(imageBytes);
	const size = screenshot.getSize();
	assert.ok(size.width > 0 && Math.max(size.width, size.height) <= 1600);
	assert.ok(Math.abs(size.width / size.height - bounds.width / bounds.height) < 0.04, "截图宽高比应匹配画框而非主窗口");
	const pixel = screenshot.crop({ x: Math.floor(size.width / 2), y: Math.floor(size.height / 2), width: 1, height: 1 }).toBitmap();
	assert.deepEqual([...pixel.subarray(0, 3)], [0x56, 0x34, 0x12], "截图应捕获当前原生预览的实际像素");
	const draft = await run<string>(`document.querySelector('textarea[aria-label="输入任务"]').value`);
	assert.match(draft, /附图是刚截取的当前实时预览/);
	await click("让 AI 调整");
	await until(() => run<boolean>(`document.querySelector('textarea[aria-label="输入任务"]').value.split('请修改设计画框').length === 3`), "纯文字调整未加入草稿");
	assert.equal(await run<number>(`window.__floworkStore.getState().pendingImages.length`), 1, "纯文字调整不应添加或清除附件");
	const pickGuest = await until(() => guestReady(), "切换到会话旁后未恢复实时预览");
	const pickView = await until(() => win?.contentView.children.find((view): view is WebContentsView => view instanceof WebContentsView && view.webContents === pickGuest && view.getVisible()), "未显示会话右侧实时预览");
	await pickGuest.executeJavaScript(`(() => {
		document.getElementById('root').style.visibility = 'hidden';
		const button = document.createElement('button');
		button.id = 'prototype-save';
		button.innerHTML = '<span>保存设计</span>';
		button.style.cssText = 'position:fixed;left:25%;top:25%;width:50%;height:30%;background:#123456;color:white';
		button.onclick = () => { document.body.dataset.clicked = 'yes'; };
		document.body.append(button);
	})()`);
	async function beginPick() {
		await click("点选元素");
		await until(() => run<boolean>(`!!document.querySelector('.fw-design-pick-hint')`), "点选模式未显示提示");
		await pause(120);
	}
	await assert.rejects(run(`window.floworkDesignPreview.pickElement('stale-owner')`), /尚不可截图/);
	await beginPick();
	await click("取消点选");
	await until(async () => !await run<boolean>(`!!document.querySelector('.fw-design-pick-hint')`), "按钮未退出点选");
	await beginPick();
	pickGuest.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
	pickGuest.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
	await until(async () => !await run<boolean>(`!!document.querySelector('.fw-design-pick-hint')`), "Esc 未退出点选");
	await beginPick();
	await click("新建设计");
	await until(async () => !pickView.getVisible() && !await run<boolean>(`!!document.querySelector('.fw-design-pick-hint')`), "弹窗遮挡时应取消点选");
	await click("取消");
	await until(() => pickView.getVisible(), "取消弹窗后未恢复预览");
	assert.equal(await run<number>(`window.__floworkStore.getState().pendingImages.length`), 1, "取消点选不能添加附件");
	await beginPick();
	const dims = pickView.getBounds();
	const point = { x: Math.floor(dims.width / 2), y: Math.floor(dims.height * 0.4) };
	pickGuest.sendInputEvent({ ...point, type: "mouseDown", button: "left", clickCount: 1 });
	pickGuest.sendInputEvent({ ...point, type: "mouseUp", button: "left", clickCount: 1 });
	await until(() => run<boolean>(`document.querySelector('textarea[aria-label="输入任务"]')?.value.includes('prototype-save')`), "没有把点中的按钮信息加入草稿");
	assert.equal(await pickGuest.executeJavaScript(`document.body.dataset.clicked ?? ''`), "", "点选不能触发原型按钮");
	const picked = await run<DesignPreviewImage[]>(`window.__floworkStore.getState().pendingImages`);
	assert.equal(picked.length, 2);
	const marked = nativeImage.createFromBuffer(Buffer.from(picked[1]!.data, "base64"));
	const markedSize = marked.getSize();
	const pixels = marked.toBitmap();
	const markerAt = (x: number, y: number) => {
		const offset = (markedSize.width * y + x) * 4;
		return pixels[offset] === 0xeb && pixels[offset + 1] === 0x63 && pixels[offset + 2] === 0x25;
	};
	assert.ok(Array.from({ length: 7 }, (_, i) => i + Math.floor(markedSize.height * .25) - 5).some(y => markerAt(Math.floor(markedSize.width / 2), y)), "截图蓝框应对准按钮顶边");
	assert.equal(await run<number>(`window.__floworkStore.getState().messages.length`), 0, "点选不得自动发送");
	pickGuest.sendInputEvent({ ...point, type: "mouseDown", button: "left", clickCount: 1 });
	pickGuest.sendInputEvent({ ...point, type: "mouseUp", button: "left", clickCount: 1 });
	await until(() => pickGuest.executeJavaScript(`document.body.dataset.clicked === 'yes'`), "退出点选后没有恢复原型交互");
	await writeFile(home, 'export default function Scene(){return <h1 className="text-red-600">画框已经更新</h1>;}\n', "utf8");
	const updated = await until(() => guestReady("画框已经更新"), "修改 TSX 后预览没有自动刷新");
	const color: string = await updated.executeJavaScript(`getComputedStyle(document.querySelector('h1')).color`);
	assert.ok(color.startsWith("oklch(") || color.startsWith("rgb(220,"), `Tailwind 颜色没有生效：${color}`);
	await writeFile(home, 'export default function broken(){ return <p>;', 'utf8');
	await until(() => run<boolean>(`document.querySelector('.fw-design-live-viewport')?.dataset.designPreviewState === 'error'`), "源码错误未显示可读诊断");
	await writeFile(home, 'export default function repaired(){ return <h1>已修复</h1>; }', 'utf8');
	await run(`window.__floworkStore.getState().refreshFiles()`);
	await until(() => guestReady("已修复"), "AI 修改后的文件刷新没有恢复预览");
	// Interaction mode: click-through routing, device presets, toolbar navigation and lock toggle.
	await writeFile(home, `import { Link, useLocation } from "react-router";
export default function Scene() {
	const location = useLocation();
	return <div><h1>交互测试</h1><span id="path">{location.pathname}</span><Link id="go" to="/detail">打开详情</Link><Link id="to-settings" to="/settings">打开设置</Link><button id="count" onClick={() => { const el = document.getElementById('count'); if (el) el.textContent = String(Number(el.textContent) + 1); }}>0</button></div>;
}
`, 'utf8');
	const interactive = await until(() => guestReady("交互测试"), "交互测试源码没有编译预览");
	const interactiveView = await until(() => win?.contentView.children.find((view): view is WebContentsView => view instanceof WebContentsView && view.webContents === interactive && view.getVisible()), "交互测试找不到可见预览视图");
	await until(() => run<boolean>(`document.querySelector('[aria-label="交互模式"]')?.getAttribute('aria-pressed') === 'true'`), "交互模式默认应开启");
	const setSelect = async (label: string, value: string) => run(`(() => {
		const el = document.querySelector('select[aria-label=${JSON.stringify(label)}]');
		if (!el) throw new Error('找不到下拉框：${label}');
		Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
		el.dispatchEvent(new Event('change', { bubbles: true }));
	})()`);
	const presetFit = interactiveView.getBounds();
	await setSelect("设备预设", "phone");
	await until(() => { const b = interactiveView.getBounds(); return b.height > b.width * 1.2; }, "手机设备预设未改变预览视口比例");
	await setSelect("设备预设", "fit");
	await until(() => { const b = interactiveView.getBounds(); return Math.abs(b.width / b.height - presetFit.width / presetFit.height) < 0.04; }, "恢复适应画框未恢复预览比例");
	const clickGuestLink = async (id = "go") => {
		const center = await interactive.executeJavaScript(`(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`) as { x: number; y: number };
		const zoom = interactive.getZoomFactor();
		const point = { x: Math.max(1, Math.round(center.x * zoom)), y: Math.max(1, Math.round(center.y * zoom)) };
		interactive.sendInputEvent({ ...point, type: "mouseDown", button: "left", clickCount: 1 });
		interactive.sendInputEvent({ ...point, type: "mouseUp", button: "left", clickCount: 1 });
	};
	await click("交互模式");
	await until(() => run<boolean>(`document.querySelector('[aria-label="交互模式"]')?.getAttribute('aria-pressed') === 'false'`), "交互模式未关闭");
	await clickGuestLink();
	await pause(180);
	assert.equal(await interactive.executeJavaScript(`document.getElementById('path')?.textContent`), "/", "关闭交互模式后点击不应跳转");
	await click("交互模式");
	await until(() => run<boolean>(`document.querySelector('[aria-label="交互模式"]')?.getAttribute('aria-pressed') === 'true'`), "交互模式未重新开启");
	await clickGuestLink();
	await until(() => interactive.executeJavaScript(`document.getElementById('path')?.textContent === '/detail'`), "交互模式点击 Link 未跳转到 /detail");
	await until(() => run<boolean>(`document.querySelector('button[aria-label="后退"]')?.disabled === false`), "跳转后后退按钮未启用");
	await click("后退");
	await until(() => interactive.executeJavaScript(`document.getElementById('path')?.textContent === '/'`), "后退未回到首页路由");
	await click("前进");
	await until(() => interactive.executeJavaScript(`document.getElementById('path')?.textContent === '/detail'`), "前进未回到 /detail");
	await click("回到首页");
	await until(() => interactive.executeJavaScript(`document.getElementById('path')?.textContent === '/'`), "回到首页按钮未恢复首页路由");
	await clickGuestLink();
	await until(() => interactive.executeJavaScript(`document.getElementById('path')?.textContent === '/detail'`), "首页跳转失败");
	await interactive.executeJavaScript(`window.__beforeReload = 1`);
	await click("刷新预览");
	await until(() => interactive.executeJavaScript(`typeof window.__beforeReload === "undefined" && document.getElementById('path')?.textContent === '/detail'`), "刷新后未保留当前路由");
	// Multi-frame routing: other frames in the same .vetd compile into /<frameId>/*.
	const designDir = join(project, "测试设计.vetd");
	await writeFile(join(designDir, "frames/settings.tsx"), `import { Link, useLocation } from "react-router";\nexport default function Settings() { const location = useLocation(); return <div><h1>设置画框</h1><span id="path">{location.pathname}</span><Link id="back-home" to="/">返回首页</Link></div>; }\n`, "utf8");
	const manifest = JSON.parse(await readFile(join(designDir, "design.json"), "utf8")) as { frames: Array<Record<string, unknown>> };
	manifest.frames.push({ id: "settings", file: "frames/settings.tsx", x: 0, y: 1100, width: 900, height: 700, title: "设置画框" });
	await writeFile(join(designDir, "design.json"), JSON.stringify(manifest, null, 2), "utf8");
	await run(`window.__floworkStore.getState().refreshFiles()`);
	await until(() => interactive.executeJavaScript(`!!document.getElementById("to-settings") && document.getElementById("path")?.textContent === "/"`), "多画框重编译后未回到首页");
	await clickGuestLink("to-settings");
	await until(() => interactive.executeJavaScript(`document.querySelector("#root h1")?.textContent === "设置画框" && document.getElementById("path")?.textContent === "/settings"`), "跨画框 Link 未跳转到设置画框");
	await until(() => run<boolean>(`document.querySelector(".fw-design-nav-path")?.textContent?.includes("/settings") === true`), "导航栏未显示跨画框路由");
	await click("后退");
	await until(() => interactive.executeJavaScript(`document.querySelector("#root h1")?.textContent === "交互测试" && document.getElementById("path")?.textContent === "/"`), "跨画框后退未回到首页画框");
	await click("前进");
	await until(() => interactive.executeJavaScript(`document.querySelector("#root h1")?.textContent === "设置画框"`), "跨画框前进未回到设置画框");
	await clickGuestLink("back-home");
	await until(() => interactive.executeJavaScript(`document.querySelector("#root h1")?.textContent === "交互测试" && document.getElementById("path")?.textContent === "/"`), "设置画框回到首页 Link 未生效");
	console.log("✓ 设计多画框路由：跨画框 Link、后退 / 前进与导航路径");
	console.log("✓ 设计交互模式：点击跳转、后退/前进/首页/刷新与设备预设");
	await click("关闭实时预览");
	await until(() => guests().length === 0, "关闭预览后访客未释放");
	await run(`window.__floworkStore.getState().openSessionIn(${JSON.stringify(rendererProjectId)})`);
	await until(() => run<boolean>(`!!window.__floworkStore.getState().handleId && window.__floworkStore.getState().handleId !== 'design-test-session'`), "未打开用于斜杠菜单回归的真实会话");
	await run(`(() => {
		const input = document.querySelector('textarea[aria-label="输入任务"]');
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '/');
		input.dispatchEvent(new Event('input', { bubbles: true }));
		input.focus();
	})()`);
	await until(() => run<boolean>(`document.querySelector('.fw-slash-list button')?.textContent.includes('/skill:flowork-ui-design')`), "输入 / 后没有优先展示内置设计技能");
	await run(`document.querySelector('textarea[aria-label="输入任务"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))`);
	assert.equal(await run(`document.querySelector('textarea[aria-label="输入任务"]').value`), "/skill:flowork-ui-design ");
	console.log("DESIGN DESKTOP OK（创建 / 显式授权 / TSX 渲染 / 截图、点选元素与标记草稿 / 热更新 / 访客隔离与回收 / 输入斜杠补全技能）");
	await backend.shutdown();
	app.exit(0);
}).catch(async (error) => {
	console.error(error);
	if (win && !win.isDestroyed()) console.error(await run(`document.querySelector('main')?.innerText`).catch(() => ""));
	await backend.shutdown().catch(() => undefined);
	app.exit(1);
});
