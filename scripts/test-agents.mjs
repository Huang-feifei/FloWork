/** 智能体中心：Markdown 定义解析、CRUD、重名与范围隔离。 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const temp = mkdtempSync(join(tmpdir(), "flowork-agents-test-"));
const bundle = join(root, "out", "test-agents-core.mjs");
process.env.FLOWORK_PI_AGENT_DIR = join(temp, "agent");
await build({ entryPoints: [join(root, "src/core/agents.ts")], bundle: true, platform: "node", format: "esm", outfile: bundle });
const { AgentCenterStore, parseAgentMarkdown, serializeAgentMarkdown } = await import(`file:///${bundle.replaceAll("\\", "/")}?t=${Date.now()}`);
const project = join(temp, "project");
mkdirSync(project);
const store = new AgentCenterStore(async (id) => id === "local" ? { path: project } : id === "remote" ? { path: project, hostId: "h" } : undefined);
try {
	const parsed = parseAgentMarkdown("---\nname: \"reviewer\"\ndescription: 只读审查\ntools:\n  - read\n  - grep\nmodel: mock/model\n---\n\n你是审查员。\n");
	assert.deepEqual(parsed, { name: "reviewer", description: "只读审查", tools: ["read", "grep"], model: "mock/model", systemPrompt: "你是审查员。\n" });
	assert.match(serializeAgentMarkdown(parsed), /name: reviewer/);
	const created = await store.create(undefined, "user", { name: "reviewer", description: "只读审查", tools: ["read", "grep"], systemPrompt: "只读分析，不改文件。" });
	assert.equal(created.id, "reviewer");
	assert.ok(existsSync(join(temp, "agent", "agents", "reviewer.md")));
	assert.match(readFileSync(join(temp, "agent", "agents", "reviewer.md"), "utf8"), /tools: read, grep/);
	await assert.rejects(store.create(undefined, "user", { name: "reviewer", description: "重复", systemPrompt: "x" }), /已存在/);
	await assert.rejects(store.create(undefined, "user", { name: "bad name", description: "x", systemPrompt: "x" }), /名称/);
	await assert.rejects(store.create(undefined, "user", { name: "ok", description: "", systemPrompt: "x" }), /描述/);
	const updated = await store.update(undefined, "user", "reviewer", { name: "reviewer", description: "更新描述", tools: ["read"], model: "mock/m2", systemPrompt: "更新提示词" });
	assert.equal(updated.model, "mock/m2");
	assert.deepEqual(updated.tools, ["read"]);
	const userList = await store.list();
	assert.equal(userList.length, 1);
	assert.equal(userList[0].source, "user");
	const projectAgent = await store.create("local", "project", { name: "前端工程师", description: "界面开发", systemPrompt: "专注前端。" });
	assert.equal(projectAgent.path, ".pi/agents/前端工程师.md");
	assert.equal((await store.list("local")).length, 2);
	const projectSameName = await store.create("local", "project", { name: "reviewer", description: "同名不同范围", systemPrompt: "x" });
	assert.equal(projectSameName.source, "project");
	await assert.rejects(store.create("local", "project", { name: "前端工程师", description: "重复", systemPrompt: "x" }), /已存在/);
	await store.remove("local", "project", projectSameName.id);
	await assert.rejects(store.create("remote", "project", { name: "x", description: "x", systemPrompt: "x" }), /仅支持本地项目/);
	await store.remove(undefined, "user", "reviewer");
	assert.equal((await store.list()).length, 0);
	await store.remove("local", "project", projectAgent.id);
	assert.equal((await store.list("local")).length, 0);
	await assert.rejects(store.update(undefined, "user", "../bad", { name: "x", description: "x", systemPrompt: "x" }), /智能体标识/);
	// 手工创建的项目级定义能被列出。
	mkdirSync(join(project, ".pi", "agents"), { recursive: true });
	writeFileSync(join(project, ".pi", "agents", "reviewer.md"), "---\nname: reviewer\ndescription: 手工定义\n---\n\n审查代码。\n");
	assert.equal((await store.list("local")).find(item => item.source === "project")?.description, "手工定义");
	console.log("✓ 智能体中心：frontmatter 解析、用户/项目创建更新删除、重名保护、手动定义读取与范围校验");
} finally {
	rmSync(temp, { recursive: true, force: true });
	rmSync(bundle, { force: true });
}
