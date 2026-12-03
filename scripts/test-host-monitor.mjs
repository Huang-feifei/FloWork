/** Local only: node --test scripts/test-host-monitor.mjs. The SSH module is replaced at bundle time. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const root = join(import.meta.dirname, "..");
const { outputFiles } = await build({
	stdin: {
		contents: `export { HostMonitorScheduler } from "./src/core/host-monitor-scheduler";
			export { parseMonitorOutput } from "./src/core/host-monitor";
			export { boundedMonitorHostIds, REMOTE_MONITOR_HOST_LIMIT, sameMonitorHostConfig } from "./src/shared/remote-monitor";
			export { HOST_KEY_CHANGED_PREFIX } from "./src/shared/protocol";
			export { RemoteMonitorPanel } from "./src/renderer/src/components/terminal/RemoteMonitorPanel";
			export { ServerStatus } from "./src/renderer/src/components/panels/ServerStatus";
			export { setMonitorState } from "monitor-test-store";`,
		resolveDir: root,
	},
	alias: { "@shared": join(root, "src/shared") },
	bundle: true,
	write: false,
	platform: "node",
	format: "esm",
	jsx: "automatic",
	plugins: [{
		name: "local-monitor-mocks",
		setup(builder) {
			builder.onResolve({ filter: /^react(?:\/jsx-runtime)?$/ }, ({ path }) => ({ path: import.meta.resolve(path), external: true }));
			builder.onResolve({ filter: /^\.\/ssh$|^\.\.\/\.\.\/store$|^monitor-test-store$|^\.\.\/\.\.\/api\/client$|^\.\.\/lib\/browser$/ }, ({ path }) => ({
				path: path === "monitor-test-store" ? "store" : path.split("/").at(-1), namespace: "mock",
			}));
			const mocks = {
				ssh: 'export function sshRun() { throw new Error("Unexpected SSH call in a local monitor test"); }',
				store: `let state;
					export const setMonitorState = (next) => { state = next; };
					export const useApp = Object.assign((select) => select(state), { getState: () => state });`,
				client: `export const api = new Proxy({}, { get() { throw new Error("Unexpected monitor API access while rendering"); } });
					export const errorText = () => "mock";
					export const hostKeyErrorHost = () => null;`,
				browser: "export const useBrowserOcclusion = () => {};",
			};
			builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks[path] }));
		},
	}],
});
const {
	HostMonitorScheduler, parseMonitorOutput, HOST_KEY_CHANGED_PREFIX, boundedMonitorHostIds, REMOTE_MONITOR_HOST_LIMIT, sameMonitorHostConfig,
	RemoteMonitorPanel, ServerStatus, setMonitorState,
} = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

const SAMPLE = `##cpu_start
cpu  20 2 8 60 10 0 0 0 4 0
##load
 00:00:00 up 1 day,  1 user,  load average: 0.10, 0.20, 0.30
4
##mem
               total        used        free      shared  buff/cache   available
Mem:            1000         300         250           5         450         600
##disk
Filesystem     Size  Used Avail Use% Mounted on
/dev/a          10G    9G    1G  90% /extra
/dev/b          10G    4G    6G  40% /
##cpu_end
cpu  26 2 12 77 13 0 0 0 5 0
##logs
mock journal is single-host detail only
`;

test("parses CPU deltas, available memory and root usage without mixing them with load", () => {
	const full = parseMonitorOutput(SAMPLE, 123, 5.2);
	assert.deepEqual(full.metrics, { cpuPercent: 33, memoryPercent: 40, diskPercent: 40, latencyMs: 5.2 });
	assert.equal(full.diskMount, "/");
	assert.equal(full.load, "0.10 0.20 0.30");
	assert.equal(full.cores, 4);
	assert.equal(full.memory.usedMb, 400);
	assert.equal(parseMonitorOutput(SAMPLE.replace(/^\/dev\/b.*$/m, "")).diskMount, "/extra");
});

test("unsupported and invalid metrics are null while actual zero remains zero", () => {
	const missing = parseMonitorOutput(`##cpu_start
cpu 3 0 2 1
##cpu_end
cpu 1 0 3 4
##mem
 total used free shared buffers cached
Mem: 100 0 100 0 0 0
##disk
/dev/a 10G 9G 1G - /
`);
	assert.deepEqual(missing.metrics, { cpuPercent: null, memoryPercent: null, diskPercent: null, latencyMs: null });
	assert.equal(missing.diskMount, null);
	const zeros = parseMonitorOutput(`##cpu_start
cpu 1 2 3 4
##cpu_end
cpu 1 2 3 5
##mem
 total used free shared buff/cache available
Mem: 100 0 100 0 0 100
##disk
/dev/a 10G 0G 10G 0% /
`);
	assert.deepEqual(zeros.metrics, { cpuPercent: 0, memoryPercent: 0, diskPercent: 0, latencyMs: null });
});

test("journal contents remain single-host text even if they look like resource sections", () => {
	const contents = "##disk\n/dev/x 10G 0G 10G 0% /private-journal-text\n##cpu_end\ncpu 20 2 8 60 10 0 0 0";
	const detail = parseMonitorOutput(SAMPLE + contents);
	assert.equal(detail.diskMount, "/");
	assert.equal(detail.metrics.diskPercent, 40);
	assert.equal(detail.metrics.cpuPercent, 33);
	assert.deepEqual(detail.logs.slice(1), contents.split("\n"));
});

const flush = () => new Promise((resolve) => setImmediate(resolve));
function fixture(concurrency = 2) {
	let now = 1_000;
	const started = [];
	const active = new Map();
	const configs = new Map();
	const monitor = new HostMonitorScheduler(async (hostId) => ({ id: hostId, host: configs.get(hostId) ?? hostId }), {
		concurrency,
		now: () => now,
		probe: (host) => new Promise((resolve, reject) => {
			assert.ok(!active.has(host.id), `duplicate probe for ${host.id}`);
			assert.ok(active.size < concurrency, "global concurrency exceeded");
			started.push(host.id);
			active.set(host.id, {
				host: host.host,
				pass() { active.delete(host.id); resolve(parseMonitorOutput(SAMPLE, now, 42)); },
				fail(message = "mock private SSH diagnostic") { active.delete(host.id); reject(new Error(message)); },
			});
		}),
	});
	return { monitor, started, active, configs, advance: (ms) => { now += ms; } };
}

test("batch and detail share hostId in-flight; free slots are never filled in the background", async () => {
	const { monitor, started, active, advance } = fixture();
	assert.deepEqual(started, []);
	const first = monitor.snapshots(["a", "b", "a", "c", "d"]);
	assert.deepEqual(first.map(({ hostId, pending }) => [hostId, pending]), [["a", true], ["b", true], ["c", false], ["d", false]]);
	const detail = monitor.snapshot("a");
	await assert.rejects(monitor.snapshot("c"), /繁忙/);
	await flush();
	assert.deepEqual(started, ["a", "b"]);
	active.get("a").pass();
	assert.deepEqual((await detail).logs, ["mock journal is single-host detail only"]);
	assert.equal((await monitor.snapshot("a")).metrics.cpuPercent, 33);
	active.get("b").pass();
	await flush();
	advance(10_000);
	await flush();
	assert.deepEqual(started, ["a", "b"], "stopping requests leaves nothing queued");
	const second = monitor.snapshots(["a", "b", "c", "d"]);
	await flush();
	assert.deepEqual(started, ["a", "b", "c", "d"], "unseen hosts receive slots before older hosts retry");
	assert.deepEqual(second[0].reading.metrics, (await detail).metrics);
	assert.ok(!JSON.stringify(second).includes("mock journal"));
	active.get("c").pass();
	active.get("d").pass();
	await flush();
	monitor.dispose();
});

test("failure retains stale reading and history, with no raw SSH diagnostic", async () => {
	const { monitor, active, advance } = fixture();
	const initial = monitor.snapshot("a");
	await flush();
	active.get("a").pass();
	await initial;
	advance(10_000);
	monitor.snapshots(["a"]);
	const failed = monitor.snapshot("a");
	await flush();
	active.get("a").fail();
	await assert.rejects(failed, { message: "读取主机状态失败，请检查主机配置或 SSH 连接。" });
	const [stale] = monitor.snapshots(["a"]);
	assert.equal(stale.pending, false);
	assert.equal(stale.stale, true);
	assert.ok(stale.error);
	assert.equal(stale.reading.probedAt, 1_000);
	assert.deepEqual(stale.history, [stale.reading]);
	assert.ok(!JSON.stringify(stale).includes("mock private"));
	advance(10_000);
	const recovered = monitor.snapshot("a");
	await flush();
	active.get("a").pass();
	await recovered;
	const [fresh] = monitor.snapshots(["a"]);
	assert.equal(fresh.stale, false);
	assert.equal(fresh.error, null);
	assert.deepEqual(fresh.history.map((sample) => sample.probedAt), [1_000, 21_000]);
});

test("invalidation clears history and detaches an old success without freeing its SSH slot", async () => {
	const { monitor, active, configs, advance } = fixture();
	const initial = monitor.snapshot("a");
	await flush();
	active.get("a").pass();
	await initial;
	advance(10_000);
	const old = monitor.snapshot("a");
	const rejected = assert.rejects(old, /配置已修改或删除/);
	await flush();
	configs.set("a", "new-a");
	monitor.invalidate("a");
	const [waiting, other, blocked] = monitor.snapshots(["a", "b", "c"]);
	assert.deepEqual(waiting, { hostId: "a", reading: null, history: [], pending: false, stale: false, error: null });
	assert.equal(other.pending, true);
	assert.equal(blocked.pending, false);
	await assert.rejects(monitor.snapshot("a"), /繁忙/);
	await flush();
	active.get("a").pass();
	await rejected;
	const [freshPending] = monitor.snapshots(["a"]);
	assert.equal(freshPending.pending, true);
	assert.equal(freshPending.reading, null);
	assert.deepEqual(freshPending.history, []);
	const fresh = monitor.snapshot("a");
	await flush();
	assert.equal(active.get("a").host, "new-a");
	advance(1_000);
	active.get("a").pass();
	active.get("b").pass();
	await fresh;
	assert.deepEqual(monitor.snapshots(["a"])[0].history.map((point) => point.probedAt), [12_000]);
	monitor.dispose();
});

test("invalidation while resolving the deleted host prevents starting its SSH probe", async () => {
	let finishLookup;
	let probes = 0;
	const monitor = new HostMonitorScheduler(() => new Promise((resolve) => { finishLookup = resolve; }), {
		probe: async () => { probes++; return parseMonitorOutput(SAMPLE); },
	});
	const detail = monitor.snapshot("a");
	const rejected = assert.rejects(detail, /配置已修改或删除/);
	await flush();
	monitor.invalidate("a");
	finishLookup({ id: "a" });
	await rejected;
	assert.equal(probes, 0);
	monitor.dispose();
});

test("host-key failures retain only the single-host marker and batch-safe text", async () => {
	const { monitor, active } = fixture();
	const request = monitor.snapshot("a");
	const marker = `${HOST_KEY_CHANGED_PREFIX}a`;
	const rejection = assert.rejects(request, { message: marker });
	await flush();
	active.get("a").fail(`${marker}\nmock private path & fingerprint`);
	await rejection;
	const [batch] = monitor.snapshots(["a"]);
	assert.match(batch.error, /主机密钥/);
	assert.doesNotMatch(JSON.stringify(batch), /FLOWORK_HOST_KEY_CHANGED|mock private/);

	const invalidated = monitor.snapshot("a");
	const detached = assert.rejects(invalidated, /配置已修改或删除/);
	await flush();
	monitor.invalidate("a");
	active.get("a").fail(`${marker}\nold private SSH diagnostic`);
	await detached;
	assert.equal(monitor.snapshots(["a"])[0].error, null);
	monitor.dispose();
});

test("selection normalization and batch results use the same 100 unique-host cap", async () => {
	const raw = [null, "", "x".repeat(129), "deleted", ...Array.from({ length: 105 }, (_, i) => `id-${i}`), "id-0"];
	const valid = new Set(raw.slice(4));
	const ids = boundedMonitorHostIds(["id-0", "id-0", ...raw], valid);
	assert.equal(REMOTE_MONITOR_HOST_LIMIT, 100);
	assert.equal(ids.length, 100);
	assert.equal(ids[0], "id-0");
	assert.equal(ids.at(-1), "id-99");
	assert.ok(!ids.includes("deleted"));
	const { monitor } = fixture();
	assert.equal(monitor.snapshots(raw).length, 100);
	monitor.dispose();
	await flush();
});

test("same-ID edits do not share a renderer scope, but unrelated host list updates do", () => {
	const host = { id: "a", host: "test.example", createdAt: 1, auth: "agent" };
	assert.equal(sameMonitorHostConfig(host, { ...host, platform: "linux" }), true);
	assert.equal(sameMonitorHostConfig(host, { ...host, port: 2222 }), false);
	assert.equal(sameMonitorHostConfig(host, { ...host, name: "renamed" }), false);
	assert.equal(sameMonitorHostConfig(host, undefined), false);
});

const render = (Component) => renderToStaticMarkup(createElement(Component));
const TEST_HOST = { id: "test-host", host: "mock.example", name: "Mock host", auth: "agent", createdAt: 1 };

test("batch page distinguishes empty, unselected and unavailable SSH states on initial render", () => {
	setMonitorState({ hosts: [], info: { ssh: "mock" } });
	const empty = render(RemoteMonitorPanel);
	assert.match(empty, /还没有可监控的远程主机/);
	assert.doesNotMatch(empty, /aria-label="监控主机列表"/);
	setMonitorState({ hosts: [TEST_HOST], info: { ssh: null } });
	const unselected = render(RemoteMonitorPanel);
	assert.match(unselected, /未找到可用的 OpenSSH 客户端/);
	assert.match(unselected, /请选择要监控的主机/);
	assert.match(unselected, /<button[^>]* disabled=""[^>]*>启动监控<\/button>/);
	assert.doesNotMatch(unselected, /aria-label="主机监控详情"/);
});

test("stored profiles are escaped and not selected or started on initial render", () => {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		value: { getItem: () => JSON.stringify([{ name: "<img> profile", hostIds: [TEST_HOST.id] }]) },
	});
	try {
		setMonitorState({ hosts: [TEST_HOST], info: { ssh: "mock" } });
		const html = render(RemoteMonitorPanel);
		assert.match(html, /&lt;img&gt; profile/);
		assert.doesNotMatch(html, /<img>| checked=|aria-label="监控主机列表"/);
		assert.match(html, /<button[^>]* disabled=""[^>]*>启动监控<\/button>/);
	} finally {
		if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
		else delete globalThis.localStorage;
	}
});

test("single-host panel does not show prior details after the host is removed", () => {
	const project = { id: "project", hostId: TEST_HOST.id };
	setMonitorState({ activeProjectId: project.id, projects: { projects: [project] }, hosts: [] });
	assert.match(render(ServerStatus), /未找到当前项目的远程主机配置/);
	setMonitorState({ activeProjectId: project.id, projects: { projects: [project] }, hosts: [TEST_HOST] });
	assert.match(render(ServerStatus), /尚未读取服务器状态/);
});

test("trend retention is bounded by count and time; dispose stops new probes", async () => {
	const { monitor, active, started, advance } = fixture(1);
	for (let i = 0; i < 30; i++) {
		const sample = monitor.snapshot("a");
		await flush();
		active.get("a").pass();
		await sample;
		advance(3_000);
	}
	assert.equal(monitor.snapshots(["a"])[0].history.length, 24);
	advance(300_001);
	const [aged] = monitor.snapshots(["a"]);
	assert.equal(aged.history.length, 0);
	assert.equal(aged.stale, true);
	assert.equal(aged.pending, true);
	monitor.dispose();
	await flush();
	assert.equal(started.length, 30, "dispose before host resolution prevents starting SSH");
	assert.throws(() => monitor.snapshots(["a"]), /已停止/);
	await assert.rejects(monitor.snapshot("a"), /已停止/);
});
