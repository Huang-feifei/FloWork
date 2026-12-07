import assert from "node:assert/strict";
import { build } from "esbuild";

const { outputFiles: [bundle] } = await build({
	stdin: { contents: 'export * from "./src/renderer/src/lib/artifacts.ts"; export * from "./src/renderer/src/lib/csv-preview.ts";', resolveDir: process.cwd() },
	bundle: true, write: false, format: "esm", platform: "node", tsconfig: "tsconfig.renderer.json",
});
const { parseCsvPreview, collectTurnArtifacts, artifactKind } = await import(`data:text/javascript;base64,${Buffer.from(bundle.text).toString("base64")}`);
const sample = parseCsvPreview('\uFEFF"a,b",世\r\n"说""你好""","跨\r\n行"\r\n=1+2,\r\n');
assert.deepEqual(sample, { rows: [["a,b", "世"], ['说"你好"', "跨\r\n行"], ["=1+2", ""]], columnCount: 2, limited: false });
assert.deepEqual(parseCsvPreview("\uFEFF").rows, []);
assert.deepEqual(parseCsvPreview('"",').rows, [["", ""]]);
assert.deepEqual(parseCsvPreview("a\rb,c").rows, [["a"], ["b", "c"]]);
assert.equal(parseCsvPreview('"unfinished'), null);
assert.equal(parseCsvPreview('"complete"bad'), null);
assert.equal(parseCsvPreview('a"b'), null);
assert.equal(parseCsvPreview("x\n".repeat(200)).limited, false);
assert.equal(parseCsvPreview("x\n".repeat(201)).rows.length, 200);
assert.equal(parseCsvPreview("x\n".repeat(201)).limited, true);
assert.deepEqual([parseCsvPreview(",".repeat(45)).columnCount, parseCsvPreview("x".repeat(3000)).rows[0][0].length], [40, 2048]);
assert.equal(artifactKind("ART.PNG"), "图片");
assert.equal(artifactKind("ART.svg"), null);
assert.equal(artifactKind("report.CSV"), "CSV");

const user = { role: "user", content: [] };
const write = (id, path, details = { created: true }, isError = false) => [
	{ role: "assistant", content: [{ type: "toolCall", id, name: "write", arguments: { path } }] },
	{ role: "toolResult", toolCallId: id, details, isError },
];
const messages = [user, ...write("old", "old.csv"), user, ...write("report", "d:/project/report.CSV"),
	...write("modified", "existing.md", { created: false }), ...write("outside", "../outside.csv"),
	...write("error", "failed.png", { created: true }, true), ...write("image", "render.png"), ...write("again", "render.png", { created: false })];
assert.deepEqual(collectTurnArtifacts(messages, "D:/project").map(f => f.path), ["render.png", "report.CSV"]);
assert.deepEqual(collectTurnArtifacts(messages, null), []);
assert.deepEqual(collectTurnArtifacts([...messages, user], "D:/project"), []);
console.log("✓ 本轮产物仅含确认新建的工作区文件；CSV 支持引号、BOM、多行、纯文本公式与预览上限");
