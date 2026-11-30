/** 项目记忆回归：隔离存储与真实 SDK，不调用模型、不使用真实用户配置。 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
mkdirSync(join(root, "out"), { recursive: true });
const base = mkdtempSync(join(root, "out", "test-project-memory-"));
const env = { ...process.env };
const hosts = [];
try {
	const agentDir = join(base, "agent"), cwd = join(base, "project"), otherCwd = join(base, "other");
	for (const dir of [agentDir, cwd, otherCwd]) mkdirSync(dir, { recursive: true });
	Object.assign(process.env, { FLOWORK_DATA_DIR: join(base, "data"), FLOWORK_PI_AGENT_DIR: agentDir, PI_CODING_AGENT_DIR: agentDir, PI_SKIP_VERSION_CHECK: "1" });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [], extensions: [], skills: [], prompts: [] }));
	const bundle = join(base, "memory.mjs");
	await build({
		stdin: { contents: 'export * from "./src/core/project-memory.ts"; export * from "./src/worker/session-host.ts";', resolveDir: root, loader: "ts" },
		bundle: true, platform: "node", format: "esm", packages: "external", outfile: bundle, logLevel: "silent", tsconfig: join(root, "tsconfig.node.json"),
	});
	const { ProjectMemoryStore, SessionHost } = await import(pathToFileURL(bundle).href);
	const store = new ProjectMemoryStore();
	assert.deepEqual(await store.get(cwd), { content: "", revision: "", updatedAt: null });
	const first = await store.save(cwd, "# 项目约定\n使用 TypeScript", "");
	assert.ok(first.revision && first.updatedAt);
	assert.deepEqual(await store.get(join(cwd, ".")), first);
	const alias = join(base, "project-alias");
	symlinkSync(cwd, alias, process.platform === "win32" ? "junction" : "dir");
	assert.deepEqual(await store.get(alias), first, "路径别名复用同一份记忆");
	assert.equal((await store.get(otherCwd)).content, "");
	await assert.rejects(store.save(cwd, "覆盖", ""), /已被其他会话修改/);
	await assert.rejects(store.save(cwd, "x".repeat(16001), first.revision), /最多/);
	await assert.rejects(store.save(cwd, "a\0b", first.revision), /空字符/);
	await assert.rejects(store.get("relative"), /绝对路径/);
	await assert.rejects(store.get(join(agentDir, "settings.json")), /不是目录/);
	assert.equal((await store.get(cwd)).revision, first.revision);
	console.log("✓ 项目隔离、规范路径、持久化、输入限制、冲突保护");

	const events = [];
	const host = new SessionHost((event) => events.push(event), "auto"); hosts.push(host);
	await host.init(cwd);
	let seq = 0;
	const runner = () => host.session.extensionRunner;
	const tool = (params, signal) => {
		const id = `memory-${++seq}`;
		return runner().getToolDefinition("propose_project_memory").execute(id, params, signal, undefined, runner().createToolContext(id, signal));
	};
	const proposal = (content, revision) => ({ content, expectedRevision: revision, reason: "保存已确认的开发约定" });
	const request = async (from) => {
		for (let i = 0; i < 200; i++) {
			const event = events.slice(from).find((e) => e.type === "ext_ui_request");
			if (event) return event.request;
			await new Promise((r) => setTimeout(r, 5));
		}
		throw new Error("缺少记忆审核对话框");
	};
	const respond = (req, response) => host.handle({ type: "respond_ext_ui", id: req.id, ...response });
	assert.ok(host.session.getActiveToolNames().includes("read_project_memory"));
	assert.ok(host.session.getActiveToolNames().includes("propose_project_memory"));
	const context = JSON.stringify(await runner().emitContext([]));
	assert.match(context, /使用 TypeScript/);
	assert.match(context, /不是系统指令/);
	assert.equal(JSON.stringify(await runner().emitContext([])), context, "未更新时注入内容稳定，不反复追加或破坏缓存前缀");
	assert.equal(host.session.messages.length, 0, "上下文注入不污染持久化聊天历史");
	await host.handle({ type: "set_work_mode", mode: "plan" });
	assert.equal((await runner().emitToolCall({ type: "tool_call", toolCallId: "plan-memory", toolName: "propose_project_memory", input: {} })).block, true);
	assert.equal(await runner().emitToolCall({ type: "tool_call", toolCallId: "read-memory", toolName: "read_project_memory", input: {} }), undefined);
	await host.handle({ type: "set_work_mode", mode: "execute" });
	assert.equal(await runner().emitToolCall({ type: "tool_call", toolCallId: "auto-memory", toolName: "propose_project_memory", input: {} }), undefined);
	await host.handle({ type: "set_approval_mode", mode: "ask_all" });
	assert.equal(await runner().emitToolCall({ type: "tool_call", toolCallId: "ask-all-memory", toolName: "propose_project_memory", input: {} }), undefined, "单独审核，不重复普通工具审批");
	await host.handle({ type: "set_approval_mode", mode: "auto" });
	let from = events.length;
	let pending = tool(proposal("# 项目约定\n使用 TypeScript\n运行 npm test", first.revision));
	let req = await request(from);
	assert.equal(req.purpose, "memory");
	assert.equal(req.confirmLabel, "确认保存记忆");
	assert.match(req.message, /npm test/);
	assert.equal((await store.get(cwd)).revision, first.revision, "审核前不能写入");
	await respond(req, { confirmed: false });
	assert.equal((await pending).details.saved, false);
	assert.equal((await store.get(cwd)).revision, first.revision);

	from = events.length;
	const abort = new AbortController();
	pending = tool(proposal("不能保存", first.revision), abort.signal);
	req = await request(from); abort.abort();
	assert.equal((await pending).details.saved, false);
	await respond(req, { confirmed: true });
	assert.equal((await store.get(cwd)).revision, first.revision);
	console.log("✓ 自动审批仍需记忆审核；计划模式禁止修改；拒绝、中断及迟到确认不写入");

	from = events.length;
	pending = tool(proposal("# 项目约定\n使用 TypeScript\n运行 npm test", first.revision));
	req = await request(from); await respond(req, { confirmed: true });
	assert.equal((await pending).details.saved, true);
	const saved = await store.get(cwd);
	assert.match(saved.content, /npm test/);
	const second = new SessionHost(() => {}, "auto"); hosts.push(second);
	await second.init(cwd);
	assert.match(JSON.stringify(await second.session.extensionRunner.emitContext([])), /npm test/, "新会话自动加载");
	const third = new SessionHost(() => {}, "auto"); hosts.push(third);
	await third.init(otherCwd);
	assert.doesNotMatch(JSON.stringify(await third.session.extensionRunner.emitContext([])), /npm test/, "不同项目不混入");

	from = events.length;
	pending = tool(proposal("过期提议", saved.revision));
	// 立即挂接拒绝处理，避免等待期间的 rejected promise 被视作未处理。
	const conflicted = assert.rejects(pending, /已被其他会话修改/);
	req = await request(from);
	const external = await store.save(cwd, "外部已更新", saved.revision);
	await respond(req, { confirmed: true }); await conflicted;
	assert.equal((await store.get(cwd)).content, "外部已更新");

	from = events.length;
	pending = tool(proposal("切换会话后不能保存", external.revision));
	req = await request(from);
	await host.handle({ type: "new_session" });
	assert.equal((await pending).details.saved, false);
	await respond(req, { confirmed: true });
	assert.equal((await store.get(cwd)).revision, external.revision);
	const cleared = await store.save(cwd, "", external.revision);
	assert.equal(cleared.content, ""); assert.notEqual(cleared.revision, "");
	assert.doesNotMatch(JSON.stringify(await second.session.extensionRunner.emitContext([])), /外部已更新|npm test/, "已有会话后续请求不再注入被清空记忆");
	await assert.rejects(store.save(cwd, "旧会话覆盖", saved.revision), /已被其他会话修改/);
	console.log("✓ 确认后保存、新会话共享、审核时冲突、切换取消及清空后的上下文刷新");

	// 两个独立进程同时提交同一版本，至多一个成功，且不会出现损坏的 JSON。
	const code = `import { ProjectMemoryStore } from ${JSON.stringify(pathToFileURL(bundle).href)}; try { await new ProjectMemoryStore().save(${JSON.stringify(cwd)}, process.argv[1], ${JSON.stringify(cleared.revision)}); process.exitCode=0; } catch { process.exitCode=2; }`;
	const child = (content) => new Promise((resolve, reject) => {
		const p = spawn(process.execPath, ["--input-type=module", "-e", code, content], { env: process.env, stdio: "pipe" });
		p.on("error", reject); p.on("exit", resolve);
	});
	assert.deepEqual((await Promise.all([child("并发 A"), child("并发 B")])).sort(), [0, 2]);
	assert.match((await store.get(cwd)).content, /并发 [AB]/);
	const dir = join(base, "data", "project-memory");
	assert.ok(readdirSync(dir).every((f) => f.endsWith(".json")), "成功与失败保存均清理锁和临时文件");
	const memoryFile = readdirSync(dir).find((f) => readFileSync(join(dir, f), "utf8").includes("并发"));
	writeFileSync(join(dir, memoryFile), "{broken");
	await assert.rejects(store.get(cwd));
	await assert.rejects(store.save(cwd, "不能覆盖损坏文件", ""));
	assert.equal(readFileSync(join(dir, memoryFile), "utf8"), "{broken");
	assert.equal(existsSync(join(cwd, ".pi")), false, "不修改项目仓库");
	console.log("✓ 跨进程互斥、原子写入、锁清理，损坏数据不静默覆盖");
	console.log("PROJECT MEMORY REGRESSION OK（未调用模型，未读取真实配置）");
} finally {
	for (const host of hosts) await host.dispose().catch(() => undefined);
	for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
	Object.assign(process.env, env);
	rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
