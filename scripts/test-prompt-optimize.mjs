/** 提示词优化服务命令：真实 service worker + 模拟 OpenAI 端点。 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, startIsolatedBackend } from "./lib/isolated-backend.mjs";
import { startMockOpenAI } from "./lib/mock-openai.mjs";

const mock = await startMockOpenAI([
	{ text: "```text\n请检查首页在 1280px 下的布局，截图并修复溢出。\n```" },
	{ text: "fix: 修复首页布局溢出" },
	{ text: "生成的通用文本内容" },
]);
let backend, client;
try {
	backend = await startIsolatedBackend({ label: "prompt-optimize" });
	writeFileSync(join(process.env.FLOWORK_PI_AGENT_DIR, "models.json"), JSON.stringify({ providers: { mock: {
		baseUrl: mock.url, api: "openai-completions", apiKey: "offline-mock-only",
		models: [{ id: "mock-1", contextWindow: 32000, maxTokens: 2000 }],
	} } }));
	writeFileSync(join(process.env.FLOWORK_PI_AGENT_DIR, "settings.json"), JSON.stringify({ defaultProvider: "mock", defaultModel: "mock-1", packages: [], skills: [], prompts: [], extensions: [] }));
	client = await connect(await backend.waitReady());
	const result = await client.call("service.send", { type: "optimize_prompt", provider: "mock", modelId: "mock-1", prompt: " 帮我把页面改好看点 " });
	assert.equal(result.prompt, "请检查首页在 1280px 下的布局，截图并修复溢出。");
	const request = mock.requests[0];
	assert.match(JSON.stringify(request.messages), /提示词优化助手/);
	assert.match(JSON.stringify(request.messages), /帮我把页面改好看点/);
	await assert.rejects(client.call("service.send", { type: "optimize_prompt", provider: "mock", modelId: "missing", prompt: "x" }), /找不到模型/);
	await assert.rejects(client.call("service.send", { type: "optimize_prompt", provider: "mock", modelId: "mock-1", prompt: "   " }), /请先输入/);
	const commit = await client.call("service.send", { type: "generate_commit_message", provider: "mock", modelId: "mock-1", diff: "- old layout\n+ new layout" });
	assert.equal(commit.message, "fix: 修复首页布局溢出");
	assert.match(JSON.stringify(mock.requests[1].messages), /Git diff/);
	await assert.rejects(client.call("service.send", { type: "generate_commit_message", provider: "mock", modelId: "mock-1", diff: "   " }), /没有可用于生成/);
	const generated = await client.call("service.send", { type: "generate_text", provider: "mock", modelId: "mock-1", systemPrompt: "你是测试助手", prompt: "生成一段文本", maxTokens: 100 });
	assert.equal(generated.text, "生成的通用文本内容");
	assert.match(JSON.stringify(mock.requests[2].messages), /你是测试助手/);
	await assert.rejects(client.call("service.send", { type: "generate_text", provider: "mock", modelId: "mock-1", systemPrompt: "x", prompt: "   " }), /输入内容/);
	console.log("✓ 提示词优化、AI 提交信息与通用文本生成使用当前模型、独立服务调用、清理代码块，并校验模型与空输入");
} finally {
	await client?.close().catch(() => undefined);
	await backend?.stop();
	await mock.close();
}
