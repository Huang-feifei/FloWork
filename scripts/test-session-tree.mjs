/** 深线性会话树不能递归：验证 toTree / visibleChildren / flattenTree / activePath 在几千层下不栈溢出。 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
mkdirSync(join(root, "out"), { recursive: true });
const bundle = join(root, "out", "test-session-tree-core.mjs");
const DEPTH = 8000;
try {
	await build({
		stdin: {
			contents: 'export { toTree } from "./src/worker/adapter.ts"; export { buildTree, flattenTree, activePath, visibleChildren } from "./src/renderer/src/lib/session-tree.ts";',
			resolveDir: root,
			loader: "ts",
		},
		bundle: true, platform: "node", format: "esm", packages: "external", outfile: bundle,
		tsconfig: join(root, "tsconfig.node.json"), logLevel: "silent",
	});
	const { toTree } = await import(pathToFileURL(bundle).href);
	const { buildTree, flattenTree, activePath, visibleChildren } = await import(pathToFileURL(bundle).href);

	// 1) Pi 的嵌套树 → toTree 扁平数组（8000 层）
	let nested;
	for (let i = DEPTH - 1; i >= 0; i -= 1) {
		const entry = { type: "compaction", id: `n${i}`, parentId: i === 0 ? null : `n${i - 1}`, timestamp: "2026-12-29T00:00:00.000Z", summary: `s${i}` };
		nested = [{ entry, label: undefined, children: i === DEPTH - 1 ? [] : [nested[0]] }];
	}
	const flat = toTree(nested);
	assert.equal(flat.length, DEPTH);
	assert.equal(flat[0].id, "n0");
	assert.equal(flat[flat.length - 1].id, `n${DEPTH - 1}`);
	assert.ok(flat.every((node) => node.children.length === 0));
	const restored = buildTree(flat);
	assert.equal(restored.length, 1);

	// 2) 嵌套树展平与当前分支：8000 层线性链
	const rows = flattenTree(restored);
	assert.equal(rows.length, DEPTH);
	assert.equal(rows[0].node.id, "n0");
	assert.equal(rows[rows.length - 1].node.id, `n${DEPTH - 1}`);
	const path = activePath(restored, `n${DEPTH - 1}`);
	assert.equal(path.size, DEPTH);

	// 3) 长链隐藏节点穿透：visibleChildren 不能递归
	let hidden;
	for (let i = DEPTH - 1; i >= 0; i -= 1) {
		hidden = { id: `h${i}`, parentId: i === 0 ? null : `h${i - 1}`, entryType: i === 0 ? "message" : "message", role: i === 0 ? "user" : "toolResult", preview: i === 0 ? "visible" : "", label: undefined, timestamp: "", children: i === DEPTH - 1 ? [] : [hidden] };
	}
	const visible = visibleChildren({ id: "root", parentId: null, entryType: "message", role: "user", preview: "", label: undefined, timestamp: "", children: [hidden] });
	assert.equal(visible.length, 1);
	assert.equal(visible[0].id, "h0");

	// 4) 分叉顺序与深度保持
	const leaf = (id, parentId, role = "user", children = []) => ({ id, parentId, entryType: "message", role, preview: id, label: undefined, timestamp: "", children });
	const branch = leaf("a", null, "user", [leaf("b", "a", "user", [leaf("c", "b", "user"), leaf("d", "b", "assistant")]), leaf("e", "a", "user")]);
	const branchRows = flattenTree([branch]);
	assert.deepEqual(branchRows.map((row) => [row.node.id, row.depth, row.branchStart]), [
		["a", 0, false],
		["b", 1, true],
		["c", 2, true],
		["d", 2, true],
		["e", 1, true],
	]);
	console.log("✓ 深会话树：toTree / visibleChildren / flattenTree / activePath 在 8000 层线性链下不栈溢出");
} finally {
	rmSync(bundle, { force: true });
}
