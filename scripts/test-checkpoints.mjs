/** AI 修改检查点：捕获、列表、恢复、恢复前安全备份与路径边界。 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const temp = mkdtempSync(join(tmpdir(), "flowork-checkpoints-test-"));
const bundle = join(root, "out", "test-checkpoints-core.mjs");
process.env.FLOWORK_DATA_DIR = join(temp, "data");
await build({ entryPoints: [join(root, "src/core/checkpoints.ts")], bundle: true, platform: "node", format: "esm", outfile: bundle });
const { captureCheckpointFile, listCheckpoints, restoreCheckpoint } = await import(`file:///${bundle.replaceAll("\\", "/")}?t=${Date.now()}`);
const project = join(temp, "project");
mkdirSync(join(project, "src"), { recursive: true });
writeFileSync(join(project, "src", "a.ts"), "original\n");
const sid = "session-1";
const cp = "checkpoint-1";
try {
	assert.equal(await captureCheckpointFile(sid, cp, "修改 a.ts", project, "src/a.ts"), true);
	assert.equal(await captureCheckpointFile(sid, cp, "修改 a.ts", project, "src/a.ts"), false);
	writeFileSync(join(project, "src", "a.ts"), "changed\n");
	assert.equal(await captureCheckpointFile(sid, cp, "修改 a.ts", project, "src/new.ts"), true);
	writeFileSync(join(project, "src", "new.ts"), "created\n");
	assert.equal(await captureCheckpointFile(sid, cp, "越界", project, "../outside.txt"), false);
	assert.equal(await captureCheckpointFile(sid, cp, "绝对路径", project, join(project, "src", "a.ts")), false);
	let checkpoints = await listCheckpoints(sid);
	assert.equal(checkpoints.length, 1);
	assert.equal(checkpoints[0].title, "修改 a.ts");
	assert.deepEqual(checkpoints[0].files.map(f => [f.path, f.existed]), [["src/a.ts", true], ["src/new.ts", false]]);
	const restored = await restoreCheckpoint(sid, cp, project);
	assert.equal(restored.restored, 1);
	assert.equal(restored.removed, 1);
	assert.ok(restored.safetyCheckpointId);
	assert.equal(readFileSync(join(project, "src", "a.ts"), "utf8"), "original\n");
	assert.equal(existsSync(join(project, "src", "new.ts")), false);
	checkpoints = await listCheckpoints(sid);
	assert.equal(checkpoints.length, 2);
	assert.equal(checkpoints[0].id, restored.safetyCheckpointId);
	assert.equal(checkpoints[0].title, "恢复前自动备份");
	const replay = await restoreCheckpoint(sid, restored.safetyCheckpointId, project);
	assert.equal(replay.restored, 2);
	assert.equal(readFileSync(join(project, "src", "a.ts"), "utf8"), "changed\n");
	assert.equal(readFileSync(join(project, "src", "new.ts"), "utf8"), "created\n");
	await assert.rejects(listCheckpoints("../bad"), /无效的会话标识/);
	await assert.rejects(restoreCheckpoint(sid, "missing", project), /不存在或已损坏/);
	console.log("✓ AI 检查点：write/edit 前捕获、同轮去重、越界拒绝、列表、恢复、删除新建与恢复前安全备份");
} finally {
	rmSync(temp, { recursive: true, force: true });
	rmSync(bundle, { force: true });
}
