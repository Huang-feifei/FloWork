/** 真实 worker 的 write 审批前检查点 + 后端恢复。 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, startIsolatedBackend } from "./lib/isolated-backend.mjs";
import { startMockOpenAI } from "./lib/mock-openai.mjs";

const mock = await startMockOpenAI([
	{ toolCalls: [{ name: "write", arguments: { path: "src/created.txt", content: "created by AI\n" } }] }, { text: "完成" },
]);
let backend, client;
try {
	backend = await startIsolatedBackend({ label: "checkpoints-worker" });
	const cwd = join(backend.root, "project");
	mkdirSync(join(cwd, "src"), { recursive: true });
	const agent = process.env.FLOWORK_PI_AGENT_DIR;
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { mock: {
		baseUrl: mock.url, api: "openai-completions", apiKey: "offline-mock-only",
		models: [{ id: "mock-1", contextWindow: 32000, maxTokens: 2000 }],
	} } }));
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "mock", defaultModel: "mock-1", packages: [], skills: [], prompts: [], extensions: [] }));
	client = await connect(await backend.waitReady());
	const added = await client.call("projects.add", { paths: [cwd] });
	const projectId = added.added[0].id;
	const opened = await client.call("session.open", { cwd, approvalMode: "ask_all" });
	const { handleId } = opened;
	const sessionId = opened.state.sessionId;
	const start = client.pushes.length;
	await client.send(handleId, { type: "prompt", message: "创建测试文件" });
	const approval = (await client.waitPush(p => p.type === "session_event" && p.handleId === handleId && p.event.type === "approval_request", start, "approval")).event;
	await client.send(handleId, { type: "respond_approval", toolCallId: approval.toolCallId, decision: "allow" });
	await client.waitPush(p => p.type === "session_event" && p.handleId === handleId && p.event.type === "agent_settled", start, "settled", 20_000);
	assert.equal(readFileSync(join(cwd, "src/created.txt"), "utf8"), "created by AI\n");
	let list = await client.call("checkpoints.list", { sessionId });
	assert.equal(list.length, 1);
	assert.deepEqual(list[0].files.map(file => [file.path, file.existed]), [["src/created.txt", false]]);
	const restored = await client.call("checkpoints.restore", { projectId, sessionId, checkpointId: list[0].id });
	assert.equal(restored.removed, 1);
	assert.ok(restored.safetyCheckpointId);
	assert.equal(existsSync(join(cwd, "src/created.txt")), false);
	list = await client.call("checkpoints.list", { sessionId });
	assert.equal(list.length, 2);
	const safety = list.find(item => item.id === restored.safetyCheckpointId);
	assert.deepEqual(safety?.files.map(file => [file.path, file.existed]), [["src/created.txt", true]]);
	const back = await client.call("checkpoints.restore", { projectId, sessionId, checkpointId: restored.safetyCheckpointId });
	assert.equal(back.restored, 1);
	assert.equal(readFileSync(join(cwd, "src/created.txt"), "utf8"), "created by AI\n");
	await client.call("session.close", { handleId });
	console.log("✓ 真实 worker：write 前捕获、按会话列出、后端恢复并保留安全备份");
} finally {
	await client?.close().catch(() => undefined);
	await backend?.stop();
	await mock.close();
}
