/** 智能体团队：后端团队 CRUD + 真实 worker 并行团队执行 + 项目信任/审批边界。 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, startIsolatedBackend } from "./lib/isolated-backend.mjs";
import { startMockOpenAI } from "./lib/mock-openai.mjs";

const mock = await startMockOpenAI([
	{ toolCalls: [{ name: "subagent", arguments: { team: "质检团队", task: "检查项目关键模块" } }] },
	{ text: "前端审查完成" },
	{ text: "后端审查完成" },
	{ text: "团队任务汇总完成" },
]);
let backend, client;
try {
	backend = await startIsolatedBackend({ label: "teams" });
	const cwd = join(backend.root, "project");
	mkdirSync(cwd);
	const agentDir = process.env.FLOWORK_PI_AGENT_DIR;
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { mock: {
		baseUrl: mock.url, api: "openai-completions", apiKey: "offline-mock-only",
		models: [{ id: "mock-1", contextWindow: 32000, maxTokens: 2000 }],
	} } }));
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "mock", defaultModel: "mock-1", packages: [], skills: [], prompts: [], extensions: [] }));
	client = await connect(await backend.waitReady());
	let teams = await client.call("teams.list");
	assert.deepEqual(teams, []);
	await assert.rejects(client.call("teams.save", { input: { name: "", description: "x", members: [{ agent: "frontend" }] } }), /团队名称/);
	await assert.rejects(client.call("teams.save", { input: { name: "空团队", description: "x", members: [] } }), /至少/);
	teams = await client.call("teams.save", { input: { name: "质检团队", description: "前端与后端联合审查", members: [
		{ agent: "frontend", role: "前端", instruction: "检查页面结构与交互" },
		{ agent: "backend", role: "后端", instruction: "检查接口与数据流" },
	] } });
	assert.equal(teams.length, 1);
	assert.equal(teams[0].members.length, 2);
	await assert.rejects(client.call("teams.save", { input: { name: "质检团队", description: "重复", members: [{ agent: "frontend" }] } }), /已存在/);
	await client.call("agents.create", { source: "user", input: { name: "frontend", description: "前端审查", systemPrompt: "你是前端审查代理。" } });
	await client.call("agents.create", { source: "user", input: { name: "backend", description: "后端审查", systemPrompt: "你是后端审查代理。" } });

	const opened = await client.call("session.open", { cwd, approvalMode: "ask_writes" });
	const { handleId } = opened;
	const start = client.pushes.length;
	await client.send(handleId, { type: "prompt", message: "请调用质检团队检查当前项目" });
	const approval = (await client.waitPush(p => p.type === "session_event" && p.handleId === handleId && p.event.type === "approval_request" && p.event.toolName === "subagent", start, "subagent approval", 15_000)).event;
	assert.match(JSON.stringify(approval.args), /质检团队/);
	await client.send(handleId, { type: "respond_approval", toolCallId: approval.toolCallId, decision: "allow" });
	const end = (await client.waitPush(p => p.type === "session_event" && p.handleId === handleId && p.event.type === "tool_execution_end" && p.event.toolName === "subagent", start, "subagent end", 25_000)).event;
	const output = end.result.content.map(c => c.text).join("\n");
	assert.equal(end.isError, false, output);
	assert.match(output, /前端审查完成/);
	assert.match(output, /后端审查完成/);
	await client.waitPush(p => p.type === "session_event" && p.handleId === handleId && p.event.type === "agent_settled", start, "settled", 20_000);
	const allRequests = JSON.stringify(mock.requests);
	assert.match(allRequests, /检查项目关键模块/);
	assert.match(allRequests, /检查页面结构与交互/);
	assert.match(allRequests, /检查接口与数据流/);
	assert.match(allRequests, /你是前端审查代理/);
	assert.match(allRequests, /你是后端审查代理/);
	teams = await client.call("teams.remove", { id: teams[0].id });
	assert.deepEqual(teams, []);
	await client.call("session.close", { handleId });
	console.log("✓ 智能体团队：CRUD 校验、worker 读取团队、并行成员独立上下文、审批后运行与删除");
} finally {
	await client?.close().catch(() => undefined);
	await backend?.stop();
	await mock.close();
}
