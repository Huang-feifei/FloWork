/** 纯本地回归：node scripts/test-terminal-layout.mjs。不加载 node-pty，不发起 SSH。 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

async function bundle(entryPoint, stubs = {}, define = {}) {
	const { outputFiles } = await build({
		entryPoints: [resolve(import.meta.dirname, "..", entryPoint)], bundle: true, platform: "node", format: "esm", write: false,
		alias: { "@shared": resolve(import.meta.dirname, "../src/shared") }, define,
		plugins: [{ name: "terminal-stubs", setup(builder) {
			builder.onResolve({ filter: /.*/ }, ({ path }) => Object.hasOwn(stubs, path) ? { path, namespace: "stub" } : undefined);
			builder.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: stubs[path] }));
		} }],
	});
	return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
}

const layout = await bundle("src/renderer/src/components/terminal/terminal-layout.ts");
const fromTab = (tab, version = 1) => ({ version, tabs: [tab], active: { panel: tab.id, remote: tab.id } });
const tab = { id: "tab-a", cwd: "/srv/work", hostId: "host-a", root: { paneId: "p1" }, activePaneId: "p1" };

test("split, round-trip orientation and active pane, collapse a closed pane", () => {
	const first = layout.splitTerminalPane(tab, "p1", "p2", "columns");
	const second = layout.splitTerminalPane(first, "p2", "p3", "rows");
	assert.deepEqual(layout.terminalPaneIds(second.root), ["p1", "p2", "p3"]);
	assert.equal(second.activePaneId, "p3");
	assert.deepEqual(second.root, {
		direction: "columns", first: { paneId: "p1" }, second: { direction: "rows", first: { paneId: "p2" }, second: { paneId: "p3" } },
	});
	const restored = layout.readTerminalLayout(layout.serializeTerminalLayout(fromTab(second)));
	assert.deepEqual(restored, fromTab(second));
	assert.deepEqual(layout.removeTerminalPane(restored.tabs[0], "p3").root, first.root);
	assert.deepEqual(layout.removeTerminalPane(first, "p2"), tab);
	assert.equal(layout.removeTerminalPane(tab, "p1"), null);
	assert.strictEqual(layout.splitTerminalPane(first, "missing", "p3", "rows"), first);
	let full = second;
	for (let i = 4; i <= layout.MAX_TERMINAL_PANES; i++) full = layout.splitTerminalPane(full, full.activePaneId, `p${i}`, "rows");
	assert.strictEqual(layout.splitTerminalPane(full, full.activePaneId, "overflow", "rows"), full);
	assert.deepEqual(layout.readTerminalLayout(layout.serializeTerminalLayout(fromTab(full))), fromTab(full));
});

test("restoration ignores malformed and unknown-version layouts; storage is metadata-only", () => {
	assert.deepEqual(layout.readTerminalLayout("not json"), layout.emptyTerminalLayout());
	assert.deepEqual(layout.readTerminalLayout(JSON.stringify(fromTab(tab, 2))), layout.emptyTerminalLayout());
	const runtime = { ...tab, terminalId: "live-pty-id", status: "running", command: "cmd", output: "private stdout", password: "private pass", root: { ...tab.root, terminalId: "nested-live-id" } };
	assert.equal(layout.serializeTerminalLayout({ ...fromTab(runtime), auth: "private auth" }), JSON.stringify(fromTab(tab)));
	const restored = layout.readTerminalLayout(JSON.stringify({
		version: 1,
		active: { remote: "missing", panel: "local" },
		tabs: [
			{ id: "bad-dir", cwd: "relative", hostId: "host-a", root: { paneId: "bad" } },
			{ ...tab, id: "bad-branch", root: { direction: "junk", first: { paneId: "p1" }, second: { paneId: "p2" } } },
			{ ...tab, id: "duplicate-leaf", root: { direction: "rows", first: tab.root, second: tab.root } },
			{ ...runtime, activePaneId: "stale-pane" },
			{ ...tab, id: "duplicate-pane-id" },
			{ ...tab, id: "local", cwd: "C:\\work", hostId: undefined, root: { paneId: "local-p" }, activePaneId: "local-p" },
		],
	}));
	assert.deepEqual(restored.tabs, [tab, { id: "local", cwd: "C:\\work", root: { paneId: "local-p" }, activePaneId: "local-p" }]);
	assert.deepEqual(restored.active, { remote: null, panel: "local" });
});

