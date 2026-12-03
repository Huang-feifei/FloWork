/** node --test scripts/test-remote-workbench.mjs — source-only desktop IPC regression, no Electron build, SSH or DB. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { root } from "./runtime.mjs";

// Run the real renderer API → preload → registerIpc → Backend in one process.
// Only the Electron transport, native PTY and external I/O boundaries are replaced.
const mocks = {
	electron: `
		import { EventEmitter } from 'node:events';
		const events = new EventEmitter();
		const handlers = new Map();
		const mainFrame = { url: 'file:///workbench-test.html' };
		const webContents = { mainFrame, send: (channel, ...args) => events.emit(channel, {}, ...structuredClone(args)) };
		export const windowFixture = { webContents, isDestroyed: () => false };
		export const resetIpc = () => { handlers.clear(); events.removeAllListeners(); };
		export const app = { getVersion: () => '1.0.0', getPath: () => process.env.FLOWORK_DATA_DIR, isPackaged: false };
		export const ipcMain = { handle(channel, fn) {
			if (handlers.has(channel)) throw new Error('Duplicate IPC handler: ' + channel);
			handlers.set(channel, fn);
		} };
		export const ipcRenderer = {
			async invoke(channel, ...args) {
				const handler = handlers.get(channel);
				if (!handler) throw new Error('Missing IPC handler: ' + channel);
				return handler({ sender: webContents, senderFrame: mainFrame }, ...structuredClone(args));
			},
			on: events.on.bind(events), off: events.off.bind(events),
		};
		export const contextBridge = { exposeInMainWorld: (name, api) => { window[name] = api; } };
		export const net = { fetch: () => { throw new Error('Network fetch not allowed'); } };
		export const dialog = {}, nativeTheme = {}, shell = {}, protocol = {}, session = {}, WebContentsView = undefined;
	`,
	"node-pty": `
		export const ptys = [];
		export function spawn(shell, _args, { cwd, cols, rows }) {
			let onData, onExit;
			const pty = {
				shell, cwd, cols, rows, writes: [], resizes: [], kills: 0,
				onData: (fn) => { onData = fn; }, onExit: (fn) => { onExit = fn; },
				output: (data) => onData(data), exit: (exitCode) => onExit({ exitCode }),
				write: (data) => pty.writes.push(data), resize: (...size) => pty.resizes.push(size),
				kill: () => { pty.kills++; pty.exit(0); },
			};
			ptys.push(pty);
			return pty;
		}
	`,
	"node:child_process": `
		export const blocked = [];
		export function deny(kind) {
			blocked.push(kind);
			throw new Error('Blocked external I/O in workbench test: ' + kind);
		}
		export const spawn = () => deny('spawn'), execFile = () => deny('execFile');
		// Windows Git Bash discovery may ask the registry and PATH; pretend neither finds it.
		export const execFileSync = (cmd) => cmd === 'reg' || cmd === 'where' ? '' : deny('execFileSync');
	`,
	"node:net": `
		import { deny } from 'node:child_process';
		export { isIP } from 'net';
		export const createServer = () => deny('net.createServer'), createConnection = () => deny('net.createConnection');
	`,
};
const bundle = await build({
	stdin: { resolveDir: root, contents: `
		import './src/preload/index';
		export { api } from './src/renderer/src/api/client';
		export { transport } from './src/renderer/src/api/transport';
		export { registerIpc, RENDERER_CLIENT_ID } from './src/main/ipc';
		export { Backend } from './src/core/backend';
		export { REMOTE_MONITOR_HOST_LIMIT } from './src/shared/remote-monitor';
		export { windowFixture, resetIpc } from 'electron';
		export { ptys } from 'node-pty';
		export { blocked } from 'node:child_process';
	` },
	bundle: true, platform: "node", format: "esm", write: false, tsconfig: join(root, "tsconfig.node.json"),
	// Give createRequire() in the design preview dependency a file URL; keep window local to the bundle.
	define: { "import.meta.url": JSON.stringify(import.meta.url), window: "__testWindow" },
	banner: { js: "const __testWindow = {};" },
	plugins: [{ name: "workbench-offline-boundaries", setup(b) {
		b.onResolve({ filter: /^(electron|node-pty|node:child_process|node:net)$/ }, ({ path }) => ({ path, namespace: "workbench-mock" }));
		b.onLoad({ filter: /.*/, namespace: "workbench-mock" }, ({ path }) => ({ contents: mocks[path] }));
	} }],
});
const {
	api, transport, registerIpc, RENDERER_CLIENT_ID, Backend, REMOTE_MONITOR_HOST_LIMIT, windowFixture, resetIpc, ptys, blocked,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`);

// node:test runs these top-level tests serially; each uses a fresh data directory and IPC registry.
async function scenario(t, expectedExternalIo = []) {
	const work = await mkdtemp(join(tmpdir(), "flowork-remote-workbench-"));
	const data = join(work, "data"), agent = join(work, "agent"), cwd = join(work, "cwd");
	const env = { FLOWORK_DATA_DIR: data, FLOWORK_PI_AGENT_DIR: agent, FLOWORK_SSH: process.execPath };
	const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
	Object.assign(process.env, env);
	ptys.length = 0;
	blocked.length = 0;
	const revealed = [], dialogs = [];
	let backend;
	const stop = async () => { await backend?.shutdown(); backend = undefined; };
	t.after(async () => {
		try {
			await stop();
			assert.deepEqual(blocked, expectedExternalIo, "unexpected SSH/DB process or socket attempt");
		} finally {
			resetIpc();
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete process.env[key]; else process.env[key] = value;
			}
			await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	});
	await Promise.all([mkdir(data), mkdir(agent), mkdir(cwd)]);
	await writeFile(join(agent, "settings.json"), JSON.stringify({ shellPath: "workbench-test-shell" }));
	const start = () => {
		resetIpc();
		backend = new Backend({
			shell: "electron", version: "1.0.0", spawnWorker: () => assert.fail("unexpected worker"),
			revealItem: (path) => revealed.push(path),
			pickTransferFile: async () => { dialogs.push(["upload"]); return null; },
			pickSavePath: async (name) => { dialogs.push(["download", name]); return null; },
		});
		registerIpc(backend, () => windowFixture, () => undefined, (url) => url === "file:///workbench-test.html", () => assert.fail("unexpected restart"));
		return backend;
	};
	return { backend: start(), start, stop, data, cwd, revealed, dialogs };
}

const addHost = async () => (await api.hosts.add({ host: "workbench.invalid", auth: "agent" })).host;
const extras = (name, params) => transport.request(`terminalExtras.${name}`, params);

test("explicit local terminal.open does not infer a host from a registered remote cwd", async (t) => {
	await scenario(t, ["spawn"]); // only the legacy control is allowed to reach the offline SSH guard
	const host = await addHost();
	const cwd = `/flowork-nonexistent-${randomUUID()}`;
	const { project } = await api.projects.addRemote(host.id, cwd);
	assert.equal(project.hostId, host.id);
	assert.equal(project.path, cwd);

	// The renderer API sends hostId: null. A remote project is not a valid local directory.
	await assert.rejects(api.terminal.open(cwd, 80, 24), /终端的工作目录不存在或不是文件夹/);
	assert.deepEqual(blocked, []);
	assert.equal(ptys.length, 0);
	// Legacy client omits hostId for exactly the same cwd, proving the fixture really triggers inference.
	await assert.rejects(transport.request("terminal.open", { cwd, cols: 80, rows: 24 }), /远程目录不存在或不是文件夹/);
	assert.deepEqual(blocked, ["spawn"]);
});

test("two isolated PTYs route independently and releaseClient preserves only the default PTY", async (t) => {
	const { backend, cwd } = await scenario(t);
	const { terminal } = api;
	const normal = await terminal.open(cwd, 80, 24);
	const one = await terminal.open(cwd, 90, 28, undefined, true);
	const two = await terminal.open(cwd, 110, 32, undefined, true);
	const ids = [normal, one, two].map(({ terminalId }) => terminalId);
	assert.equal(new Set(ids).size, 3);
	assert.ok([normal, one, two].every(({ reused, shell }) => !reused && shell === "workbench-test-shell"));
	assert.deepEqual(ptys.map((p) => [p.cwd, p.cols, p.rows]), [[cwd, 80, 24], [cwd, 90, 28], [cwd, 110, 32]]);
	const reused = { ...normal, reused: true };
	assert.deepEqual(await terminal.open(cwd, 80, 24), reused);

	await terminal.write(one.terminalId, "one\r");
	await terminal.write(two.terminalId, "two\r");
	await terminal.resize(one.terminalId, 100, 30);
	await terminal.resize(two.terminalId, 130, 40);
	assert.deepEqual(ptys.map((p) => p.writes), [[], ["one\r"], ["two\r"]]);
	assert.deepEqual(ptys.map((p) => p.resizes), [[], [[100, 30]], [[130, 40]]]);
	const pushes = [];
	const unsubscribe = api.onPush((push) => pushes.push(push));
	ptys[1].output("pane 1\r\n");
	ptys[2].output("pane 2\r\n");
	assert.deepEqual(pushes, [
		{ type: "terminal_data", terminalId: one.terminalId, data: "pane 1\r\n" },
		{ type: "terminal_data", terminalId: two.terminalId, data: "pane 2\r\n" },
	]);
	await backend.releaseClient(RENDERER_CLIENT_ID);
	assert.deepEqual(ptys.map((p) => p.kills), [0, 1, 1]);
	for (const id of [one.terminalId, two.terminalId]) await assert.rejects(terminal.write(id, "stale"), /终端不存在或已退出/);
	ptys[1].output("stale output");
	assert.equal(pushes.length, 2);
	unsubscribe();
	assert.deepEqual(await terminal.open(cwd, 80, 24), reused);
	await terminal.write(normal.terminalId, "still here\r");
	assert.deepEqual(ptys[0].writes, ["still here\r"]);
});

test("terminalExtras snippet CRUD is wired through desktop IPC", async (t) => {
	await scenario(t);
	assert.deepEqual(await extras("listSnippets"), []);
	const created = await extras("createSnippet", { input: { name: "  示例  ", command: "echo one\r\necho 二" } });
	assert.ok(created.id);
	assert.deepEqual(await extras("listSnippets"), [{ id: created.id, name: "示例", command: "echo one\necho 二" }]);
	const input = { name: "更新", command: "echo three" };
	assert.deepEqual(await extras("updateSnippet", { id: created.id, input }), { id: created.id, ...input });
	assert.deepEqual(await extras("listSnippets"), [{ id: created.id, ...input }]);
	assert.equal(await extras("removeSnippet", { id: created.id }), null);
	assert.deepEqual(await extras("listSnippets"), []);
});

test("terminalExtras logs record only their PTY output and stop on explicit stop or PTY exit", async (t) => {
	const { data, cwd, revealed } = await scenario(t);
	const { terminalId: first } = await api.terminal.open(cwd, 80, 24, undefined, true);
	const { terminalId: second } = await api.terminal.open(cwd, 80, 24, undefined, true);
	ptys[0].output("before opt-in");
	assert.deepEqual(await extras("listLogs", {}), []);
	const firstLog = await extras("startLog", { terminalId: first });
	const secondLog = await extras("startLog", { terminalId: second });
	assert.equal(firstLog.status, "recording");
	assert.equal(secondLog.status, "recording");
	const firstOutput = "pane 1 中文\r\n", secondOutput = "pane 2\r\n";
	await api.terminal.write(first, "not echoed\r");
	ptys[0].output(firstOutput);
	ptys[1].output(secondOutput);
	assert.equal(await extras("stopLog", { terminalId: first }), null);
	ptys[0].output("after stop");
	ptys[1].exit(7);
	ptys[1].output("after exit");
	assert.equal((await extras("listLogs", { terminalId: second }))[0]?.status, "stopped", "PTY exit must end recording without a stop request");
	// Await any already-closing file writes before asserting exact contents.
	await extras("stopLog", { terminalId: second });
	for (const [log, output] of [[firstLog, firstOutput], [secondLog, secondOutput]]) {
		const ref = { terminalId: log.terminalId, id: log.id };
		assert.deepEqual(await extras("listLogs", { terminalId: log.terminalId }), [
			{ ...ref, startedAt: log.startedAt, bytes: Buffer.byteLength(output), status: "stopped" },
		]);
		assert.equal(await extras("revealLog", ref), null);
		const path = revealed.at(-1);
		assert.equal(dirname(path), join(data, "terminal-logs"));
		assert.equal(await readFile(path, "utf8"), output);
		assert.equal(await extras("removeLog", ref), null);
		await assert.rejects(readFile(path), { code: "ENOENT" });
	}
	assert.deepEqual(await extras("listLogs", {}), []);
});

test("monitor.snapshots accepts the host limit and rejects larger requests before deduplication", async (t) => {
	await scenario(t);
	// Intentionally unregistered ids: even a valid request cannot reach SSH.
	const hostIds = Array.from({ length: REMOTE_MONITOR_HOST_LIMIT }, (_, i) => `missing-${i}`);
	assert.deepEqual((await api.monitor.snapshots(hostIds)).map(({ hostId }) => hostId), hostIds);
	await assert.rejects(api.monitor.snapshots([...hostIds, hostIds[0]]), /监控主机列表无效/);
	await assert.rejects(api.monitor.snapshots(["x".repeat(129)]), /监控主机列表无效/);
});

test("forwards.create and forwards.list persist definitions without starting them", async (t) => {
	const { data, start, stop } = await scenario(t);
	const host = await addHost();
	const input = { name: "Workbench", hostId: host.id, kind: "local", listenPort: 8030, destinationHost: "app.invalid", destinationPort: 3000 };
	assert.deepEqual(await api.forwards.list(), []);
	const created = await api.forwards.create(input);
	const definition = { ...input, id: created.id, createdAt: created.createdAt };
	assert.ok(created.id && Number.isSafeInteger(created.createdAt));
	assert.deepEqual(created, { ...definition, status: "stopped" });
	assert.deepEqual(await api.forwards.list(), [created]);
	assert.deepEqual(JSON.parse(await readFile(join(data, "port-forwards.json"), "utf8")), { version: 1, definitions: [definition] });
	await stop();
	start();
	assert.deepEqual(await api.forwards.list(), [created]);
});

test("SFTP copy reaches the backend and rejects a same-directory destination before using SSH", async (t) => {
	await scenario(t);
	const host = await addHost();
	await assert.rejects(api.transfers.copy(host.id, "/srv/workbench/report.txt", "/srv/workbench"), /同一|相同|原地/);
	assert.deepEqual(await api.transfers.list(), []);
});

test("canceling either SFTP picker leaves no transfer task", async (t) => {
	const { dialogs } = await scenario(t);
	const host = await addHost();
	assert.deepEqual(await api.transfers.list(), []);
	assert.equal(await api.transfers.pickUpload(host.id, "/srv/workbench"), null);
	assert.deepEqual(await api.transfers.list(), []);
	assert.equal(await api.transfers.pickDownload(host.id, "/srv/workbench/report?.txt"), null);
	assert.deepEqual(dialogs, [["upload"], ["download", "report_.txt"]]);
	assert.deepEqual(await api.transfers.list(), []);
});
