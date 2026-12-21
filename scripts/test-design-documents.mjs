/**
 * 只读 .vetd 画布离线回归：真实样本 + 临时夹具，不读写真实用户配置、不联网、不执行模型。
 * 覆盖：项目登记解析、目录边界与链接、manifest 版本/类型/上限、坏画框与重复 id、
 * 圆角钳制、快照时间戳解析与前缀碰撞、缺快照、非 PNG / 超大 / 越界快照、缩略图。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { zipSync } from "fflate";

const root = resolve(import.meta.dirname, "..");
mkdirSync(join(root, "out"), { recursive: true });
const base = mkdtempSync(join(root, "out", "test-design-documents-"));
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);
const bundleFile = join(base, "design-documents.mjs");
let passed = 0;

async function test(name, fn) {
	await fn();
	passed++;
	console.log(`✓ ${name}`);
}

function writeDesign(projectRoot, name, manifest, snapshots = {}) {
	const dir = join(projectRoot, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "design.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest, null, 2));
	if (snapshots !== null) {
		const snapshotDir = join(dir, ".snapshots");
		mkdirSync(snapshotDir, { recursive: true });
		for (const [file, content] of Object.entries(snapshots)) {
			if (content === null) continue;
			writeFileSync(join(snapshotDir, file), content);
		}
	}
	return dir;
}

function manifest(frames, extra = {}) {
	return { version: 1, type: "vetta-design", canvas: { x: 10, y: -20, zoom: 0.5 }, frames, ...extra };
}

function frame(id, patch = {}) {
	return { id, title: id, file: `frames/${id}.tsx`, x: 0, y: 0, width: 400, height: 300, ...patch };
}

function latestSnapshotName(projectRoot, designName, id) {
	const snapshotDir = join(projectRoot, designName, ".snapshots");
	let files = [];
	try {
		files = readdirSync(snapshotDir);
	} catch {
		return null;
	}
	let best = null;
	for (const file of files) {
		if (!file.endsWith(".png")) continue;
		const dash = file.lastIndexOf("-");
		if (dash <= 0) continue;
		if (file.slice(0, dash) !== id) continue;
		const digits = file.slice(dash + 1, -4);
		if (!/^\d{1,15}$/.test(digits)) continue;
		if (!best || Number(digits) > Number(best.digits) || (Number(digits) === Number(best.digits) && file > best.name)) best = { name: file, digits };
	}
	return best?.name ?? null;
}

/** 链接在无权限环境下可能创建失败；只在实际创建成功时断言链接行为。 */
function tryLink(target, path, type) {
	try {
		symlinkSync(target, path, type);
		return true;
	} catch {
		console.log(`  （当前环境无法创建链接，跳过该项：${path}）`);
		return false;
	}
}

const dataDir = join(base, "data");
process.env.FLOWORK_DATA_DIR = dataDir;