test("only the project default pane can reattach after restore, and closing it removes the marker", () => {
	const withDefault = { ...tab, cwd: "C:\\work", hostId: undefined, defaultPaneId: "p1" };
	const withSplit = layout.splitTerminalPane(withDefault, "p1", "p2", "columns");
	const restored = layout.readTerminalLayout(layout.serializeTerminalLayout(fromTab(withSplit))).tabs[0];
	assert.equal(restored.defaultPaneId, "p1");
	assert.equal(restored.activePaneId, "p2");
	assert.equal(layout.removeTerminalPane(restored, "p2").defaultPaneId, "p1");
	assert.ok(!Object.hasOwn(layout.removeTerminalPane(restored, "p1"), "defaultPaneId"));
	assert.ok(!Object.hasOwn(layout.readTerminalLayout(JSON.stringify(fromTab({ ...withSplit, defaultPaneId: "unknown" }))).tabs[0], "defaultPaneId"));
});

test("local split panes inherit a Shell choice, then persist choices independently; SSH strips choices", () => {
	const local = { ...tab, cwd: "C:\\work", hostId: undefined, defaultPaneId: "p1" };
	const picked = layout.setTerminalPaneShell(local, "p1", "cmd");
	const split = layout.splitTerminalPane(picked, "p1", "p2", "rows");
	assert.equal(layout.terminalPaneShell(split, "p2"), "cmd");
	const changed = layout.setTerminalPaneShell(split, "p2", "powershell-7");
	const restored = layout.readTerminalLayout(layout.serializeTerminalLayout(fromTab(changed))).tabs[0];
	assert.equal(restored.defaultPaneId, "p1");
	assert.equal(layout.terminalPaneShell(restored, "p1"), "cmd");
	assert.equal(layout.terminalPaneShell(restored, "p2"), "powershell-7");
	assert.equal(layout.terminalPaneShell(layout.removeTerminalPane(restored, "p1"), "p2"), "powershell-7");
	assert.deepEqual(layout.setTerminalPaneShell(picked, "p1", "default"), local);
	assert.strictEqual(layout.setTerminalPaneShell(tab, "p1", "cmd"), tab);
	for (const root of [{ paneId: "p1", shell: "custom.exe" }, { paneId: "p1", shell: "default" }]) {
		assert.deepEqual(layout.readTerminalLayout(JSON.stringify(fromTab({ ...local, root }))).tabs[0].root, local.root);
	}
	assert.deepEqual(layout.readTerminalLayout(JSON.stringify(fromTab({ ...tab, root: picked.root }))), fromTab(tab));
});

test("quote only the selection, limit length, strip control characters and preserve a fenced block", () => {
	assert.equal(layout.terminalSelectionQuote(" \t\r\n"), null);
	assert.equal(layout.terminalSelectionQuote("line1\r\n```\x00\x07\rline2"), "\n\n终端选区（仅供参考）：\n~~~text\nline1\n```\nline2\n~~~\n");
	const long = layout.terminalSelectionQuote(`${"a".repeat(12_000)}should not be copied`);
	assert.ok(long.includes("选区已截断"));
	assert.ok(!long.includes("should not be copied"));
	assert.match(layout.terminalSelectionQuote("error", "origin\x1b\nfolder"), /来源：origin  folder/);
});

const terminalStubs = {
	"node-pty": `export function spawn(command, args, options) {
		const pty = { command, args, options, writes: [], onData: (f) => pty.data = f, onExit: (f) => pty.exit = f,
			write: (data) => pty.writes.push(data), resize: (...size) => pty.size = size, kill: () => { pty.killed = true; pty.exit({exitCode: 0}); } };
		globalThis.terminalTestPtys.push(pty);
		return pty;
	}`,
	"./fs": "export const isDirectory = async () => true;",
	"./git-bash": `export const findGitBash = () => 'C:\\\\Git\\\\bin\\\\bash.exe';
		export const withGitBashOnPath = (env) => ({ ...env, GIT_BASH_ON_PATH: 'yes' });`,
	"./paths": "export const getPiAgentDir = () => '/mock/no-real-settings';",
	"./projects": "export const samePath = (a,b) => a === b;",
	"./remote-fs": "export const remoteIsDirectory = async (_, path) => path !== '/missing';",
	"./ssh": `export const shQuote = JSON.stringify; export const sshEnv = () => ({});
		export const sshTerminalArgs = (host, command) => ({ command: 'mock-ssh', args: [host.id, command] });`,
};
const manager = await bundle("src/core/terminal.ts", terminalStubs, { "process.platform": '"linux"' });

