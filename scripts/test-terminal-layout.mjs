/** 纯本地回归：node scripts/test-terminal-layout.mjs。不加载 node-pty，不发起 SSH。 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

async function bundle(entryPoint, stubs = {}) {
	const { outputFiles } = await build({
		entryPoints: [resolve(import.meta.dirname, "..", entryPoint)], bundle: true, platform: "node", format: "esm", write: false,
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

test("quote only the selection, limit length, strip control characters and preserve a fenced block", () => {
	assert.equal(layout.terminalSelectionQuote(" \t\r\n"), null);
	assert.equal(layout.terminalSelectionQuote("line1\r\n```\x00\x07\rline2"), "\n\n终端选区（仅供参考）：\n~~~text\nline1\n```\nline2\n~~~\n");
	const long = layout.terminalSelectionQuote(`${"a".repeat(12_000)}should not be copied`);
	assert.ok(long.includes("选区已截断"));
	assert.ok(!long.includes("should not be copied"));
	assert.match(layout.terminalSelectionQuote("error", "origin\x1b\nfolder"), /来源：origin  folder/);
});

const manager = await bundle("src/core/terminal.ts", {
	"node-pty": `export function spawn(command, args, options) {
		const pty = { command, args, options, writes: [], onData: (f) => pty.data = f, onExit: (f) => pty.exit = f,
			write: (data) => pty.writes.push(data), resize: (...size) => pty.size = size, kill: () => { pty.killed = true; pty.exit({exitCode: 0}); } };
		globalThis.terminalTestPtys.push(pty);
		return pty;
	}`,
	"./fs": "export const isDirectory = async () => true;",
	"./git-bash": "export const findGitBash = () => 'mock-bash'; export const withGitBashOnPath = (env) => env;",
	"./paths": "export const getPiAgentDir = () => '/mock/no-real-settings';",
	"./projects": "export const samePath = (a,b) => a === b;",
	"./remote-fs": "export const remoteIsDirectory = async (_, path) => path !== '/missing';",
	"./ssh": `export const shQuote = JSON.stringify; export const sshEnv = () => ({});
		export const sshTerminalArgs = (host, command) => ({ command: 'mock-ssh', args: [host.id, command] });`,
});

test("independent local and remote PTYs never replace the default reusable PTY", async () => {
	const ptys = globalThis.terminalTestPtys = [];
	const events = [];
	const terminals = new manager.TerminalManager((event) => events.push(event), async (id) => ({ id, host: `${id}.invalid` }));
	const local = { cwd: resolve("mock-work"), cols: 80, rows: 24 };
	const remote = { ...local, cwd: "/srv/work", hostId: "alpha" };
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
	assert.deepEqual(calls, Array.from({ length: 2 }, () => ["open", tab.cwd, 80, 24, tab.hostId, true]));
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
	delete globalThis.terminalTestRuntime;
	delete globalThis.document;
	delete globalThis.ResizeObserver;
});