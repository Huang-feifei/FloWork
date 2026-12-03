/** Run with node --test scripts/test-terminal-extras.mjs; uses only temporary local files and synthetic PTY output. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { link, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { build } from "esbuild";

const root = join(import.meta.dirname, "..");
const bundle = await build({
	stdin: {
		contents: 'export * from "./src/core/terminal-extras"; export * from "./src/shared/terminal-extras";',
		resolveDir: root,
	},
	bundle: true, platform: "node", format: "esm", write: false, tsconfig: join(root, "tsconfig.node.json"),
});
const { TerminalExtrasManager, TERMINAL_SNIPPET_MAX_BYTES, TERMINAL_SNIPPET_MAX_COUNT, TERMINAL_LOG_MAX_BYTES, TERMINAL_LOG_MAX_COUNT } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`);

async function scenario(t) {
	const dataDir = await mkdtemp(join(tmpdir(), "flowork-terminal-extras-"));
	const active = new Set(["terminal-a", "terminal-b"]);
	const managers = [];
	const createManager = (isTerminalActive = (id) => active.has(id)) => {
		const manager = new TerminalExtrasManager({ dataDir, isTerminalActive });
		managers.push(manager);
		return manager;
	};
	t.after(async () => {
		await Promise.all(managers.map((manager) => manager.dispose()));
		await rm(dataDir, { recursive: true, force: true });
	});
	return { dataDir, active, createManager, manager: createManager(), snippetsFile: join(dataDir, "terminal-snippets.json"), logsDir: join(dataDir, "terminal-logs") };
}

const snippet = { name: "示例", command: "printf 'hello\\n'" };

test("snippet CRUD serializes concurrent writes, preserves commands and survives restart", async (t) => {
	const { manager, createManager, dataDir, snippetsFile } = await scenario(t);
	assert.deepEqual(await manager.listSnippets(), []);
	const [first, second] = await Promise.all([
		manager.createSnippet({ name: "  多行示例  ", command: "echo one\r\n\techo 二  " }),
		manager.createSnippet(snippet),
	]);
	assert.equal(first.name, "多行示例");
	assert.equal(first.command, "echo one\n\techo 二  ");
	assert.notEqual(first.id, second.id);
	const updated = await manager.updateSnippet(second.id, { ...snippet, name: "改名" });
	await manager.removeSnippet(first.id);
	assert.deepEqual(await readdir(dataDir), ["terminal-snippets.json"]);
	assert.deepEqual(JSON.parse(await readFile(snippetsFile, "utf8")), { version: 1, snippets: [updated] });
	await manager.dispose();
	assert.deepEqual(await createManager().listSnippets(), [updated]);
});

test("snippet input and stored data are bounded; corrupt state is not replaced", async (t) => {
	const { manager, snippetsFile } = await scenario(t);
	for (const input of [null, [], { ...snippet, command: " " }, { ...snippet, name: "x\ny" }, { ...snippet, command: "echo\x1b[31m" }, { ...snippet, command: "echo\rmore" }, { ...snippet, command: "界".repeat(TERMINAL_SNIPPET_MAX_BYTES) }, { ...snippet, path: "../outside" }]) {
		await assert.rejects(manager.createSnippet(input));
	}
	await assert.rejects(manager.updateSnippet("../outside", snippet), /无效的记录 ID/);
	const snippets = Array.from({ length: TERMINAL_SNIPPET_MAX_COUNT }, () => ({ id: randomUUID(), ...snippet }));
	const valid = JSON.stringify({ version: 1, snippets });
	await writeFile(snippetsFile, valid);
	await assert.rejects(manager.createSnippet(snippet), /数量上限/);
	assert.equal(await readFile(snippetsFile, "utf8"), valid);
	for (const broken of ["not JSON", JSON.stringify({ version: 1, snippets: [snippets[0], snippets[0]] }), " ".repeat(2 * 1024 * 1024 + 1)]) {
		await writeFile(snippetsFile, broken);
		await assert.rejects(manager.listSnippets(), /无法读取/);
		await assert.rejects(manager.createSnippet(snippet), /无法读取/);
		assert.equal(await readFile(snippetsFile, "utf8"), broken);
	}
});

test("logging is opt-in, isolated, and ends on stop, terminal end or backend shutdown", async (t) => {
	const { manager, active, createManager } = await scenario(t);
	manager.output("terminal-a", "before start");
	assert.deepEqual(await manager.listLogs(), []);
	await assert.rejects(manager.startLog("missing"), /已退出/);
	const a = await manager.startLog("terminal-a");
	const b = await manager.startLog("terminal-b");
	assert.deepEqual(await manager.startLog("terminal-a"), a);
	manager.output("terminal-a", "a-1\r\n");
	manager.output("terminal-b", "\x1b[31m中文\x1b[0m");
	manager.output("other-terminal", "not logged");
	manager.output("terminal-a", "a-2");
	await assert.rejects(manager.removeLog(a.terminalId, a.id), /先停止/);
	await manager.stopLog(a.terminalId);
	active.delete(b.terminalId);
	const ended = manager.terminalEnded(b.terminalId);
	manager.output(a.terminalId, "after stop");
	manager.output(b.terminalId, "after end");
	await ended;
	const restart = await manager.startLog(a.terminalId);
	assert.notEqual(restart.id, a.id);
	manager.output(a.terminalId, "flush on dispose");
	await manager.dispose();
	await assert.rejects(manager.startLog(a.terminalId), /服务已关闭/);

	const restored = createManager();
	const logs = await restored.listLogs();
	assert.equal(logs.length, 3);
	assert.ok(logs.every((log) => log.status === "stopped" && !("path" in log)));
	assert.deepEqual((await restored.listLogs(b.terminalId)).map((log) => log.id), [b.id]);
	assert.equal(await readFile(await restored.resolveLogPath(a.terminalId, a.id), "utf8"), "a-1\r\na-2");
	assert.equal(await readFile(await restored.resolveLogPath(b.terminalId, b.id), "utf8"), "\x1b[31m中文\x1b[0m");
	assert.equal(await readFile(await restored.resolveLogPath(restart.terminalId, restart.id), "utf8"), "flush on dispose");
	await restored.removeLog(a.terminalId, a.id);
	assert.equal((await restored.listLogs(a.terminalId)).length, 1);
});

test("only managed files can be located or removed, and a terminal exit during start leaves no log", async (t) => {
	const { manager, createManager, dataDir, logsDir } = await scenario(t);
	await assert.rejects(manager.startLog("../outside"), /终端 ID/);
	const log = await manager.startLog("terminal-a");
	await manager.stopLog(log.terminalId);
	await assert.rejects(manager.resolveLogPath("terminal-b", log.id), /不存在/);
	await assert.rejects(manager.removeLog("terminal-b", log.id), /不存在/);
	await assert.rejects(manager.resolveLogPath(log.terminalId, "../outside.log"), /记录 ID/);
	const externalFile = join(dataDir, "outside.log");
	await writeFile(externalFile, "untouched");
	const forged = randomUUID();
	await link(externalFile, join(logsDir, `terminal-a.${Date.now()}.${forged}.log`));
	assert.deepEqual((await manager.listLogs()).map((entry) => entry.id), [log.id]);
	await assert.rejects(manager.resolveLogPath(log.terminalId, forged), /不存在/);
	await assert.rejects(manager.removeLog(log.terminalId, forged), /不存在/);
	assert.equal(await readFile(externalFile, "utf8"), "untouched");
	await manager.dispose();
	let aliveChecks = 0;
	const duringStart = createManager(() => ++aliveChecks < 3);
	await assert.rejects(duringStart.startLog("terminal-b"), /已退出/);
	assert.deepEqual(await duringStart.listLogs("terminal-b"), []);
});

async function waitForSize(manager, terminalId, bytes) {
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if ((await manager.listLogs(terminalId)).some((entry) => entry.bytes === bytes)) return;
		await setTimeout(5);
	}
	assert.fail(`log did not reach ${bytes} bytes`);
}

test("log output is bounded per file, does not split UTF-8 at the limit, and has bounded pending writes", async (t) => {
	const { manager } = await scenario(t);
	const a = await manager.startLog("terminal-a");
	const chunk = "x".repeat(256 * 1024);
	for (let written = 0; written < TERMINAL_LOG_MAX_BYTES - 1;) {
		const data = chunk.slice(0, Math.min(chunk.length, TERMINAL_LOG_MAX_BYTES - 1 - written));
		manager.output(a.terminalId, data);
		written += data.length;
		await waitForSize(manager, a.terminalId, written);
	}
	manager.output(a.terminalId, "界");
	manager.output(a.terminalId, "not accepted");
	await manager.stopLog(a.terminalId);
	const [full] = await manager.listLogs(a.terminalId);
	assert.equal(full.status, "limited");
	assert.equal(full.bytes, TERMINAL_LOG_MAX_BYTES - 1);
	const raw = await readFile(await manager.resolveLogPath(a.terminalId, a.id));
	assert.equal(raw.at(-1), "x".charCodeAt(0));

	const b = await manager.startLog("terminal-b");
	for (let i = 0; i < 100_000; i++) manager.output(b.terminalId, "x");
	await manager.stopLog(b.terminalId);
	const [flooded] = await manager.listLogs(b.terminalId);
	assert.equal(flooded.status, "limited");
	assert.ok(flooded.bytes > 0 && flooded.bytes < 100_000);
});

test("the retained log quota requires explicit deletion rather than silently overwriting history", async (t) => {
	const { manager } = await scenario(t);
	for (let i = 0; i < TERMINAL_LOG_MAX_COUNT; i++) {
		await manager.startLog("terminal-a");
		await manager.stopLog("terminal-a");
	}
	const logs = await manager.listLogs();
	assert.equal(logs.length, TERMINAL_LOG_MAX_COUNT);
	await assert.rejects(manager.startLog("terminal-b"), /存储上限/);
	await manager.removeLog(logs[0].terminalId, logs[0].id);
	await manager.startLog("terminal-b");
	assert.equal((await manager.listLogs()).length, TERMINAL_LOG_MAX_COUNT);
});