const windows = await bundle("src/core/terminal.ts", {
	...terminalStubs,
	"node:fs": `export const statSync = (path) => ({ isFile: () => globalThis.terminalTestExes.has(path) });
		export const readFileSync = () => JSON.stringify({ shellPath: 'C:/Agent/bash.exe' });`,
}, {
	"process.platform": '"win32"',
	"process.env": JSON.stringify({ SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files", PATH: 'relative;"D:\\PowerShell Portable"' }),
});

test("Windows detects available shells and starts each with its own executable and environment", async (t) => {
	const ptys = globalThis.terminalTestPtys = [];
	const shells = {
		"git-bash": "C:\\Git\\bin\\bash.exe",
		"windows-powershell": "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
		cmd: "C:\\Windows\\System32\\cmd.exe",
		"powershell-7": "D:\\PowerShell Portable\\pwsh.exe",
	};
	const exes = globalThis.terminalTestExes = new Set([...Object.values(shells), "C:/Agent/bash.exe"]);
	const terminals = new windows.TerminalManager(() => {}, async (id) => ({ id, host: "test.invalid" }));
	t.after(() => { terminals.closeAll(); delete globalThis.terminalTestPtys; delete globalThis.terminalTestExes; });
	const local = { cwd: resolve("mock-work"), cols: 80, rows: 24 };
	assert.deepEqual(terminals.listShells(), ["default", ...Object.keys(shells)]);
	for (const [shell, path] of Object.entries(shells)) {
		const result = await terminals.open({ ...local, shell, isolated: true });
		assert.equal(result.shell, path);
		assert.equal(ptys.at(-1).command, path);
		assert.equal(ptys.at(-1).options.cwd, local.cwd);
		assert.deepEqual(ptys.at(-1).args, shell === "git-bash" ? ["-i"] : []);
		assert.equal(ptys.at(-1).options.env.GIT_BASH_ON_PATH, shell === "git-bash" ? "yes" : undefined);
	}
	assert.equal((await terminals.open({ ...local, isolated: true })).shell, shells["git-bash"]);
	exes.delete(shells["git-bash"]);
	assert.deepEqual(terminals.listShells(), ["default", "windows-powershell", "cmd", "powershell-7"]);
	assert.equal((await terminals.open({ ...local, isolated: true })).shell, shells["windows-powershell"]);
	exes.delete(shells["windows-powershell"]);
	assert.equal((await terminals.open({ ...local, isolated: true })).shell, shells.cmd);
	await assert.rejects(terminals.open({ ...local, shell: "git-bash" }), /Git Bash 不可用/);
	await assert.rejects(terminals.open({ ...local, shell: "C:\\untrusted.exe" }), /未知的终端 Shell/);
	const remote = await terminals.open({ ...local, cwd: "/srv/work", hostId: "alpha", shell: "git-bash" });
	assert.equal(remote.shell, "ssh test.invalid");
	assert.equal(ptys.at(-1).command, "mock-ssh");
});

test("local reusable PTYs reattach only to the same Shell; switching and reload leave independent PTYs isolated", async (t) => {
	const ptys = globalThis.terminalTestPtys = [];
	const cmd = "C:\\Windows\\System32\\cmd.exe";
	const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
	globalThis.terminalTestExes = new Set([cmd, pwsh]);
	const terminals = new windows.TerminalManager(() => {});
	t.after(() => { terminals.closeAll(); delete globalThis.terminalTestPtys; delete globalThis.terminalTestExes; });
	const local = { cwd: resolve("mock-work"), cols: 80, rows: 24 };
	const first = await terminals.open(local);
	assert.deepEqual(await terminals.open({ ...local, shell: "default" }), { ...first, reused: true });
	const isolated = await terminals.open({ ...local, shell: "powershell-7", isolated: true });
	await assert.rejects(terminals.open({ ...local, shell: "git-bash" }), /不可用/);
	assert.ok(terminals.has(first.terminalId));
	const switched = await terminals.open({ ...local, shell: "powershell-7" });
	assert.equal(switched.shell, pwsh);
	assert.equal(switched.reused, false);
	assert.ok(ptys[0].killed);
	assert.ok(terminals.has(isolated.terminalId));
	terminals.closeIsolated();
	assert.ok(ptys[1].killed);
	assert.deepEqual(await terminals.open({ ...local, shell: "powershell-7" }), { ...switched, reused: true });
	const reset = await terminals.open({ ...local, shell: "default" });
	assert.equal(reset.shell, cmd);
	assert.notEqual(reset.terminalId, switched.terminalId);
});

test("independent local and remote PTYs never replace the default reusable PTY", async () => {
	const ptys = globalThis.terminalTestPtys = [];
	const events = [];
	const terminals = new manager.TerminalManager((event) => events.push(event), async (id) => ({ id, host: `${id}.invalid` }));
	const local = { cwd: resolve("mock-work"), cols: 80, rows: 24 };
	const remote = { ...local, cwd: "/srv/work", hostId: "alpha" };
	assert.deepEqual(terminals.listShells(), ["default"]);
	await assert.rejects(terminals.open({ ...local, shell: "cmd" }), /仅适用于 Windows/);
	for (const [params, method] of [[local, "local"], [remote, "remote"]]) {
		const isolated = await terminals.open({ ...params, isolated: true });
		const isolatedPty = ptys.at(-1);
		const ordinary = await terminals.open(params);
		const ordinaryPty = ptys.at(-1);
		const second = await terminals.open({ ...params, isolated: true });
		const secondPty = ptys.at(-1);
		assert.equal(new Set([isolated.terminalId, ordinary.terminalId, second.terminalId]).size, 3, method);
		assert.ok(!isolated.reused && !ordinary.reused && !second.reused, method);
		assert.deepEqual(await terminals.open({ ...params, isolated: false }), { ...ordinary, reused: true }, method);
		terminals.write({ terminalId: isolated.terminalId, data: "first input" });
		terminals.write({ terminalId: second.terminalId, data: "second input" });
		assert.deepEqual(isolatedPty.writes, ["first input"], method);
		assert.deepEqual(secondPty.writes, ["second input"], method);
		assert.deepEqual(ordinaryPty.writes, [], method);
		secondPty.data("output");
		assert.deepEqual(events.pop(), { type: "terminal_data", terminalId: second.terminalId, data: "output" });
		isolatedPty.exit({ exitCode: 7 });
		assert.deepEqual(events.pop(), { type: "terminal_exit", terminalId: isolated.terminalId, code: 7 });
		assert.throws(() => terminals.write({ terminalId: isolated.terminalId, data: "stale" }), /不存在/);
		if (method === "local") {
			terminals.closeByCwd(params.cwd);
			assert.ok(ordinaryPty.killed && secondPty.killed);
		} else {
			const beta = await terminals.open({ ...params, hostId: "beta" });
			assert.notEqual(beta.terminalId, ordinary.terminalId);
			terminals.closeByHost("alpha");
			assert.ok(ordinaryPty.killed && secondPty.killed);
			assert.deepEqual(await terminals.open({ ...params, hostId: "beta" }), { ...beta, reused: true });
		}
	}
	await assert.rejects(terminals.open({ ...remote, cwd: "/missing", isolated: true }), /不存在/);
	terminals.closeAll();
	delete globalThis.terminalTestPtys;
});

test("an old in-flight remote open cannot attach after a host update", async () => {
	const ptys = globalThis.terminalTestPtys = [];
	let resolveHost;
	let block = true;
	const ended = [];
	const terminals = new manager.TerminalManager(() => {}, (id) => block
		? new Promise((resolve) => { resolveHost = resolve; })
		: Promise.resolve({ id, host: "new.invalid" }), (id) => ended.push(id));
	const remote = { cwd: "/srv/work", cols: 80, rows: 24, hostId: "alpha", isolated: true };
	const old = terminals.open(remote);
	terminals.closeByHost("alpha");
	resolveHost({ id: "alpha", host: "old.invalid" });
	await assert.rejects(old, /主机连接配置已变更/);
	assert.equal(ptys.length, 0);
	block = false;
	const next = await terminals.open(remote);
	assert.ok(terminals.has(next.terminalId));
	terminals.closeByHost("alpha");
	assert.deepEqual(ended, [next.terminalId]);
	assert.ok(!terminals.has(next.terminalId));
	terminals.closeAll();
	delete globalThis.terminalTestPtys;
});

test("restored pane ids are inert; live panes use independent connections and handle early exits", async () => {
	const calls = [];
	const opening = [];
	let receive;
	globalThis.terminalTestRuntime = {
		onPush: (listener) => { receive = listener; },
		open: (...args) => new Promise((resolve) => { calls.push(["open", ...args]); opening.push(resolve); }),
		resize: async (...args) => { calls.push(["resize", ...args]); },
		close: async (...args) => { calls.push(["close", ...args]); },
		write: async (...args) => { calls.push(["write", ...args]); },
	};
	globalThis.document = { createElement: () => ({ style: {}, remove() { this.parentElement = undefined; this.isConnected = false; } }) };
	globalThis.ResizeObserver = class { observe() {} disconnect() {} };
	const runtime = await bundle("src/renderer/src/components/terminal/terminal-runtime.ts", {
		"@xterm/addon-fit": "export class FitAddon { fit() {} }",
		"@xterm/xterm/css/xterm.css": "",
		"@xterm/xterm": `export class Terminal {
			constructor(options) { this.options = options; this.cols = 80; this.rows = 24; this.output = []; }
			loadAddon() {} attachCustomKeyEventHandler() {} open() {} refresh() {} focus() {} reset() {} dispose() {}
			onData(fn) { this.input = fn; } onResize() {} onSelectionChange() {} write(data) { this.output.push(data); }
		}`,
		"../../api/client": `const r = globalThis.terminalTestRuntime;
			export const api = { onPush: r.onPush, terminal: r };
			export const errorText = String; export const hostKeyErrorHost = () => null;`,
		"../../store": "export const useApp = { getState: () => ({ resolvedTheme: 'dark', rememberRemoteHost() {} }) };",
	});
	const restored = layout.readTerminalLayout(layout.serializeTerminalLayout(fromTab(layout.splitTerminalPane(tab, "p1", "p2", "columns"))));
	for (const id of layout.terminalPaneIds(restored.tabs[0].root)) assert.equal(runtime.terminalEntry(id), undefined);
	assert.deepEqual(calls, []);
	const mount = (id) => runtime.mountTerminalEntry(runtime.terminalEntry(id), {
		appendChild(container) { container.parentElement = this; container.isConnected = true; },
	});
	for (const id of ["p1", "p2"]) runtime.startTerminalEntry(id, tab.cwd, tab.hostId);
	const unmount1 = mount("p1");
	const unmount2 = mount("p2");
	assert.deepEqual(calls, Array.from({ length: 2 }, () => ["open", tab.cwd, 80, 24, tab.hostId, true, undefined]));
	receive({ type: "terminal_data", terminalId: "first", data: "hello" });
	receive({ type: "terminal_exit", terminalId: "second", code: 9 });
	opening.shift()({ terminalId: "first", shell: "mock-ssh" });
	opening.shift()({ terminalId: "second", shell: "mock-ssh" });
	await Promise.resolve();
	assert.equal(runtime.terminalEntry("p1").status, "running");
	assert.deepEqual(runtime.terminalEntry("p1").term.output, ["hello"]);
	assert.equal(runtime.terminalEntry("p2").status, "exited");
	assert.equal(runtime.terminalEntry("p2").terminalId, null);
	runtime.terminalEntry("p1").term.input("first input");
	runtime.terminalEntry("p2").term.input("not sent after exit");
	unmount1();
	unmount2();
	const remount1 = mount("p1");
	assert.equal(calls.filter(([method]) => method === "open").length, 2);
	assert.deepEqual(calls.filter(([method]) => method === "write"), [["write", "first", "first input"]]);
	remount1();
	runtime.startTerminalEntry("p3", tab.cwd, tab.hostId);
	const unmount3 = mount("p3");
	runtime.disposeTerminalEntry("p3");
	opening.shift()({ terminalId: "late", shell: "mock-ssh" });
	await Promise.resolve();
	assert.deepEqual(calls.at(-1), ["close", "late"]);
	unmount3();
	assert.equal(runtime.terminalEntry("p3"), undefined);
	runtime.disposeTerminalEntry("p1");
	runtime.disposeTerminalEntry("p2");
	const localCwd = "C:\\work";
	runtime.startTerminalEntry("local", localCwd, undefined, false, "cmd");
	const unmountLocal = mount("local");
	assert.deepEqual(calls.at(-1), ["open", localCwd, 80, 24, undefined, false, "cmd"]);
	opening.shift()({ terminalId: "cmd", shell: "cmd.exe" });
	await Promise.resolve();
	receive({ type: "terminal_exit", terminalId: "cmd", code: 0 });
	runtime.startTerminalEntry("local", localCwd, undefined, false, "powershell-7");
	assert.deepEqual(calls.at(-1), ["open", localCwd, 80, 24, undefined, false, "powershell-7"]);
	opening.shift()({ terminalId: "pwsh", shell: "pwsh.exe" });
	await Promise.resolve();
	assert.equal(runtime.terminalEntry("local").shell, "pwsh.exe");
	runtime.disposeTerminalEntry("local");
	unmountLocal();
	delete globalThis.terminalTestRuntime;
	delete globalThis.document;
	delete globalThis.ResizeObserver;
});