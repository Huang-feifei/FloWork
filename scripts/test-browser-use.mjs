/** 离线 worker 验收。可选 FLOWORK_TEST_BROWSER_CLI 指向本机已核实的原生二进制，额外验证真实 Chrome。 */
import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { connect, startIsolatedBackend } from "./lib/isolated-backend.mjs";
import { startMockOpenAI } from "./lib/mock-openai.mjs";

const source = process.env.FLOWORK_TEST_BROWSER_CLI;
const env = 'printf "%s|%s|%s\\n" "$FLOWORK_AGENT_SESSION_ID" "$AGENT_BROWSER_SESSION" "$AGENT_BROWSER_NAMESPACE"';
const cli = '"$FLOWORK_BROWSER_CLI" --session "$FLOWORK_AGENT_SESSION_ID" --pin-tab';
const commands = [env, env, env, env];
if (source) commands.push(
	`${cli} open 'data:text/html,%3Ctitle%3EFloWork%3C%2Ftitle%3E%3Cbutton%20onclick%3D%22document.title%3D%27OK%27%22%3ETest%3C%2Fbutton%3E'`,
	`${cli} snapshot -i -c`, `${cli} click "@e1" && ${cli} get title`, `${cli} screenshot page.png`, `${cli} close`,
);
const mock = await startMockOpenAI(commands.flatMap(command => [
	{ toolCalls: [{ name: "bash", arguments: { command, timeout: 15 } }] }, { text: "完成" },
]));
let backend, client;
try {
	backend = await startIsolatedBackend({ label: "browser-use" });
	const cwd = join(backend.root, "project");
	mkdirSync(cwd);
	const agent = process.env.FLOWORK_PI_AGENT_DIR;
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { mock: {
		baseUrl: mock.url, api: "openai-completions", apiKey: "offline-mock-only",
		models: [{ id: "mock-1", contextWindow: 32000, maxTokens: 2000 }],
	} } }));
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "mock", defaultModel: "mock-1", packages: [], skills: [], prompts: [], extensions: [] }));
	client = await connect(await backend.waitReady());
	const check = action => client.call("browserUse.runtime", { action });
	const status = await check("check");
	assert.equal(status.phase, "missing");
	assert.equal(status.prefix, join(process.env.FLOWORK_DATA_DIR, "browser-use"));
	await assert.rejects(check("arbitrary-command"), /无效/);
	if (source) {
		const bin = join(status.prefix, process.platform === "win32" ? "" : "lib", "node_modules", "agent-browser", "bin");
		mkdirSync(bin, { recursive: true });
		copyFileSync(source, join(bin, basename(source)));
		chmodSync(join(bin, basename(source)), 0o755);
		assert.equal((await check("diagnose")).phase, "ready");
	}
	const open = async () => (await client.call("session.open", { cwd, approvalMode: "ask_all" })).handleId;
	const first = await open();
	assert.ok((await client.send(first, { type: "get_commands" })).some(c => c.name === "skill:browser-use" && c.source === "skill"));
	async function prompt(handleId, decision = "allow") {
		const start = client.pushes.length;
		const wait = async type => (await client.waitPush(p => p.type === "session_event" && p.handleId === handleId && p.event.type === type, start, type, 25000)).event;
		await client.send(handleId, { type: "prompt", message: "/skill:browser-use 测试浏览器" });
		if (decision !== "plan") {
			const req = await wait("approval_request");
			assert.equal(req.toolName, "bash");
			await client.send(handleId, { type: "respond_approval", toolCallId: req.toolCallId, decision });
		}
		const end = await wait("tool_execution_end");
		await wait("agent_settled");
		const text = end.result.content.map(c => c.text).join("\n");
		assert.equal(end.isError, decision !== "allow", text);
		return text;
	}
	await client.send(first, { type: "set_work_mode", mode: "plan" });
	assert.match(await prompt(first, "plan"), /计划模式禁止/);
	assert.match(JSON.stringify(mock.requests[0].messages), /FloWork 浏览器操作/);
	await client.send(first, { type: "set_work_mode", mode: "execute" });
	assert.doesNotMatch(await prompt(first, "deny"), /fw-[a-f0-9-]{36}/);
	const a = await prompt(first);
	const second = await open();
	const b = await prompt(second);
	for (const value of [a, b]) assert.match(value, /(fw-[a-f0-9-]{36})\|\1\|flowork/);
	assert.notEqual(a.trim(), b.trim());
	console.log("✓ 本地技能加载、受限运行时接口、计划模式、拒绝执行、双会话隔离");
	if (source) {
		assert.match(await prompt(first), /FloWork/);
		assert.match(await prompt(first), /button.*Test.*e1/);
		assert.match(await prompt(first), /OK/);
		await prompt(first);
		const { statSync } = await import("node:fs");
		assert.ok(statSync(join(cwd, "page.png")).size > 100);
		await prompt(first);
		console.log("✓ 真实 Chrome 启动、跨命令快照、点击、读取、截图、关闭");
	}
	for (const handleId of [first, second]) await client.call("session.close", { handleId });
} finally {
	await client?.close().catch(() => undefined);
	await backend?.stop();
	await mock.close();
}
