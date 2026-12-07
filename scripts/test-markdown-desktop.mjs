/** 生产 CSP 下的真实 Electron Markdown / 会话产物回归；隔离 HOME / agent / data，不调用模型。 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import electron from "electron";
import { root } from "./runtime.mjs";

const work = mkdtempSync(join(tmpdir(), "flowork-markdown-"));
try {
	for (const dir of ["home", "data", "agent", "project/docs", "project/images", "outside"]) mkdirSync(join(work, dir), { recursive: true });
	const project = join(work, "project");
	writeFileSync(join(project, "docs/README.md"), '![local](../images/a%20b.png)\n\n<img src="../images/shape.svg" width="12">\n\n![missing](missing.png)\n\n```js\nconst number = 42;\n```');
	writeFileSync(join(project, "images/a b.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=", "base64"));
	writeFileSync(join(project, "images/shape.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12" fill="green"/></svg>');
	writeFileSync(join(project, "images/large.png"), Buffer.alloc(8 * 1024 * 1024 + 1));
	writeFileSync(join(work, "outside/secret.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
	writeFileSync(join(work, "outside/secret.csv"), "must not read");
	writeFileSync(join(project, "docs/report.csv"), '\uFEFFname,note\r\n"中文,引号","跨\n行"\r\n公式,=1+2\r\n图标,<img>\r\n');
	writeFileSync(join(project, "docs/large.csv"), "name,value\n".repeat(80_000));
	writeFileSync(join(project, "images/broken.png"), "not a raster image");
	// Windows 无需创建文件 symlink 的管理员权限：目录 junction 同样覆盖真实路径越界。
	symlinkSync(join(work, "outside"), join(project, "escape"), process.platform === "win32" ? "junction" : "dir");
	const steps = [{ js: `(async () => {
		const store = window.__floworkStore;
		if (!store) throw new Error("未加载截图测试桥");
		const csp = document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content;
		if (!csp?.includes("img-src 'self' data: blob:") || /img-src[^;]*https?:/.test(csp)) throw new Error("未使用受限的生产 CSP");
		if (document.querySelector('link[rel="modulepreload"][href*="code-highlight-"]')) throw new Error("未打开代码块时提前加载高亮依赖");
		const root = ${JSON.stringify(project)};
		const call = (path) => window.floworkTransport.request("workspace.image", {root, path}).then(JSON.parse);
		for (const path of ["../outside/secret.svg", "escape/secret.svg", "docs/README.md", "images/large.png"]) {
			let rejected = false; try { await call(path); } catch { rejected = true; }
			if (!rejected) throw new Error("未拒绝图片路径：" + path);
		}
		store.setState({view:"chat",activeProjectId:"markdown-fixture",cwd:root,handleId:null,state:null,preview:"docs/README.md",previewHostId:null,connecting:false,railVisible:false,messages:[]});
		const wait = async (check, message) => {
			const deadline = Date.now() + 8000;
			while (Date.now() < deadline) {
				const value = check(); if (value) return value;
				await new Promise(r => setTimeout(r, 70));
			}
			throw new Error(message);
		};
		await wait(() => {
			const imgs = [...document.querySelectorAll('.markdown-doc img')];
			return imgs.length === 2 && imgs.every(i => i.src.startsWith('data:image/') && i.complete && i.naturalWidth > 0)
				&& document.querySelector('.markdown-doc')?.textContent.includes('图片不可用')
				&& document.querySelector('.markdown-doc pre code span');
		}, '生产 CSP 下 Markdown 图片未完成加载');
		let escaped = false;
		try { await window.floworkTransport.request('workspace.read', { root, path: 'escape/secret.csv' }); } catch { escaped = true; }
		if (!escaped) throw new Error('未拦截通过 junction 读取工作区外 CSV');
		const user = { role: 'user', content: [], timestamp: 1 };
		const write = (id, path, created) => [
			{ role:'assistant', content:[{ type:'toolCall', id, name:'write', arguments:{path} }], timestamp:1 },
			{ role:'toolResult', toolCallId:id, toolName:'write', content:[], details:{ created, diff: '+test' }, timestamp:1 },
		];
		store.setState({ handleId: 'artifact-session', preview: null, rightPanel: 'session', messages: [user, ...write('old','old.csv', true), user,
			...write('new1','docs/report.csv',true), ...write('new2','images/a b.png',true), ...write('edit','docs/README.md',false)] });
		const outputs = '[aria-label="本轮产物"]';
		const table = () => document.querySelector('table[aria-label="CSV 表格预览"]');
		const artifact = (path) => document.querySelector(outputs + ' button[title="' + path + '"]');
		await wait(() => artifact('docs/report.csv'), '产物没有出现在会话文件面板');
		if (!artifact('images/a b.png') || artifact('old.csv') || artifact('docs/README.md')) throw new Error('本轮产物分组不正确');
		artifact('docs/report.csv').click();
		await wait(() => table()?.textContent.includes('中文,引号') && table()?.textContent.includes('=1+2') && table()?.textContent.includes('<img>'), 'CSV 未按纯文本显示表格');
		if (table().querySelector('img')) throw new Error('CSV 不应执行标签');
		const clickText = (text) => [...document.querySelectorAll('main button')].find(button => button.textContent.trim() === text)?.click();
		clickText('源码');
		await wait(() => document.querySelector('.cm-editor'), 'CSV 未切回源码');
		clickText('本会话的修改 1');
		await wait(() => !table() && document.querySelector('main')?.textContent.includes('+test'), '原有 diff 未保留');
		artifact('images/a b.png').click();
		await wait(() => document.querySelector('img[alt^="图片预览："]')?.naturalWidth > 0, '位图未直接预览');
		artifact('images/a b.png').parentElement.querySelector('button[title="把路径引用到输入框"]').click();
		await wait(() => document.querySelector('textarea[aria-label="输入任务"]')?.value.includes('images/a b.png'), '产物路径没有加入草稿');
		store.getState().openPreview('docs/large.csv');
		await wait(() => !table() && document.querySelector('main')?.textContent.includes('不能在此编辑或查看表格预览'), '截断 CSV 应只显示源码');
		store.getState().openPreview('images/broken.png');
		await wait(() => document.querySelector('[role="alert"]')?.textContent.includes('图片无法预览'), '损坏图片没有错误提示');
	})()`, wait: 50 }];
	const stepsFile = join(work, "steps.json");
	writeFileSync(stepsFile, JSON.stringify(steps));
	const env = { ...process.env, HOME: join(work, "home"), USERPROFILE: join(work, "home"), FLOWORK_DATA_DIR: join(work, "data"),
		FLOWORK_PI_AGENT_DIR: join(work, "agent"), PI_CODING_AGENT_DIR: join(work, "agent"), PI_SKIP_VERSION_CHECK: "1",
		SHOT_STEPS_FILE: stepsFile, SHOT_OUT: join(work, "markdown.png"), SHOT_WAIT: "500" };
	delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL;
	const r = spawnSync(electron, [root, "--ui-screenshot"], { cwd: project, env, encoding: "utf8", timeout: 45000 });
	assert.equal(r.status, 0, `${r.error ?? ""}\n${r.stdout}\n${r.stderr}`);
	console.log("DESKTOP FILE PREVIEW OK（Markdown、实际位图、本轮产物、CSV 表格/源码/diff、路径引用与工作区边界）");
} finally {
	rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
