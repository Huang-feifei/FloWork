/** Real built renderer + preload + native design guest; no model calls or real user data. */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, webContents, type WebContents, WebContentsView } from "electron";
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
	assert.ok(native.getBounds().width > 200);
	await click("新建设计");
	await until(() => !native.getVisible(), "对话框没有遮挡原生预览");
	await click("取消");
	await until(() => native.getVisible(), "对话框关闭后没有恢复预览");
	await click("让 AI 调整");
	await until(() => run<boolean>(`!!document.querySelector('#conversation-tools .fw-design-view') && document.querySelector('textarea[aria-label="输入任务"]')?.value.includes('测试设计.vetd/frames/home.tsx')`), "未在当前会话准备 AI 草稿与右侧设计面板");
	assert.equal(approvals, 2, "同窗口同设计换面板不应重复询问");
	assert.equal(await run<number>(`window.__floworkStore.getState().messages.length`), 0, "不能自动发送草稿");
	await until(() => guestReady(), "切换到会话旁后未恢复实时预览");
	await writeFile(home, 'export default function Scene(){return <h1 className="text-red-600">画框已经更新</h1>;}\n', "utf8");
	const updated = await until(() => guestReady("画框已经更新"), "修改 TSX 后预览没有自动刷新");
	const color: string = await updated.executeJavaScript(`getComputedStyle(document.querySelector('h1')).color`);
	assert.ok(color.startsWith("oklch(") || color.startsWith("rgb(220,"), `Tailwind 颜色没有生效：${color}`);
	await writeFile(home, 'export default function broken(){ return <p>;', 'utf8');
	await until(() => run<boolean>(`document.querySelector('.fw-design-live-viewport')?.dataset.designPreviewState === 'error'`), "源码错误未显示可读诊断");
	await writeFile(home, 'export default function repaired(){ return <h1>已修复</h1>; }', 'utf8');
	await run(`window.__floworkStore.getState().refreshFiles()`);
	await until(() => guestReady("已修复"), "AI 修改后的文件刷新没有恢复预览");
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
	console.log("DESIGN DESKTOP OK（创建 / 显式授权 / TSX 渲染 / AI 草稿 / 热更新 / 访客隔离与回收 / 输入斜杠补全技能）");
	await backend.shutdown();
	app.exit(0);
}).catch(async (error) => {
	console.error(error);
	if (win && !win.isDestroyed()) console.error(await run(`document.querySelector('main')?.innerText`).catch(() => ""));
	await backend.shutdown().catch(() => undefined);
	app.exit(1);
});
