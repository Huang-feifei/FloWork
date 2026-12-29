/** 历史会话回顾：列表、概况、压缩摘要分页、消息分页与过滤，只读且不返回 thinking/toolResult/base64。 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const temp = mkdtempSync(join(tmpdir(), "flowork-session-history-test-"));
const agentDir = join(temp, "agent");
const project = join(temp, "project");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.FLOWORK_PI_AGENT_DIR = agentDir;
process.env.FLOWORK_DATA_DIR = join(temp, "data");
mkdirSync(project, { recursive: true });
const safePath = `--${resolve(project).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
const sessionDir = join(agentDir, "sessions", safePath);
mkdirSync(sessionDir, { recursive: true });
const sessionId = "01a2test-0000-7000-8000-000000000001";
const sessionPath = join(sessionDir, `2026-12-29T01-00-00-000Z_${sessionId}.jsonl`);
const now = "2026-12-29T01:00:00.000Z";
const lines = [
	{ type: "session", version: 3, id: sessionId, timestamp: now, cwd: project },
	{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-29T01:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "第一问：检查图片生成问题" }] } },
	{ type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-29T01:00:02.000Z", message: { role: "assistant", content: [{ type: "thinking", thinking: "SECRET_THINKING" }, { type: "toolCall", id: "call1", name: "edit", arguments: { path: "src/image.ts" } }, { type: "text", text: "已定位并修复 Base URL。" }] } },
	{ type: "message", id: "t1", parentId: "a1", timestamp: "2026-12-29T01:00:03.000Z", message: { role: "toolResult", toolCallId: "call1", toolName: "edit", content: [{ type: "text", text: "SECRET_TOOL_RESULT" }], isError: false } },
	{ type: "compaction", id: "c1", parentId: "t1", timestamp: "2026-12-29T01:10:00.000Z", summary: "## 摘要\n已有压缩摘要内容 ABCDEFGHIJ" },
	{ type: "message", id: "u2", parentId: "c1", timestamp: "2026-12-29T01:11:00.000Z", message: { role: "user", content: [{ type: "text", text: "第二问：继续处理附件" }] } },
	{ type: "message", id: "a2", parentId: "u2", timestamp: "2026-12-29T01:12:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "已完成附件粘贴功能。" }] } },
	{ type: "session_info", id: "si1", parentId: "a2", timestamp: "2026-12-29T01:13:00.000Z", name: "生图与附件问题" },
];
writeFileSync(sessionPath, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");

const bundle = join(root, "out", "test-session-history-core.mjs");
try {
	await build({ entryPoints: [join(root, "src/worker/session-history.ts")], bundle: true, platform: "node", format: "esm", packages: "external", outfile: bundle });
	const { listPastSessions, readPastSession, createSessionHistoryExtension } = await import(pathToFileURL(bundle).href);

	const listed = await listPastSessions(project, { query: "附件", excludeSessionId: "current" });
	assert.equal(listed.sessions.length, 1);
	assert.equal(listed.sessions[0].id, sessionId);
	assert.equal(listed.sessions[0].name, "生图与附件问题");
	assert.equal(listed.sessions[0].messageCount >= 4, true);
	const excluded = await listPastSessions(project, { excludeSessionId: sessionId });
	assert.equal(excluded.sessions.length, 0);
	const all = await listPastSessions(project, { scope: "all" });
	assert.equal(all.sessions.some((item) => item.id === sessionId), true);

	const overview = await readPastSession(sessionId, project);
	assert.match(overview.text, /生图与附件问题/);
	assert.match(overview.text, /写\/改文件（1）：src\/image\.ts/);
	assert.match(overview.text, /已有压缩摘要内容/);
	assert.match(overview.text, /第二问：继续处理附件/);
	assert.doesNotMatch(overview.text, /SECRET_THINKING|SECRET_TOOL_RESULT/);

	const summaries = await readPastSession(sessionId, project, { part: "summaries", from: 0, limit: 48 });
	assert.match(summaries.text, /## 摘要/);
	assert.equal(summaries.details.hasMore, true);
	assert.ok(typeof summaries.details.nextFrom === "number" && summaries.details.nextFrom > 0);
	const summariesTail = await readPastSession(sessionId, project, { part: "summaries", from: summaries.details.nextFrom, limit: 500 });
	assert.equal(summariesTail.details.hasMore, false);

	const messages = await readPastSession(sessionId, project, { part: "messages" });
	assert.match(messages.text, /第一问：检查图片生成问题/);
	assert.match(messages.text, /第二问：继续处理附件/);
	assert.match(messages.text, /已定位并修复 Base URL/);
	assert.match(messages.text, /第 0–3 条，共 4 条/);
	assert.doesNotMatch(messages.text, /SECRET_THINKING|SECRET_TOOL_RESULT/);

	const page = await readPastSession(sessionId, project, { part: "messages", from: 1, limit: 1 });
	assert.match(page.text, /第 1–1 条，共 4 条/);
	assert.match(page.text, /已定位并修复 Base URL/);
	assert.equal(page.details.nextFrom, 2);
	assert.equal(page.details.hasMore, true);

	const usersOnly = await readPastSession(sessionId, project, { part: "messages", role: "user" });
	assert.match(usersOnly.text, /用户消息/);
	assert.match(usersOnly.text, /第一问：检查图片生成问题/);
	assert.match(usersOnly.text, /第二问：继续处理附件/);
	assert.doesNotMatch(usersOnly.text, /助手/);

	const prefix = await readPastSession(sessionId.slice(0, 16), project);
	assert.equal(prefix.details.id, sessionId);
	await assert.rejects(readPastSession("not-a-session", project), /找不到历史会话/);

	const tools = [];
	createSessionHistoryExtension()({ registerTool(tool) { tools.push(tool.name); } });
	assert.deepEqual(tools, ["list_past_sessions", "read_past_session"]);
	console.log("✓ 历史会话回顾：查找、概况、压缩摘要分页、消息分页/角色过滤、前缀解析、只读且不返回 thinking/toolResult");
} finally {
	rmSync(temp, { recursive: true, force: true });
	rmSync(bundle, { force: true });
}
