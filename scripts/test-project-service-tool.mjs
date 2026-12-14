/** 离线真实 worker 回归：合成 provider，启动回调只返回测试 ID，不执行 Shell。 */
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { backendRuntime, root } from "./runtime.mjs";

const runtime = await backendRuntime();
if (runtime.command !== process.execPath || (runtime.env?.ELECTRON_RUN_AS_NODE === "1" && !process.versions.electron)) {
	const result = spawnSync(runtime.command, [import.meta.filename], { stdio: "inherit", env: { ...process.env, ...runtime.env } });
	process.exit(result.status ?? 1);
}

mkdirSync(join(root, "out"), { recursive: true });
const base = mkdtempSync(join(root, "out", "test-project-service-tool-"));
let manager;
try {
	const cwd = join(base, "project"), agentDir = join(base, "agent");
	for (const dir of [cwd, join(agentDir, "extensions"), join(base, "home")]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [], retry: { enabled: false } }));
	writeFileSync(join(agentDir, "extensions", "fixture.ts"), `
		import { randomUUID } from 'node:crypto';
		import { createAssistantMessageEventStream, getCurrentTools } from '@earendil-works/pi-ai';
		const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		export default (pi) => pi.registerProvider('service-fixture', {
			baseUrl: 'https://offline.invalid', apiKey: 'offline-fixture', api: 'openai-responses',
			models: [{ id: 'fixture', name: 'Offline fixture', reasoning: false, input: ['text'], cost, contextWindow: 16384, maxTokens: 1024 }],
			streamSimple(model, context) {
				const last = context.messages.findLast(message => message.role === 'user' || message.role === 'toolResult');
				const declared = getCurrentTools(context.messages).some(tool => tool.name === 'start_project_service');
				const call = declared && last?.role === 'user';
				const command = typeof last?.content === 'string' ? last.content : last?.content?.find(block => block.type === 'text')?.text;
				const stopReason = call ? 'toolUse' : 'stop';
				const message = {
					role: 'assistant', api: model.api, provider: model.provider, model: model.id, stopReason,
					timestamp: Date.now(), usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
					content: call ? [{ type: 'toolCall', id: randomUUID(), name: 'start_project_service', arguments: { command } }]
						: [{ type: 'text', text: declared ? 'finished' : 'tool not declared' }],
				};
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => { stream.push({ type: 'done', reason: stopReason, message }); stream.end(); });
				return stream;
			},
		});
	`);
	await build({ entryPoints: { manager: join(root, "src/core/worker-manager.ts"), worker: join(root, "src/worker/index.ts") },
		outdir: base, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", packages: "external",
		tsconfig: join(root, "tsconfig.node.json"), logLevel: "silent" });
	const { WorkerManager } = await import(pathToFileURL(join(base, "manager.mjs")).href);
	const workerMessages = [];
	manager = new WorkerManager(({ env }) => {
		const child = fork(join(base, "worker.mjs"), [], { cwd, stdio: ["ignore", "pipe", "pipe", "ipc"], env: {
			...env, PI_CODING_AGENT_DIR: agentDir, FLOWORK_DATA_DIR: join(base, "data"), PI_OFFLINE: "1",
			HOME: join(base, "home"), USERPROFILE: join(base, "home"),
		} });
		return {
			postMessage: (message) => child.send(message),
			onMessage: (listener) => child.on("message", (message) => { workerMessages.push(message); listener(message); }),
			onSpawn: (listener) => child.once("spawn", listener),
			onExit: (listener) => child.once("exit", (code) => listener(code ?? -1)),
			kill: () => child.kill(), stdout: child.stdout, stderr: child.stderr,
		};
	});
	const events = [], starts = [];
	const { handleId } = await manager.openSession({ cwd, approvalMode: "auto" }, {
		onEvent: (_id, event) => events.push(event), onExit() {},
		async onStartProjectService(...args) {
			starts.push(args);
			if (args[0] === "npm run broken") throw new Error("fixture start failure");
			return { id: "fixture-service" };
		},
	});
	const send = (command) => manager.sendToSession(handleId, command);
	await send({ type: "set_model", provider: "service-fixture", modelId: "fixture" });
	const event = async (from, type) => {
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			const found = events.slice(from).find((event) => event.type === type);
			if (found) return found;
			await sleep(10);
		}
		assert.fail(`缺少 ${type}：${JSON.stringify(events.slice(from))}`);
	};
	const prompt = async (message) => { const from = events.length; await send({ type: "prompt", message }); return from; };
	const response = (id, fields) => send({ type: "respond_ext_ui", id, ...fields });
	const approvedCommand = `npm run dev -- --label "${"full-".repeat(100)}END"`;
	let from = await prompt(approvedCommand);
	let req = (await event(from, "ext_ui_request")).request;
	assert.ok(req.message.endsWith(`\n\n${approvedCommand}`), "审批显示原样完整命令");
	assert.ok(req.message.includes(cwd));
	assert.equal(starts.length, 0, "自动审批也不能启动");
	assert.equal(workerMessages.filter((m) => m.kind === "start_project_service").length, 1, "请求由真实 worker 发出");
	assert.deepEqual(Object.keys(workerMessages.find((m) => m.kind === "start_project_service")).sort(), ["command", "id", "kind"]);
	await response(req.id, { confirmed: true });
	assert.deepEqual((await event(from, "tool_execution_end")).result.details, { id: "fixture-service" });
	await event(from, "agent_settled");
	assert.deepEqual(starts, [[approvedCommand]], "只向项目绑定回调传递命令，不传 worker 路径");

	for (const [message, reply, error] of [
		[approvedCommand, { confirmed: false }, /未批准/],
		["npm run broken", { confirmed: true }, /fixture start failure/],
	]) {
		from = await prompt(message);
		req = (await event(from, "ext_ui_request")).request;
		await response(req.id, reply);
		const result = await event(from, "tool_execution_end");
		assert.equal(result.isError, true);
		assert.match(JSON.stringify(result.result.content), error);
		await event(from, "agent_settled");
	}
	assert.equal(starts.length, 2, "新调用仍须审批，失败不重试");

	await send({ type: "set_work_mode", mode: "plan" });
	from = await prompt("npm run dev");
	await event(from, "agent_settled");
	assert.equal(events.slice(from).some((e) => e.type === "ext_ui_request"), false);
	assert.equal(workerMessages.filter((m) => m.kind === "start_project_service").length, 3, "计划模式不发送项目服务请求");
	assert.equal(starts.length, 2);
	console.log("PROJECT SERVICE TOOL REGRESSION OK（真实 worker IPC / 逐次审批 / 错误返回 / 计划限制）");
} finally {
	try { await manager?.shutdownAll(); }
	finally { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}
