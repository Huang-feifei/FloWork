/** Real worker skill expansion and file approvals; the model is a synthetic local SSE fixture. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, startIsolatedBackend } from "./lib/isolated-backend.mjs";
import { startMockOpenAI } from "./lib/mock-openai.mjs";

const skill = "/skill:flowork-ui-design";
const tool = "flowork_design_create";
const name = "产品控制台";
const frame = `${name}.vetd/frames/home.tsx`;
const source = 'export default function Home(){ return <h1>设计技能验收</h1>; }\n';
const mock = await startMockOpenAI([
	{ toolCalls: [{ name: tool, arguments: { name: "计划中的稿件" } }] }, { text: "计划阶段不改文件" },
	{ toolCalls: [{ name: tool, arguments: { name: "已拒绝的稿件" } }] }, { text: "已取消" },
	{ toolCalls: [{ name: tool, arguments: { name } }] },
	{ toolCalls: [{ name: "write", arguments: { path: frame, content: source } }] }, { text: "完成" },
]);
let backend;
let client;
try {
	backend = await startIsolatedBackend({ label: "design-skill" });
	const cwd = join(backend.root, "project");
	const agent = process.env.FLOWORK_PI_AGENT_DIR;
	mkdirSync(cwd);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { mock: {
		baseUrl: mock.url, api: "openai-completions", apiKey: "offline-mock-only",
		models: [{ id: "mock-1", contextWindow: 32000, maxTokens: 2000 }],
	} } }));
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "mock", defaultModel: "mock-1", packages: [], skills: [], prompts: [], extensions: [] }));
	client = await connect(await backend.waitReady());
	const { handleId } = await client.call("session.open", { cwd, approvalMode: "ask_writes" });
	const send = (command) => client.send(handleId, command);
	const from = () => client.pushes.length;
	const event = async (type, start, toolName) => (await client.waitPush(
		(p) => p.type === "session_event" && p.handleId === handleId && p.event.type === type && (!toolName || p.event.toolName === toolName),
		start, `${type}:${toolName ?? ""}`, 15_000,
	)).event;
	const command = (await send({ type: "get_commands" })).find(c => `/${c.name}` === skill);
	assert.equal(command?.source, "skill");
	assert.match(command.description, /画布/);
	assert.ok((await send({ type: "get_commands" })).some(c => c.name === "skill:project-knowledge" && c.source === "skill"), "未加载知识库技能");
	console.log("✓ 空白本地配置下，真实会话的 / 菜单已加载内置设计 Skill");

	await send({ type: "set_work_mode", mode: "plan" });
	let start = from();
	await send({ type: "prompt", message: `${skill} 请先计划一个数据库页面` });
	const blocked = await event("tool_execution_end", start, tool);
	assert.equal(blocked.isError, true);
	assert.match(JSON.stringify(blocked.result), /计划模式禁止/);
	assert.equal(existsSync(join(cwd, "计划中的稿件.vetd")), false);
	await event("agent_settled", start);
	assert.ok((mock.requests[0]?.tools ?? []).some(spec => spec.function?.name === tool));
	assert.match(JSON.stringify(mock.requests[0]?.messages), /FloWork UI 设计/);
	assert.match(JSON.stringify(mock.requests[0]?.messages), /请先计划一个数据库页面/);
	console.log("✓ /skill 真正展开了 SKILL.md；计划模式阻止创建");

	await send({ type: "set_work_mode", mode: "execute" });
	start = from();
	await send({ type: "prompt", message: `${skill} 新建一份原型` });
	const denied = await event("approval_request", start, tool);
	assert.equal(existsSync(join(cwd, "已拒绝的稿件.vetd")), false);
	await send({ type: "respond_approval", toolCallId: denied.toolCallId, decision: "deny" });
	assert.equal((await event("tool_execution_end", start, tool)).isError, true);
	await event("agent_settled", start);
	assert.equal(existsSync(join(cwd, "已拒绝的稿件.vetd")), false);
	console.log("✓ 用户拒绝创建时，不在项目中留下文件");

	start = from();
	await send({ type: "prompt", message: `${skill} 做一个产品控制台` });
	const allowed = await event("approval_request", start, tool);
	await send({ type: "respond_approval", toolCallId: allowed.toolCallId, decision: "allow" });
	const created = await event("tool_execution_end", start, tool);
	assert.equal(created.isError, false);
	assert.deepEqual(created.result.details, { name: `${name}.vetd`, frameId: "home" });
	assert.equal(JSON.parse(readFileSync(join(cwd, `${name}.vetd/design.json`), "utf8")).frames[0].file, "frames/home.tsx");
	const write = await event("approval_request", start, "write");
	await send({ type: "respond_approval", toolCallId: write.toolCallId, decision: "allow" });
	await event("agent_settled", start);
	assert.equal(readFileSync(join(cwd, frame), "utf8"), source);
	console.log("✓ 真实 worker 在两次批准后创建文档并写入画框（没有访问真实模型）");
	await client.call("session.close", { handleId });
} finally {
	await client?.close().catch(() => undefined);
	await backend?.stop();
	await mock.close();
}
