/** 输入框文件引用：项目内路径、外部复制、大小/数量限制、路径校验，不把文件内容放进结果。 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const temp = mkdtempSync(join(tmpdir(), "flowork-attachments-test-"));
const dataDir = join(temp, "data");
process.env.FLOWORK_DATA_DIR = dataDir;
const bundle = join(root, "out", "test-attachments-core.mjs");
await build({ entryPoints: [join(root, "src/core/attachments.ts")], bundle: true, platform: "node", format: "esm", packages: "external", outfile: bundle });
const { attachLocalFiles, MAX_EXTERNAL_ATTACH_BYTES } = await import(`file:///${bundle.replaceAll("\\", "/")}?t=${Date.now()}`);

const project = join(temp, "project");
const outside = join(temp, "outside");
mkdirSync(join(project, "src"), { recursive: true });
mkdirSync(outside, { recursive: true });
writeFileSync(join(project, "src", "notes.txt"), "PROJECT CONTENT SHOULD NOT APPEAR\n");
writeFileSync(join(outside, "报告 v1.txt"), "EXTERNAL SECRET CONTENT SHOULD NOT APPEAR\n");
writeFileSync(join(outside, "big.bin"), "");
truncateSync(join(outside, "big.bin"), MAX_EXTERNAL_ATTACH_BYTES + 1);

try {
	const result = await attachLocalFiles(project, "session-1", [
		join(project, "src", "notes.txt"),
		join(project, "src", "notes.txt"),
		join(outside, "报告 v1.txt"),
		join(outside, "missing.txt"),
		outside,
		join(outside, "big.bin"),
	]);
	assert.equal(result.files.length, 2, "只接受项目内文件与外部普通文件");
	assert.equal(result.errors.length, 3, "缺失、文件夹与超限文件应记录错误");
	assert.equal(result.files[0].path, "src/notes.txt");
	assert.equal(result.files[0].copied, false);
	const copied = result.files[1];
	assert.equal(copied.copied, true);
	assert.ok(copied.path.endsWith("-报告 v1.txt"));
	assert.ok(copied.path.startsWith(dataDir.replaceAll("\\", "/")) || copied.path.includes("/attachments/session-1/"), "外部文件应复制到会话附件目录");
	assert.equal(existsSync(copied.path), true);
	assert.equal(readFileSync(copied.path, "utf8"), "EXTERNAL SECRET CONTENT SHOULD NOT APPEAR\n");
	assert.ok(!JSON.stringify(result).includes("SECRET CONTENT"), "结果不能包含文件内容");
	assert.ok(!JSON.stringify(result).includes("PROJECT CONTENT"), "结果不能包含文件内容");
	assert.match(result.errors.find((e) => e.path.endsWith("missing.txt"))?.message ?? "", /ENOENT|no such file/i);
	assert.match(result.errors.find((e) => e.path === outside)?.message ?? "", /仅支持文件/);
	assert.match(result.errors.find((e) => e.path.endsWith("big.bin"))?.message ?? "", /25 MB/);

	const again = await attachLocalFiles(project, "session-1", [join(outside, "报告 v1.txt")]);
	assert.equal(again.files[0].path, copied.path, "相同内容重复引用应复用附件");
	await assert.rejects(attachLocalFiles(project, "../bad", []), /无效的会话标识/);
	await assert.rejects(attachLocalFiles(join(temp, "no-project"), "session-1", []), /项目目录不存在/);
	await assert.rejects(attachLocalFiles(project, "session-1", "not-array"), /无效的文件列表/);

	const manyDir = join(project, "many");
	mkdirSync(manyDir, { recursive: true });
	const manyPaths = Array.from({ length: 22 }, (_, i) => { const file = join(manyDir, `f${i}.txt`); writeFileSync(file, String(i)); return file; });
	const limited = await attachLocalFiles(project, "session-1", manyPaths);
	assert.equal(limited.files.length, 20);
	assert.equal(limited.errors.length, 2);
	assert.match(limited.errors[0].message, /最多添加 20 个文件/);
	console.log("✓ 会话文件引用：项目内相对路径、项目外复制到附件目录、内容不回传、大小/数量/路径校验");
} finally {
	rmSync(temp, { recursive: true, force: true });
	rmSync(bundle, { force: true });
}