try {
	await build({
		stdin: {
			contents: 'export * from "./src/core/design-documents.ts";\nexport { Backend } from "./src/core/backend.ts";',
			resolveDir: root,
			loader: "ts",
		},
		bundle: true,
		platform: "node",
		format: "esm",
		packages: "external",
		outfile: bundleFile,
		logLevel: "silent",
		tsconfig: join(root, "tsconfig.node.json"),
	});
	const {
		Backend,
		MAX_DESIGN_FRAMES,
		MAX_DESIGN_MANIFEST_BYTES,
		designProjectRoot,
		listDesignDocuments,
		readDesignDocument,
		readDesignThumbnail,
	} = await import(pathToFileURL(bundleFile).href);

	// ------------------------------------------------------------------
	// 真实验收：仓库根目录的 flowork-desktop.vetd（只读）
	// ------------------------------------------------------------------
	if (process.argv.includes("--sample") && existsSync(join(root, "flowork-desktop.vetd", "design.json"))) await test("本机可选的 flowork-desktop.vetd：画框、canvas 与最新快照", async () => {
		const names = await listDesignDocuments(root);
		assert.ok(names.includes("flowork-desktop.vetd"), `列表缺少真实设计：${names.join(", ")}`);
		const doc = await readDesignDocument(root, "flowork-desktop.vetd");
		const raw = JSON.parse(readFileSync(join(root, "flowork-desktop.vetd", "design.json"), "utf8"));
		assert.equal(doc.frames.length, raw.frames.length);
		assert.deepEqual(doc.viewport, raw.canvas);
		assert.equal(new Set(doc.frames.map((f) => f.id)).size, doc.frames.length, "真实样本的 id 不应重复");
		for (const item of doc.frames) {
			assert.ok(item.width > 0 && item.height > 0 && item.title);
			assert.ok(item.radius >= 0 && item.radius <= Math.min(item.width, item.height) / 2);
			assert.equal(item.snapshot, latestSnapshotName(root, "flowork-desktop.vetd", item.id), `画框 ${item.id} 的快照不是最新`);
			assert.ok(item.snapshot === null || item.snapshot.endsWith(".png"));
		}
		const example = doc.frames.find((f) => f.snapshot);
		if (!example) return;
		const thumb = await readDesignThumbnail(root, "flowork-desktop.vetd", example.snapshot);
		const [meta, base64] = thumb.dataUrl.split(",");
		assert.ok(meta === "data:image/png;base64" || meta === "data:image/jpeg;base64", meta);
		const bytes = Buffer.from(base64, "base64");
		if (meta === "data:image/png;base64") assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
		else assert.equal(bytes.subarray(0, 3).toString("hex"), "ffd8ff");
	});

	// ------------------------------------------------------------------
	// 临时夹具：多画框、圆角、重复 id、坏画框、快照解析
	// ------------------------------------------------------------------
	const project = join(base, "project");
	const snapshotOutside = join(base, "outside.png");
	mkdirSync(project, { recursive: true });
	writeFileSync(snapshotOutside, PNG);
	writeDesign(
		project,
		"multi.vetd",
		manifest([
			frame("alpha", { width: 400, height: 300 }),
			frame("alpha-100", { width: 200, height: 100, radius: 500 }),
			frame("beta", { width: 100, height: 100, radius: -5 }),
			frame("epsilon", { width: 320, height: 200 }),
			frame("gamma", { width: 640, height: 480, radius: 20 }),
			// 重复 id：应保留第一个（尺寸 400x300）
			frame("alpha", { width: 9999, height: 9999 }),
			// 坏数值：整帧跳过
			frame("bad-number", { width: "400" }),
			frame("bad-nan", { x: null }),
			// 可疑 file：只验证格式，格式不对整帧跳过
			frame("bad-file", { file: "../escape.tsx" }),
			frame("bad-file-2", { file: "frames/../escape.tsx" }),
			// 不依赖 file 是否存在
			frame("no-file", { file: undefined }),
		]),
		{
			"alpha-1.png": PNG,
			"alpha-10.png": PNG,
			// 最新时间戳的快照损坏 → 该画框没有可用快照
			"alpha-20.png": Buffer.from("not a png"),
			// 前缀相同：属于 alpha-100，不能被 alpha 选中
			"alpha-100-999.png": PNG,
			"epsilon-3.png": PNG,
			"epsilon-7.png": PNG,
			// 没有扩展名的干扰项
			"epsilon-99.txt": PNG,
		},
	);
	const dirBefore = readdirSync(join(project, "multi.vetd")).sort();
	await test("多画框解析、重复 id 去重、坏画框跳过、圆角钳制", async () => {
		const doc = await readDesignDocument(project, "multi.vetd");
		assert.deepEqual(doc.viewport, { x: 10, y: -20, zoom: 0.5 });
		assert.deepEqual(doc.frames.map((f) => f.id), ["alpha", "alpha-100", "beta", "epsilon", "gamma", "no-file"]);
		const byId = Object.fromEntries(doc.frames.map((f) => [f.id, f]));
		assert.equal(byId.alpha.width, 400, "重复 id 保留第一个");
		assert.equal(byId["alpha-100"].radius, 50, "圆角钳到短边一半");
		assert.equal(byId.beta.radius, 0, "负圆角归零");
		assert.equal(byId.gamma.radius, 20);
		assert.equal(byId["no-file"].title, "no-file", "缺 title 时回退到 id");
		assert.ok(doc.frames.every((f) => Number.isFinite(f.x) && Number.isFinite(f.y)));
	});
	await test("快照按最后一个连字符取最新，前缀碰撞不串帧，损坏快照回退为 null", async () => {
		const doc = await readDesignDocument(project, "multi.vetd");
		const byId = Object.fromEntries(doc.frames.map((f) => [f.id, f]));
		assert.equal(byId.alpha.snapshot, null, "最新 alpha-20 损坏 → 无可用快照");
		assert.equal(byId["alpha-100"].snapshot, "alpha-100-999.png");
		assert.equal(byId.epsilon.snapshot, "epsilon-7.png");
		assert.equal(byId.gamma.snapshot, null);
		assert.equal(byId.beta.snapshot, null);
	});
	await test("只读：读取不新增/修改设计目录内容", async () => {
		assert.deepEqual(readdirSync(join(project, "multi.vetd")).sort(), dirBefore);
	});
	await test("缩略图返回图片 data URL，rejects 非法名称/非图片/越界", async () => {
		const doc = await readDesignDocument(project, "multi.vetd");
		const snapshot = doc.frames.find((f) => f.id === "epsilon").snapshot;
		const thumb = await readDesignThumbnail(project, "multi.vetd", snapshot);
		assert.ok(thumb.dataUrl.startsWith("data:image/png;base64,"));
		await assert.rejects(readDesignThumbnail(project, "multi.vetd", "alpha-20.png"), /图片/);
		await assert.rejects(readDesignThumbnail(project, "multi.vetd", "../outside.png"), /无效/);
		await assert.rejects(readDesignThumbnail(project, "multi.vetd", "epsilon-7.txt"), /无效/);
		await assert.rejects(readDesignThumbnail(project, "multi.vetd", "epsilon.png"), /无效/);
		await assert.rejects(readDesignThumbnail(project, "multi.vetd", 7), /无效/);
		await assert.rejects(readDesignThumbnail(project, "multi.vetd", ""), /无效/);
	});
	await test("边界：越界/非 .vetd/非法名称与项目根校验", async () => {
		for (const name of ["../multi.vetd", "a/multi.vetd", "multi", ".vetd", "..\\multi.vetd", "multi.vetd\0", 7, null]) {
			await assert.rejects(readDesignDocument(project, name), /名称|目录名|不是 \.vetd|长度/);
		}
		await assert.rejects(readDesignDocument(join(base, "missing-project"), "multi.vetd"), /不存在|无法访问/);
		await assert.rejects(readDesignDocument("relative/project", "multi.vetd"), /绝对路径/);
		await assert.rejects(listDesignDocuments(join(base, "missing-project")), /不存在|无法访问/);
	});

	// ------------------------------------------------------------------
	// 边界：链接（符号链接 / Windows junction）
	// ------------------------------------------------------------------
	const linkedDesign = join(project, "linked.vetd");
	const designLinked = tryLink(join(project, "multi.vetd"), linkedDesign, process.platform === "win32" ? "junction" : "dir");
	if (designLinked) {
		await test("设计目录本身是链接：列表排除，读取拒绝", async () => {
			const names = await listDesignDocuments(project);
			assert.ok(!names.includes("linked.vetd"));
			await assert.rejects(readDesignDocument(project, "linked.vetd"), /符号链接|联接/);
		});
	}
	const symlinkSnapshot = join(project, "multi.vetd", ".snapshots", "epsilon-99.png");
	const fileLinked = tryLink(snapshotOutside, symlinkSnapshot);
	if (fileLinked) {
		await test("快照文件是链接：不参与选择，缩略图拒绝", async () => {
			const doc = await readDesignDocument(project, "multi.vetd");
			const byId = Object.fromEntries(doc.frames.map((f) => [f.id, f]));
			assert.equal(byId.epsilon.snapshot, "epsilon-7.png", "链接不得把时间戳更大的外部文件串进来");
			await assert.rejects(readDesignThumbnail(project, "multi.vetd", "epsilon-99.png"), /符号链接/);
		});
	}
	const outsideSnapshots = join(base, "outside-snapshots");
	mkdirSync(outsideSnapshots, { recursive: true });
	writeFileSync(join(outsideSnapshots, "alpha-999.png"), PNG);
	writeDesign(project, "linked-snapshot-dir.vetd", manifest([frame("alpha")]));
	rmdirSync(join(project, "linked-snapshot-dir.vetd", ".snapshots"));
	const snapshotDirLinked = tryLink(outsideSnapshots, join(project, "linked-snapshot-dir.vetd", ".snapshots"), process.platform === "win32" ? "junction" : "dir");
	if (snapshotDirLinked) {
		await test(".snapshots 目录是链接：不读取外部快照", async () => {
			const doc = await readDesignDocument(project, "linked-snapshot-dir.vetd");
			assert.equal(doc.frames[0].snapshot, null);
			await assert.rejects(readDesignThumbnail(project, "linked-snapshot-dir.vetd", "alpha-999.png"), /\.snapshots|快照目录/);
		});
	}

	// ------------------------------------------------------------------
	// 坏文档与边界
	// ------------------------------------------------------------------
	writeDesign(project, "bad-type.vetd", { version: 1, type: "other", frames: [] });
	writeDesign(project, "bad-version.vetd", { version: 2, type: "vetta-design", frames: [] });
	writeDesign(project, "bad-json.vetd", "{ not json");
	writeDesign(project, "no-frames.vetd", { version: 1, type: "vetta-design", canvas: { x: 0, y: 0, zoom: 1 } });
	writeDesign(
		project,
		"too-many.vetd",
		manifest(Array.from({ length: MAX_DESIGN_FRAMES + 1 }, (_, i) => frame(`f-${i}`))),
	);
	writeDesign(project, "no-canvas.vetd", { version: 1, type: "vetta-design", frames: [frame("solo")] });
	writeDesign(project, "bad-canvas.vetd", { version: 1, type: "vetta-design", canvas: { x: "0", y: 0, zoom: 1 }, frames: [] });
	writeDesign(project, "out-of-range.vetd", manifest([frame("far", { x: 1e12 }), frame("huge", { width: 5_000_000 }), frame("zero", { height: 0 })]));
	writeDesign(project, "empty.vetd", manifest([]));
	writeDesign(project, "oversize.vetd", JSON.stringify({ version: 1, type: "vetta-design", frames: [], pad: "x".repeat(MAX_DESIGN_MANIFEST_BYTES) }));
	mkdirSync(join(project, "no-manifest.vetd"), { recursive: true });
	writeFileSync(join(project, "plain-file.vetd"), "not a directory");
	mkdirSync(join(project, "notdesign"), { recursive: true });
	mkdirSync(join(project, "nested", "inner.vetd"), { recursive: true });
	await test("坏 manifest：类型/版本/JSON/frames/上限/缺失", async () => {
		await assert.rejects(readDesignDocument(project, "bad-type.vetd"), /vetta-design/);
		await assert.rejects(readDesignDocument(project, "bad-version.vetd"), /版本/);
		await assert.rejects(readDesignDocument(project, "bad-json.vetd"), /JSON/);
		await assert.rejects(readDesignDocument(project, "no-frames.vetd"), /frames/);
		await assert.rejects(readDesignDocument(project, "too-many.vetd"), new RegExp(String(MAX_DESIGN_FRAMES)));
		await assert.rejects(readDesignDocument(project, "oversize.vetd"), /大小上限/);
		await assert.rejects(readDesignDocument(project, "no-manifest.vetd"), /不存在/);
		await assert.rejects(readDesignDocument(project, "plain-file.vetd"), /不是设计目录/);
	});
	await test("无 canvas → viewport null；坏 canvas → null；越界画框跳过；空设计可读", async () => {
		const noCanvas = await readDesignDocument(project, "no-canvas.vetd");
		assert.equal(noCanvas.viewport, null);
		assert.deepEqual(noCanvas.frames.map((f) => f.id), ["solo"]);
		const badCanvas = await readDesignDocument(project, "bad-canvas.vetd");
		assert.equal(badCanvas.viewport, null);
		const outOfRange = await readDesignDocument(project, "out-of-range.vetd");
		assert.deepEqual(outOfRange.frames, []);
		const empty = await readDesignDocument(project, "empty.vetd");
		assert.deepEqual(empty.frames, []);
		assert.deepEqual(empty.viewport, { x: 10, y: -20, zoom: 0.5 });
	});
	await test("design.list 只列项目根一级的真实 .vetd 目录", async () => {
		const names = await listDesignDocuments(project);
		for (const expected of ["multi.vetd", "bad-type.vetd", "no-manifest.vetd", "linked-snapshot-dir.vetd"]) {
			assert.ok(names.includes(expected), `缺少 ${expected}`);
		}
		assert.ok(!names.includes("plain-file.vetd"), "文件不算设计目录");
		assert.ok(!names.includes("notdesign"));
		assert.ok(!names.includes("inner.vetd"), "不递归列出嵌套设计");
		assert.ok(!names.includes("linked.vetd"));
		assert.deepEqual([...names].sort(), names, "列表应稳定排序");
	});

	// ------------------------------------------------------------------
	// 后端：项目 ID 解析、未登记/SSH 在文件读取前拒绝、参数类型
	// ------------------------------------------------------------------
	const projectsFile = join(dataDir, "projects.json");
	mkdirSync(dataDir, { recursive: true });
	const localId = "local-project";
	const sshId = "ssh-project";
	writeFileSync(
		projectsFile,
		JSON.stringify({
			version: 1,
			groups: [],
			projects: [
				{ id: localId, path: project, order: 0, addedAt: Date.now() },
				{ id: sshId, hostId: "host-1", path: join(base, "never-touch"), order: 1, addedAt: Date.now() },
			],
		}),
	);
	const backend = new Backend({ shell: "test", version: "0.0.0", spawnWorker: async () => { throw new Error("测试不启动 worker"); } });
	try {
		await test("后端按已登记项目 ID 读取；未登记 / SSH / 坏参数在读取前拒绝", async () => {
			const names = await backend.handle("design.list", { projectId: localId });
			assert.ok(names.includes("multi.vetd"));
			const doc = await backend.handle("design.read", { projectId: localId, name: "multi.vetd" });
			assert.equal(doc.frames.length, 6);
			const epsilon = doc.frames.find((f) => f.id === "epsilon");
			const thumb = await backend.handle("design.thumbnail", { projectId: localId, name: "multi.vetd", snapshot: epsilon.snapshot });
			assert.ok(thumb.dataUrl.startsWith("data:image/png;base64,"));
			await assert.rejects(backend.handle("design.list", { projectId: "unregistered" }), /未登记/);
			await assert.rejects(backend.handle("design.read", { projectId: sshId, name: "multi.vetd" }), /远程项目/);
			await assert.rejects(backend.handle("design.thumbnail", { projectId: sshId, name: "multi.vetd", snapshot: "epsilon-7.png" }), /远程项目/);
			await assert.rejects(backend.handle("design.list", { projectId: 42 }), /项目 ID/);
			await assert.rejects(backend.handle("design.read", {}), /项目 ID/);
			await assert.rejects(backend.handle("design.read", { projectId: localId }), /设计目录名称/);
			await assert.rejects(backend.handle("design.thumbnail", { projectId: localId, name: "multi.vetd" }), /快照名称/);
		});
		await test("离线模板选择、新建设计、许可与同名保护", async () => {
			const templates = await backend.handle("design.templates", undefined);
			assert.equal(templates.length, 62);
			assert.equal(new Set(templates.map(t => t.id)).size, templates.length);
			for (const t of templates) {
				assert.ok(t.palette.length >= 3 && !('designMd' in t) && !('themeCss' in t));
				assert.ok(t.preview.colors.background && t.preview.radius.lg);
				assert.ok(t.coverDataUrl === null || t.coverDataUrl.startsWith('data:image/webp;base64,'), `${t.id} 缺少封面`);
				assert.ok(t.demoHtml === null || (t.demoHtml.includes('Content-Security-Policy') && !/<script\b/i.test(t.demoHtml)), `${t.id} 预览不安全`);
			}
			const create = (templateId, projectId = localId) => backend.handle("design.create", { projectId, name: "风格回归", templateId });
			await assert.rejects(create("../bad"), /未知的设计模板/);
			await assert.rejects(create(templates[0].id, sshId), /远程项目/);
			const target = join(project, "风格回归.vetd");
			assert.ok(!existsSync(target));
			const selected = templates.find(t => t.license === "CC-BY-4.0");
			const { name, frameId } = await create(selected.id);
			assert.ok(readFileSync(join(target, "TEMPLATE-LICENSE.txt"), "utf8").includes(selected.source));
			assert.ok(readFileSync(join(target, "theme.css"), "utf8").includes("--color-surface:"));
			assert.ok(readFileSync(join(target, "DESIGN.md"), "utf8").includes(`system: ${selected.id}`));
			assert.ok(readFileSync(join(target, "frames/home.tsx"), "utf8").includes(JSON.stringify(selected.name)));
			assert.equal((await readDesignDocument(project, name)).frames[0].id, frameId);
			await assert.rejects(create(templates[0].id), /已存在/);
			const initialState = await backend.handle("design.system", { projectId: localId, name });
			assert.deepEqual(initialState, { templateId: selected.id, backupAvailable: false, frameCount: 1 });
			const originalTheme = readFileSync(join(target, "theme.css"), "utf8");
			const originalDesign = readFileSync(join(target, "DESIGN.md"), "utf8");
			const applied = await backend.handle("design.applyTemplate", { projectId: localId, name, templateId: templates[0].id });
			assert.equal(applied.mode, "restyle");
			assert.match(applied.prompt, /风格起始页/);
			assert.equal(applied.templateId, templates[0].id);
			assert.equal(applied.backupAvailable, true);
			assert.ok(readFileSync(join(target, "theme.css"), "utf8") === originalTheme, "有画框的体系应用不应直接改写 theme.css");
			assert.ok(readFileSync(join(target, "DESIGN.md"), "utf8").includes(`system: ${templates[0].id}`));
			assert.ok(existsSync(join(target, ".snapshots/design-system-backup/theme.css")));
			assert.ok(existsSync(join(target, ".snapshots/design-system-backup/frames/home.tsx")));
			const restored = await backend.handle("design.restoreBackup", { projectId: localId, name });
			assert.equal(restored.templateId, selected.id);
			assert.ok(readFileSync(join(target, "theme.css"), "utf8") === originalTheme);
			assert.ok(readFileSync(join(target, "DESIGN.md"), "utf8") === originalDesign);
			const emptyName = "直接应用风格.vetd";
			writeDesign(project, emptyName, manifest([]));
			const direct = await backend.handle("design.applyTemplate", { projectId: localId, name: emptyName, templateId: templates[0].id });
			assert.equal(direct.mode, "direct");
			assert.deepEqual(JSON.parse(readFileSync(join(project, emptyName, "design.json"), "utf8")).frames, []);
			assert.ok(readFileSync(join(project, emptyName, "theme.css"), "utf8").includes("@theme"));
		});
		await test("设计历史版本：保存、列表、恢复与恢复前安全备份", async () => {
			const { name } = await backend.handle("design.create", { projectId: localId, name: "版本回归" });
			const dir = join(project, name);
			writeFileSync(join(dir, "theme.css"), "original theme\n");
			const originalTheme = readFileSync(join(dir, "theme.css"), "utf8");
			const originalFrame = readFileSync(join(dir, "frames/home.tsx"), "utf8");
			assert.deepEqual(await backend.handle("design.versions.list", { projectId: localId, name }), []);
			const saved = await backend.handle("design.versions.save", { projectId: localId, name, label: "初稿" });
			assert.equal(saved.saved.label, "初稿");
			assert.equal(saved.saved.fileCount >= 3, true);
			assert.equal(saved.versions.length, 1);
			assert.ok(existsSync(join(dir, ".snapshots/design-versions", saved.saved.id, "frames/home.tsx")));
			writeFileSync(join(dir, "theme.css"), "changed theme\n");
			writeFileSync(join(dir, "frames/home.tsx"), "changed frame\n");
			const restored = await backend.handle("design.versions.restore", { projectId: localId, name, id: saved.saved.id });
			assert.equal(readFileSync(join(dir, "theme.css"), "utf8"), originalTheme);
			assert.equal(readFileSync(join(dir, "frames/home.tsx"), "utf8"), originalFrame);
			assert.ok(restored.safetyVersionId);
			assert.equal(restored.versions.length, 2);
			assert.equal(restored.versions.find((item) => item.id === restored.safetyVersionId)?.label, "恢复前自动备份");
			await assert.rejects(backend.handle("design.versions.restore", { projectId: localId, name, id: "../bad" }), /无效的设计版本标识/);
			await assert.rejects(backend.handle("design.versions.save", { projectId: sshId, name }), /远程项目/);
		});
		await test("设计导出导入 .vetdz：归档、恢复、路径校验与同名保护", async () => {
			const { name } = await backend.handle("design.create", { projectId: localId, name: "导出回归" });
			writeFileSync(join(project, name, "theme.css"), "export theme\n");
			const archive = await backend.handle("design.export", { projectId: localId, name });
			assert.equal(archive.filename, "导出回归.vetd.vetdz");
			assert.ok(archive.bytes > 0 && archive.dataBase64.startsWith("UEs"));
			const imported = await backend.handle("design.import", { projectId: localId, name: "导入回归", dataBase64: archive.dataBase64 });
			assert.equal(imported.name, "导入回归.vetd");
			assert.match(readFileSync(join(project, imported.name, "theme.css"), "utf8"), /export theme/);
			assert.equal((await readDesignDocument(project, imported.name)).frames.length, 1);
			await assert.rejects(backend.handle("design.import", { projectId: localId, name: "导入回归", dataBase64: archive.dataBase64 }), /已存在/);
			await assert.rejects(backend.handle("design.import", { projectId: localId, name: "坏包", dataBase64: Buffer.from("not zip").toString("base64") }), /有效的 \.vetdz/);
			const malicious = Buffer.from(zipSync({ "../evil.txt": new TextEncoder().encode("bad") })).toString("base64");
			await assert.rejects(backend.handle("design.import", { projectId: localId, name: "越界包", dataBase64: malicious }), /非法路径|不允许/);
			assert.equal(existsSync(join(project, "evil.txt")), false);
			await assert.rejects(backend.handle("design.export", { projectId: sshId, name }), /远程项目/);
		});
		await test("设计批注：添加、标记解决、修改、删除与校验", async () => {
			const { name, frameId } = await backend.handle("design.create", { projectId: localId, name: "批注回归" });
			assert.deepEqual(await backend.handle("design.annotations.list", { projectId: localId, name }), []);
			let list = await backend.handle("design.annotations.add", { projectId: localId, name, input: { frameId, text: " 调整标题间距 ", x: 0.2, y: 0.4 } });
			assert.equal(list.length, 1);
			assert.equal(list[0].text, "调整标题间距");
			assert.equal(list[0].frameId, frameId);
			assert.equal(list[0].resolved, false);
			const id = list[0].id;
			list = await backend.handle("design.annotations.update", { projectId: localId, name, id, patch: { resolved: true, text: "已调整" } });
			assert.equal(list[0].resolved, true);
			assert.equal(list[0].text, "已调整");
			await assert.rejects(backend.handle("design.annotations.add", { projectId: localId, name, input: { text: "   " } }), /批注内容/);
			await assert.rejects(backend.handle("design.annotations.update", { projectId: localId, name, id: "missing", patch: { resolved: true } }), /不存在/);
			list = await backend.handle("design.annotations.remove", { projectId: localId, name, id });
			assert.deepEqual(list, []);
			const archive = await backend.handle("design.export", { projectId: localId, name });
			assert.ok(archive.bytes > 0);
		});
		await test("designProjectRoot 只接受登记过的本地项目", async () => {
			const state = {
				projects: [
					{ id: "ok", path: project, order: 0, addedAt: 0 },
					{ id: "remote", path: "/remote", hostId: "h", order: 0, addedAt: 0 },
				],
				groups: [],
			};
			const lookup = { findById: async (id) => state.projects.find((project) => project.id === id) };
			assert.equal(await designProjectRoot(lookup, "ok"), resolve(project));
			await assert.rejects(designProjectRoot(lookup, "remote"), /远程项目/);
			await assert.rejects(designProjectRoot(lookup, "nope"), /未登记/);
			await assert.rejects(designProjectRoot(lookup, ""), /项目 ID/);
		});
	} finally {
		await backend.shutdown();
	}
	console.log(`\n${passed} 组只读 .vetd 画布回归通过（离线，无模型/数据库/SSH）`);
} finally {
	rmSync(base, { recursive: true, force: true });
}
