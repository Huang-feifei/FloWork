/** Standalone renderer regression: node scripts/test-server-files-ui.mjs. No preload, backend, real profiles, or SSH. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const fixture = `
import { createRoot } from 'react-dom/client';
import { ServerFiles } from './src/renderer/src/components/panels/ServerFiles';
import { ConfirmDialog } from './src/renderer/src/components/ConfirmDialog';
import { PromptDialog } from './src/renderer/src/components/PromptDialog';

const calls = [];
let copyJob;
export const state = {
	activeProjectId: 'project', cwd: '/different/terminal',
	projects: { projects: [{ id: 'project', path: '/srv/project', hostId: 'project-host' }] },
	hosts: [{ id: 'project-host', host: 'project.invalid', auth: 'agent' }, { id: 'password-host', host: 'password.invalid', auth: 'password' }],
	pushNotice: (...args) => calls.push(['notice', ...args]), openPreview: (...args) => calls.push(['preview', ...args]),
};
const entry = (path, name, type) => ({ path: path + '/' + name, name, type, size: 4 });
export const api = {
	server: {
		async list(host, target) {
			calls.push(['list', host, target]);
			if (target.endsWith('/blocked')) throw new Error('无访问权限');
			if (target.endsWith('/pending')) return new Promise((_, reject) => {
				window.finishPending = () => { window.finishPending = undefined; reject(new Error('旧目录错误')); };
			});
			const path = target === '.' ? '/home/operator' : target;
			return { path, parent: path.slice(0, path.lastIndexOf('/')) || '/', entries: [entry(path, 'config.txt', 'file'), entry(path, 'compare', 'dir'), entry(path, 'blocked', 'dir'), entry(path, 'pending', 'dir')] };
		},
		async read(host, path) { calls.push(['read', host, path]); return { text: 'before\\r\\n', mtime: 42 }; },
		async write(host, path, text, mtime) { calls.push(['write', host, path, text, mtime]); return { text, mtime: 43 }; },
		async move(...args) { calls.push(['move', ...args]); },
	},
	transfers: {
		list: async () => { calls.push(['queue']); return copyJob ? [{ ...copyJob }] : []; },
		async pickUpload(...args) { calls.push(['upload', ...args]); return { name: 'local.txt' }; },
		async pickDownload(...args) { calls.push(['download', ...args]); throw new Error('SFTP 仅在直连中支持已保存的密码（检测到 ProxyJump）'); },
		async copy(hostId, source, targetDir) {
			calls.push(['copy', hostId, source, targetDir]);
			const name = source.slice(source.lastIndexOf('/') + 1);
			return copyJob = { id: 'copy-1', hostId, direction: 'copy', name, remotePath: source, remoteTargetPath: targetDir + '/' + name,
				status: 'queued', bytesTransferred: 0, bytesTotal: null, attempt: 1, createdAt: 0, updatedAt: 0 };
		},
		async cancel(id) { calls.push(['cancel', id]); copyJob.status = 'cancelled'; return copyJob; },
		async retry(id) { calls.push(['retry', id]); Object.assign(copyJob, { status: 'queued', bytesTransferred: 0, bytesTotal: null, attempt: copyJob.attempt + 1 }); return copyJob; },
	},
};
const root = createRoot(document.getElementById('root'));
window.mount = (props) => root.render(<><ServerFiles {...props} /><PromptDialog /><ConfirmDialog /></>);
window.calls = calls;
window.setCopyProgress = (status, bytesTransferred) => Object.assign(copyJob, { status, bytesTransferred, bytesTotal: 4 });
`;

async function exercise() {
	const work = process.env.FLOWORK_FILES_UI_FIXTURE;
	const { app, BrowserWindow } = require("electron");
	app.setPath("userData", join(work, "app-data"));
	app.commandLine.appendSwitch("disable-background-networking");
	try {
		await app.whenReady();
		const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
		const run = (code) => win.webContents.executeJavaScript(code);
		const page = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'"><div id="root"></div>`;
		await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`);
		await run(await readFile(join(work, "fixture.js"), "utf8"));
		await run(`void (window.ui = {
			pane: (label) => document.querySelector('[role="region"][aria-label="' + label + '"]'),
			path(label) { return this.pane(label)?.querySelector('input')?.value; },
			click(name, scope = document) { const button = [...scope.querySelectorAll('button')].find(b => b.textContent.trim() === name); if (!button || button.disabled) throw new Error('不可操作：' + name); button.click(); },
			context(label, path) { const entry = [...this.pane(label).querySelectorAll('button')].find(b => b.title === path); entry.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); },
			escape() { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); },
			copyOption: () => [...document.querySelectorAll('button')].find(b => b.firstElementChild?.textContent === '复制到另一栏…'),
			dialog: () => document.querySelector('[role="dialog"]'),
			queue: () => document.querySelector('[aria-label="SFTP 传输队列"]'),
			type(el, value) { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); },
		});`);
		async function until(snippet, description) {
			for (let i = 0; i < 120; i++) {
				if (await run(`Boolean(${snippet})`)) return;
				await new Promise((r) => setTimeout(r, 30));
			}
			throw new Error(description);
		}
		await run("mount({})");
		await until(`!!document.querySelector('[title="/srv/project/config.txt"]')`, "默认面板没有从项目目录加载");
		assert.equal(await run(`document.querySelector('input').value`), "/srv/project");
		assert.equal(await run(`document.body.textContent.includes('双栏对比')`), false);
		await run(`document.querySelector('[title="/srv/project/config.txt"]').click()`);
		assert.deepEqual(await run(`calls.find(c => c[0] === 'preview')`), ["preview", "/srv/project/config.txt", "project-host"]);

		await run(`calls.length = 0; mount({ dedicated: true, hostId: 'password-host' })`);
		await until(`ui.path('服务器目录') === '/home/operator'`, "专属页没有从登录目录加载");
		assert.deepEqual(await run(`calls.find(c => c[0] === 'list')`), ["list", "password-host", "."]);
		const passwordHint = `document.body.textContent.includes('在不使用代理或外部 SSH 助手的直连中支持已保存的密码')`;
		assert.ok(await run(passwordHint));
		assert.ok(await run(`document.body.textContent.includes('主机密钥已受信任')`));
		await run(`ui.click('双栏对比')`);
		await until(`ui.path('右侧目录') === '/home/operator'`, "双栏未打开");
		assert.equal(await run(`[...document.querySelectorAll('button')].filter(b => b.textContent.trim() === 'SFTP 上传…' && !b.disabled).length`), 2);
		await run(`ui.click('SFTP 上传…', ui.pane('左侧目录'))`);
		assert.deepEqual(await run(`calls.find(c => c[0] === 'upload')`), ["upload", "password-host", "/home/operator"]);
		assert.equal(await run(`document.querySelectorAll('[aria-label="SFTP 传输队列"]').length`), 1);

		await run(`ui.context('左侧目录', '/home/operator/config.txt')`);
		await until(`ui.copyOption()?.disabled && ui.copyOption().textContent.includes('同一目录')`, "同目录复制未禁用");
		await run(`ui.escape(); ui.context('右侧目录', '/home/operator/compare')`);
		await until(`[...document.querySelectorAll('button')].some(b => b.textContent === '打开目录')`, "未打开目录菜单");
		assert.equal(await run(`!!ui.copyOption()`), false);
		await run(`ui.escape(); ui.click('blocked', ui.pane('左侧目录')); ui.click('compare', ui.pane('右侧目录'));`);
		await until(`ui.path('右侧目录') === '/home/operator/compare' && ui.pane('左侧目录').textContent.includes('无访问权限')`, "一侧目录读取失败影响了另一侧");
		assert.equal(await run(`ui.pane('右侧目录').textContent.includes('无访问权限')`), false);
		assert.equal(await run(`ui.path('左侧目录')`), "/home/operator/blocked");
		await run(`ui.context('右侧目录', '/home/operator/compare/config.txt')`);
		await until(`ui.copyOption()?.disabled && ui.copyOption().textContent.includes('需两栏均读取成功')`, "另一栏读取失败仍可复制");
		await run(`ui.escape(); ui.click('双栏对比')`);
		await until(`!ui.pane('右侧目录')`, "未切回单栏");
		await run(`ui.pane('服务器目录').querySelector('[title="回到登录目录"]').click(); ui.click('双栏对比');`);
		await until(`ui.path('左侧目录') === '/home/operator' && ui.pane('右侧目录')?.querySelector('[title="/home/operator/compare/config.txt"]')`, "两栏目录没有各自恢复");

		await run(`ui.pane('右侧目录').querySelector('[title="/home/operator/compare/config.txt"]').click()`);
		await until(`!!document.querySelector('textarea')`, "密码主机文件没有获得 SSH Shell 预览");
		assert.deepEqual(await run(`calls.find(c => c[0] === 'read')`), ["read", "password-host", "/home/operator/compare/config.txt"]);
		await run(`ui.click('编辑')`);
		await until(`!document.querySelector('textarea').readOnly`, "未进入编辑模式");
		await run(`ui.type(document.querySelector('textarea'), 'after\\n')`);
		await until(`[...document.querySelectorAll('button')].some(b => b.textContent === '保存' && !b.disabled)`, "修改未启用保存");
		await run(`ui.click('保存')`);
		await until(`calls.some(c => c[0] === 'write') && ![...document.querySelectorAll('button')].some(b => b.textContent === '保存中…')`, "没有保存远程文件");
		assert.deepEqual(await run(`calls.find(c => c[0] === 'write')`), ["write", "password-host", "/home/operator/compare/config.txt", "after\r\n", 42]);
		await run(`ui.click('关闭预览')`);
		await until(`!document.querySelector('[aria-label="远程文件预览与编辑"]')`, "没有回到工作台");
		await run(`ui.pane('右侧目录').querySelector('[title="/home/operator/compare/config.txt"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));`);
		await until(`[...document.querySelectorAll('button')].some(b => b.textContent === 'SFTP 下载到本地…')`, "密码主机未显示 SFTP 下载");
		await run(`ui.click('SFTP 下载到本地…')`);
		assert.deepEqual(await run(`calls.find(c => c[0] === 'download')`), ["download", "password-host", "/home/operator/compare/config.txt"]);
		assert.ok(await run(`calls.some(c => c[0] === 'notice' && c[1] === 'error' && c[2].includes('检测到 ProxyJump'))`));
		await run(`ui.pane('右侧目录').querySelector('[title="/home/operator/compare/config.txt"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));`);
		await until(`[...document.querySelectorAll('button')].some(b => b.textContent === '移动到…')`, "未打开已有移动菜单");
		await run(`ui.click('移动到…')`);
		await until(`!!document.querySelector('[role="dialog"] input')`, "未询问移动目标");
		await run(`const dialog = document.querySelector('[role="dialog"]'); dialog.querySelector('input').value = '/home/operator'; ui.click('确定', dialog);`);
		assert.deepEqual(await run(`calls.find(c => c[0] === 'move')`), ["move", "password-host", "/home/operator/compare/config.txt", "/home/operator"]);

		const openCopy = async (pane, path) => {
			await run(`ui.context('${pane}', '${path}')`);
			await until(`ui.copyOption() && !ui.copyOption().disabled`, "两个有效目录未提供复制");
			await run(`ui.copyOption().click()`);
			await until(`ui.dialog()?.textContent.includes('复制到另一栏')`, "未询问复制确认");
		};
		await openCopy("左侧目录", "/home/operator/config.txt");
		const copyMessage = await run(`ui.dialog().textContent`);
		assert.ok(copyMessage.includes("主机：password.invalid"));
		assert.ok(copyMessage.includes("来源：/home/operator/config.txt"));
		assert.ok(copyMessage.includes("目标目录（右侧）：/home/operator/compare"));
		assert.ok(copyMessage.includes("不会覆盖已有文件"));
		assert.equal(await run(`calls.filter(c => c[0] === 'copy').length`), 0);
		await run(`ui.click('取消', ui.dialog())`);
		await until(`!ui.dialog()`, "未取消复制确认");
		assert.equal(await run(`calls.filter(c => c[0] === 'copy').length`), 0);

		await openCopy("左侧目录", "/home/operator/config.txt");
		await run(`ui.click('pending', ui.pane('右侧目录'))`);
		await until(`window.finishPending && ui.pane('右侧目录').textContent.includes('读取中')`, "右侧未开始读取新目录");
		await run(`ui.click('排队复制', ui.dialog())`);
		const staleNotices = `calls.filter(c => c[0] === 'notice' && c[2].includes('双栏目录已变更')).length`;
		await until(`${staleNotices} === 1`, "确认后未拦截失效的目标目录");
		assert.equal(await run(`calls.filter(c => c[0] === 'copy').length`), 0);
		await run(`ui.context('左侧目录', '/home/operator/config.txt')`);
		await until(`ui.copyOption()?.disabled && ui.copyOption().textContent.includes('需两栏均读取成功')`, "读取中仍可复制到旧目录");
		await run(`finishPending()`);
		await until(`ui.pane('右侧目录').textContent.includes('读取失败')`, "未显示目标目录错误");
		assert.equal(await run(`ui.copyOption()?.disabled`), true);
		await run(`ui.escape(); ui.click('compare', ui.pane('左侧目录')); ui.pane('右侧目录').querySelector('[title="回到登录目录"]').click();`);
		await until(`ui.path('左侧目录') === '/home/operator/compare' && ui.path('右侧目录') === '/home/operator'`, "复制目标读取失败后未恢复双栏导航");

		await openCopy("右侧目录", "/home/operator/config.txt");
		assert.ok(await run(`ui.dialog().textContent.includes('目标目录（左侧）：/home/operator/compare')`));
		await run(`ui.click('排队复制', ui.dialog())`);
		await until(`ui.queue().textContent.includes('复制 · config.txt') && ui.queue().textContent.includes('排队中')`, "复制任务未进入队列");
		assert.deepEqual(await run(`calls.filter(c => c[0] === 'copy')`), [["copy", "password-host", "/home/operator/config.txt", "/home/operator/compare"]]);
		await run(`setCopyProgress('running', 2)`);
		await until(`ui.queue().textContent.includes('复制中') && ui.queue().querySelector('[aria-label="复制 config.txt的进度"]')?.value === 2`, "复制队列未显示正确的方向和进度");
		await run(`ui.queue().querySelector('[aria-label="取消复制 config.txt"]').click()`);
		await until(`ui.queue().textContent.includes('已取消')`, "未显示复制取消状态");
		assert.deepEqual(await run(`calls.find(c => c[0] === 'cancel')`), ["cancel", "copy-1"]);
		await run(`ui.queue().querySelector('[aria-label="重试复制 config.txt"]').click()`);
		await until(`ui.dialog()?.textContent.includes('重试 SFTP 复制')`, "重试复制未请求确认");
		const retryMessage = await run(`ui.dialog().textContent`);
		assert.ok(retryMessage.includes("主机：password.invalid"));
		assert.ok(retryMessage.includes("来源：/home/operator/config.txt"));
		assert.ok(retryMessage.includes("目标：/home/operator/compare/config.txt"));
		await run(`ui.click('重试', ui.dialog())`);
		await until(`ui.queue().textContent.includes('排队中 · 第 2 次')`, "重试后未显示复制状态");
		assert.deepEqual(await run(`calls.find(c => c[0] === 'retry')`), ["retry", "copy-1"]);
		await run(`setCopyProgress('publishing', 4)`);
		await until(`ui.queue().textContent.includes('正在保存副本')`, "未显示复制发布状态");
		await run(`setCopyProgress('completed', 4)`);
		await until(`ui.queue().textContent.includes('已完成')`, "未显示复制完成状态");

		await openCopy("右侧目录", "/home/operator/config.txt");
		await run(`mount({ dedicated: true, hostId: 'project-host', initialPath: '/explicit' })`);
		await until(`ui.path('服务器目录') === '/explicit' && !!document.querySelector('[title="/explicit/config.txt"]')`, "确认期间未切换主机");
		await run(`ui.click('排队复制', ui.dialog())`);
		await until(`${staleNotices} === 2`, "切换主机后仍可确认旧复制操作");
		assert.equal(await run(`calls.filter(c => c[0] === 'copy').length`), 1);
		await run(`ui.context('服务器目录', '/explicit/config.txt')`);
		await until(`[...document.querySelectorAll('button')].some(b => b.textContent === '移动到…')`, "未打开专用单栏文件菜单");
		assert.equal(await run(`!!ui.copyOption()`), false);

		await run(`mount({ dedicated: true, hostId: 'password-host' })`);
		await until(`ui.path('服务器目录') === '/home/operator'`, "测试旧请求前未切回密码主机");
		await run(`ui.click('pending', ui.pane('服务器目录'));`);
		await until(`!!window.finishPending`, "旧主机请求没有进入等待");
		await run(`mount({ dedicated: true, hostId: 'project-host', initialPath: '/explicit' })`);
		await until(`!!document.querySelector('[title="/explicit/config.txt"]')`, "切换主机未使用显式初始路径");
		await run(`finishPending()`);
		assert.equal(await run(`document.body.textContent.includes('旧目录错误')`), false);
		assert.equal(await run(`ui.path('服务器目录')`), "/explicit");
		assert.equal(await run(passwordHint), false);
		await writeFile(join(work, "result"), "PASS: project and dedicated panes, confirmed same-host SFTP copy, stale directory/host guards, queue progress/cancel/retry, password/proxy, Shell editor and move");
		app.exit(0);
	} catch (error) {
		await writeFile(join(work, "result"), error.stack ?? String(error));
		app.exit(1);
	}
}

{
	const root = resolve(import.meta.dirname, "..");
	const work = await mkdtemp(join(tmpdir(), "flowork-server-files-ui-"));
	try {
		const stubs = {
			"../../api/client": "export { api } from 'fixture'; export const errorText = e => e.message;",
			"../../store": "import { state } from 'fixture'; export const useApp = selector => selector(state); useApp.getState = () => state;",
			"../../lib/browser": "export const useBrowserOcclusion = () => {};",
			"../lib/browser": "export const useBrowserOcclusion = () => {};",
			"./CodeEditor": "export default function Editor(p) { return <textarea value={p.value} readOnly={!p.editable} onChange={e => p.onChange(e.target.value)} />; }",
		};
		await build({
			absWorkingDir: root, bundle: true, jsx: "automatic", outfile: join(work, "fixture.js"), platform: "browser",
			alias: { "@shared": "./src/shared" },
			entryPoints: ["fixture"],
			plugins: [{ name: "renderer-only-fixture", setup(builder) {
				builder.onResolve({ filter: /^fixture$/ }, () => ({ path: "server-files-fixture", namespace: "fixture" }));
				builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: fixture, resolveDir: root, loader: "jsx" }));
				builder.onResolve({ filter: /.*/ }, ({ path }) => Object.hasOwn(stubs, path) ? { path, namespace: "stub" } : undefined);
				builder.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: stubs[path], loader: "jsx", resolveDir: root }));
			} }],
		});
		const host = join(work, "host.cjs");
		await writeFile(host, `const assert = require('node:assert/strict');
			const { readFile, writeFile } = require('node:fs/promises');
			const { join } = require('node:path');
			(${exercise.toString()})();`);
		const electron = process.versions.electron ? process.execPath : (await import("electron")).default;
		const env = { ...process.env, FLOWORK_FILES_UI_FIXTURE: work, ELECTRON_ENABLE_LOGGING: "1" };
		delete env.ELECTRON_RUN_AS_NODE;
		const result = spawnSync(electron, [host], { cwd: work, env, encoding: "utf8", timeout: 20_000 });
		const summary = await readFile(join(work, "result"), "utf8").catch(() => "Fixture did not finish");
		assert.equal(result.status, 0, `${summary}\n${result.error ?? ""}\n${result.stderr ?? ""}`);
		console.log(summary);
	} finally {
		await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
}
