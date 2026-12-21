/** 本地知识库：Markdown 文档 CRUD、名称/内容限制、符号链接与远程项目拒绝。 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const temp = mkdtempSync(join(tmpdir(), "flowork-knowledge-test-"));
const bundle = join(root, "out", "test-knowledge-core.mjs");
await build({ entryPoints: [join(root, "src/core/knowledge.ts")], bundle: true, platform: "node", format: "esm", outfile: bundle });
const { KnowledgeStore } = await import(`file:///${bundle.replaceAll("\\", "/")}?t=${Date.now()}`);
const project = join(temp, "project");
mkdirSync(project);
const store = new KnowledgeStore(async (id) => id === "local" ? { path: project } : id === "remote" ? { path: project, hostId: "h" } : id === "missing" ? { path: project, missing: true } : undefined);
try {
	assert.deepEqual(await store.list("local"), []);
	await assert.rejects(store.list("remote"), /仅支持本地项目/);
	await assert.rejects(store.list("missing"), /项目目录不存在/);
	await assert.rejects(store.list("unknown"), /未找到项目/);
	const created = await store.create("local", "接口规范", "# 接口规范\n\n统一使用 JSON。\n");
	assert.equal(created.name, "接口规范");
	assert.equal(created.path, ".flowork/knowledge/接口规范.md");
	assert.equal(readFileSync(join(project, ".flowork/knowledge/接口规范.md"), "utf8"), "# 接口规范\n\n统一使用 JSON。\n");
	await assert.rejects(store.create("local", "接口规范"), /已存在/);
	await assert.rejects(store.create("local", "../越界"), /非法字符|路径/);
	await assert.rejects(store.create("local", "CON"), /非法字符|路径/);
	const found = await store.search("local", "JSON 接口");
	assert.equal(found.total, 1);
	assert.equal(found.items[0].name, "接口规范");
	assert.ok(found.items[0].matches.some((match) => match.text.includes("JSON")));
	assert.ok((await store.search("local", "api")).total === 0);
	await assert.rejects(store.search("local", "   "), /搜索关键词/);
	const doc = await store.read("local", "接口规范.md");
	assert.equal(doc.content, created.content);
	const saved = await store.save("local", "接口规范", "更新后的内容");
	assert.equal(saved.content, "更新后的内容");
	assert.equal(saved.size, Buffer.byteLength("更新后的内容"));
	const list = await store.list("local");
	assert.equal(list.length, 1);
	assert.ok(list[0].excerpt.includes("更新后的内容"));
	assert.equal((await store.search("local", "更新后")).items[0]?.name, "接口规范");
	const second = await store.create("local", "前端约定");
	assert.equal((await store.list("local")).length, 2);
	await assert.rejects(store.save("local", "不存在", "x"), /不存在/);
	await assert.rejects(store.save("local", "接口规范", "x".repeat(300 * 1024)), /256 KB/);
	// 符号链接文档不得读取或覆盖。
	try {
		symlinkSync(join(project, "secret.md"), join(project, ".flowork/knowledge/link.md"));
		writeFileSync(join(project, "secret.md"), "secret");
		await assert.rejects(store.read("local", "link"), /不存在|普通文件/);
	} catch (error) {
		if (error instanceof assert.AssertionError) throw error;
		// Windows 没有创建链接权限时跳过该项。
	}
	await store.remove("local", second.name);
	assert.equal(existsSync(join(project, ".flowork/knowledge/前端约定.md")), false);
	await assert.rejects(store.remove("local", "前端约定"), /不存在/);
	console.log("✓ 本地知识库：CRUD、重名保护、非法名称、大小限制、路径边界与远程拒绝");
} finally {
	rmSync(temp, { recursive: true, force: true });
	rmSync(bundle, { force: true });
}
