/**
 * `.vetd` 新建设计 + 受限离线编译器的独立回归。
 *
 * 覆盖：名称规范化 / 独占创建、真实 manifest 目标、starter 编译、isCurrent 失效、
 * 外部路径 / 裸依赖 / 设计内 node_modules 拒绝，以及可选的本地真实 approval 画框。
 * 不修改真实样本，不写入用户配置，不联网，不执行模型。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
mkdirSync(join(root, "out"), { recursive: true });
const base = mkdtempSync(join(root, "out", "test-design-compiler-"));
const bundleFile = join(base, "design-compiler.mjs");
let passed = 0;

async function test(name, fn) {
	await fn();
	passed++;
	console.log(`✓ ${name}`);
}

function writeDesign(projectRoot, name, frames, files = {}) {
	const dir = join(projectRoot, name);
	mkdirSync(join(dir, "frames"), { recursive: true });
	writeFileSync(join(dir, "design.json"), JSON.stringify({
		version: 1,
		type: "vetta-design",
		canvas: { x: 0, y: 0, zoom: 1 },
		frames,
	}, null, 2));
	for (const [file, content] of Object.entries(files)) {
		const abs = join(dir, file);
		mkdirSync(join(abs, ".."), { recursive: true });
		writeFileSync(abs, content);
	}
	return dir;
}

function tryLink(target, path) {
	try {
		symlinkSync(target, path, process.platform === "win32" ? "file" : undefined);
		return true;
	} catch {
		console.log(`  （当前环境无法创建链接，跳过该项：${path}）`);
		return false;
	}
}

const moduleExports = await (async () => {
	await build({
		stdin: {
			contents: 'export * from "./src/core/design-documents.ts";\nexport * from "./src/core/design-compiler.ts";\nexport * from "./src/core/design-templates.ts";',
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
	return import(pathToFileURL(bundleFile).href);
})();

const { createDesignDocument, readDesignDocument, readDesignFrameTarget, readDesignPreviewFrames, compileDesignFrame } = moduleExports;

try {
	const project = join(base, "project");
	mkdirSync(project, { recursive: true });
	const created = await createDesignDocument(project, { name: "  我的设计  " });

	await test("创建：补 .vetd、返回 home 画框、写入 design.json 与 frames/home.tsx", async () => {
		assert.equal(created.name, "我的设计.vetd");
		assert.equal(created.frameId, "home");
		assert.ok(existsSync(join(project, created.name, "design.json")));
		assert.ok(existsSync(join(project, created.name, "frames", "home.tsx")));
		const document = await readDesignDocument(project, created.name);
		assert.equal(document.frames.length, 1);
		assert.equal(document.frames[0].id, "home");
		assert.equal(document.frames[0].title, "开始页");
		assert.equal(document.frames[0].width, 1440);
		assert.equal(document.frames[0].height, 900);
	});

	const target = await readDesignFrameTarget(project, created.name, created.frameId);
	await test("目标：只从已校验 manifest 返回相对 TSX 路径", async () => {
		assert.equal(target.directory, join(project, created.name));
		assert.deepEqual(target.frame, {
			id: "home",
			file: "frames/home.tsx",
			title: "开始页",
			width: 1440,
			height: 900,
		});
		await assert.rejects(readDesignFrameTarget(project, created.name, "missing"), /画框不存在/);
		await assert.rejects(readDesignFrameTarget(project, created.name, "../home"), /画框 ID/);
	});

	writeDesign(project, "missing-file.vetd", [{ id: "missing", file: "frames/missing.tsx", x: 0, y: 0, width: 400, height: 300, title: "缺文件" }]);
	await test("目标：文件缺失仍返回 manifest 路径，编译时报可操作错误", async () => {
		const missing = await readDesignFrameTarget(project, "missing-file.vetd", "missing");
		assert.equal(missing.frame.file, "frames/missing.tsx");
		await assert.rejects(compileDesignFrame(project, "missing-file.vetd", "missing"), /找不到本地文件|missing\.tsx/);
	});

	await test("同名目录绝不覆盖", async () => {
		await assert.rejects(createDesignDocument(project, "我的设计.vetd"), /已存在/);
	});

	await test("名称规范化：拒绝遍历、设备名、非法字符、空名与过长名称", async () => {
		for (const name of ["../evil", "a/b", "a\\b", "CON", "con.vetd", "nul.design", ".vetd", "   ", "foo.", "a..b", 7, null, {}, "x".repeat(200)]) {
			await assert.rejects(createDesignDocument(project, name), /名称|输入|已存在/);
		}
	});

	const compiled = await compileDesignFrame(project, created.name, created.frameId);
	await test("编译：starter 返回独立 JS/CSS、manifest 尺寸与可用的 Tailwind 工具类", async () => {
		assert.ok(compiled.js.length > 10_000, `JS 过短：${compiled.js.length}`);
		assert.ok(compiled.js.includes("createRoot"));
		assert.ok(compiled.js.includes("MemoryRouter"));
		assert.ok(compiled.js.includes("FloWork 设计画布"));
		assert.ok(compiled.css.includes(".bg-slate-50"));
		assert.ok(compiled.css.includes(".rounded-3xl"));
		assert.ok(compiled.css.includes("text-\\[13px\\]"));
		assert.ok(compiled.css.includes("1.3fr"), "应生成响应式任意值网格类");
		assert.ok(!compiled.css.includes("@fontsource"));
		assert.ok(!compiled.css.includes("@import"));
		assert.equal(compiled.width, 1440);
		assert.equal(compiled.height, 900);
		assert.equal(compiled.title, "开始页");
		assert.equal(await compiled.isCurrent(), true);
	});

	await test("isCurrent：源码或新增 theme.css 后失效", async () => {
		writeFileSync(join(project, created.name, "frames", "home.tsx"), "\n// changed\n", { flag: "a" });
		assert.equal(await compiled.isCurrent(), false);
	});

	await test("编译：浅色和深色模板均生成离线主题色与可编辑首页", async () => {
		const templates = moduleExports.listDesignTemplates();
		for (const vibe of ["light", "dark"]) {
			const style = templates.find(t => t.vibe === vibe);
			const file = await createDesignDocument(project, `template-${vibe}`, moduleExports.resolveDesignTemplate(style.id));
			const preview = await compileDesignFrame(project, file.name, file.frameId);
			assert.ok(preview.css.includes(".bg-surface") && preview.css.includes(style.palette[0]));
			assert.ok(preview.js.includes(style.name));
		}
	});

	const themeDesign = await createDesignDocument(project, "theme-check");
	const themed = await compileDesignFrame(project, themeDesign.name, themeDesign.frameId);
	const themePath = join(project, themeDesign.name, "theme.css");
	writeFileSync(themePath, "@theme { --color-brand: #123456; }\n");
	await test("isCurrent：theme.css 出现/消失与 manifest 变化都会失效", async () => {
		assert.equal(await themed.isCurrent(), false);
		rmSync(themePath);
		assert.equal(await themed.isCurrent(), true);
		const manifestPath = join(project, themeDesign.name, "design.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		manifest.frames[0].title = "改名后";
		writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
		assert.equal(await themed.isCurrent(), false);
	});

	const multiFrames = [
		{ id: "home", file: "frames/home.tsx", x: 0, y: 0, width: 900, height: 600, title: "首页" },
		{ id: "settings", file: "frames/settings.tsx", x: 0, y: 0, width: 900, height: 600, title: "设置" },
		{ id: "missing", file: "frames/missing.tsx", x: 0, y: 0, width: 900, height: 600, title: "缺文件" },
		{ id: "badlink", file: "frames/badlink.tsx", x: 0, y: 0, width: 900, height: 600, title: "坏链接" },
	];
	writeDesign(project, "multi.vetd", multiFrames, {
		"frames/home.tsx": 'import { Link } from "react-router";\nexport default function Home() { return <div><h1>首页画框</h1><Link to="/settings">去设置</Link></div>; }\n',
		"frames/settings.tsx": 'export default function Settings() { return <h1>设置画框</h1>; }\n',
	});
	// 若环境可创建链接，坏链接也覆盖符号链接跳过；否则坏链接与缺文件一样按缺失跳过。
	void tryLink(join(project, "outside.tsx"), join(project, "multi.vetd", "frames", "badlink.tsx"));
	await test("多画框：全部有效画框进入路由表，缺文件 / 链接被跳过，选中画框为首页", async () => {
		const previewFrames = await readDesignPreviewFrames(project, "multi.vetd");
		assert.deepEqual(previewFrames.map((frame) => frame.id).sort(), ["home", "settings"]);
		const compiledMulti = await compileDesignFrame(project, "multi.vetd", "home");
		assert.ok(compiledMulti.js.includes("首页画框"));
		assert.ok(compiledMulti.js.includes("设置画框"));
		assert.ok(compiledMulti.js.includes('"/settings/*"'));
		assert.ok(compiledMulti.js.includes('"*"'));
		assert.ok(!compiledMulti.js.includes("缺文件"), "缺失画框不应阻断编译或进入 bundle");
		const before = await compiledMulti.isCurrent();
		assert.equal(before, true);
		writeFileSync(join(project, "multi.vetd", "frames", "settings.tsx"), 'export default function Settings() { return <h1>设置画框已更新</h1>; }\n');
		assert.equal(await compiledMulti.isCurrent(), false, "其它画框修改后应触发重新编译");
		const updated = await compileDesignFrame(project, "multi.vetd", "home");
		assert.ok(updated.js.includes("设置画框已更新"));
		const fromSettings = await compileDesignFrame(project, "multi.vetd", "settings");
		assert.ok(fromSettings.js.includes('"/home/*"'), "非首页画框作为选中画框时其它画框走 /id/*");
		assert.ok(fromSettings.js.includes('"*"'));
	});

	// ------------------------------------------------------------------
	// 越界 / 链接 / 依赖拒绝
	// ------------------------------------------------------------------
	writeFileSync(join(project, "outside.tsx"), "export default function Outside() { return <div>outside</div>; }\n");
	writeDesign(project, "external.vetd", [{ id: "ext", file: "frames/ext.tsx", x: 0, y: 0, width: 400, height: 300, title: "越界" }], {
		"frames/ext.tsx": 'import Outside from "../../outside";\nexport default function Ext() { return <Outside />; }\n',
	});
	await test("越界：拒绝设计目录外的相对导入", async () => {
		await assert.rejects(compileDesignFrame(project, "external.vetd", "ext"), /设计目录之外|不允许/);
	});

	writeDesign(project, "bare.vetd", [{ id: "bare", file: "frames/bare.tsx", x: 0, y: 0, width: 400, height: 300, title: "裸依赖" }], {
		"frames/bare.tsx": 'import x from "lodash";\nexport default function Bare() { return <div>{x}</div>; }\n',
	});
	await test("裸依赖：拒绝 React / Router 之外的包", async () => {
		await assert.rejects(compileDesignFrame(project, "bare.vetd", "bare"), /裸依赖|lodash/);
	});

	writeDesign(project, "local-deps.vetd", [{ id: "local", file: "frames/local.tsx", x: 0, y: 0, width: 400, height: 300, title: "本地依赖" }], {
		"frames/local.tsx": 'import x from "./node_modules/evil";\nexport default function Local() { return <div>{x}</div>; }\n',
		"node_modules/evil.tsx": "export default 'evil';\n",
	});
	await test("本地 node_modules：即使文件在 .vetd 内也拒绝", async () => {
		await assert.rejects(compileDesignFrame(project, "local-deps.vetd", "local"), /依赖|生成目录|不允许/);
	});

	writeDesign(project, "css-check.vetd", [{ id: "css", file: "frames/css.tsx", x: 0, y: 0, width: 400, height: 300, title: "样式导入" }], {
		"frames/css.tsx": 'export default function CssFrame() { return <div className="css-extra brand-box bg-brand">样式</div>; }\n',
		"theme.css": '@import "./extra.css";\n@theme { --color-brand: #123456; }\n.brand-box { background: url("./dot.svg"); color: var(--color-brand); }\n',
		"extra.css": ".css-extra { font-weight: 600; }\n",
		"dot.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="#123456"/></svg>\n',
	});
	await test("样式：展开相对 @import、保留普通 CSS、内联 url() 资源并生成候选工具类", async () => {
		const result = await compileDesignFrame(project, "css-check.vetd", "css");
		assert.ok(result.css.includes(".css-extra"));
		assert.ok(result.css.includes(".brand-box"));
		assert.ok(result.css.includes(".bg-brand"));
		assert.ok(result.css.includes("data:image/svg+xml;base64,"));
		assert.ok(!result.css.includes("@import"));
	});

	writeDesign(project, "plugin-check.vetd", [{ id: "plugin", file: "frames/plugin.tsx", x: 0, y: 0, width: 400, height: 300, title: "插件" }], {
		"frames/plugin.tsx": "export default function PluginFrame() { return <div>插件</div>; }\n",
		"theme.css": '@plugin "./plugin.js";\n',
		"plugin.js": "export default {};\n",
	});
	await test("样式：拒绝 @plugin / @config，不执行项目插件", async () => {
		await assert.rejects(compileDesignFrame(project, "plugin-check.vetd", "plugin"), /@plugin/);
	});

	const linked = join(project, "linked.vetd");
	writeDesign(project, "linked.vetd", [{ id: "linked", file: "frames/linked.tsx", x: 0, y: 0, width: 400, height: 300, title: "链接" }]);
	if (tryLink(join(project, "outside.tsx"), join(linked, "frames", "linked.tsx"))) {
		await test("链接：画框源文件是符号链接时拒绝", async () => {
			await assert.rejects(readDesignFrameTarget(project, "linked.vetd", "linked"), /符号链接/);
		});
	}

	// ------------------------------------------------------------------
	// 可选：仓库内真实样本 approval（只读）
	// ------------------------------------------------------------------
	const sample = join(root, "flowork-desktop.vetd");
	if (process.argv.includes("--sample") && existsSync(join(sample, "design.json"))) {
		await test("真实样本 approval：编译成功、样式/布局生效且只读", async () => {
			const watched = ["design.json", "theme.css", join("frames", "approval.tsx"), join("components", "Workbench.css")];
			const before = watched.map((file) => statSync(join(sample, file)).mtimeMs);
			const result = await compileDesignFrame(root, "flowork-desktop.vetd", "approval");
			assert.equal(result.width, 1440);
			assert.equal(result.height, 900);
			assert.ok(result.title.includes("工具审批"), result.title);
			assert.ok(result.js.length > 100_000, `JS 过短：${result.js.length}`);
			assert.ok(result.js.includes("createRoot"));
			assert.ok(result.css.includes(".fw-workbench"), "需要通过 frames/_layout.tsx 带入 Workbench.css");
			assert.ok(result.css.includes(".bg-bg"), "需要保留 theme.css 的 @theme token");
			assert.ok(!result.css.includes("@fontsource"), "应忽略旧样例的字体包");
			assert.ok(!result.css.includes("@import"), "样式 @import 应已展开");
			assert.equal(await result.isCurrent(), true);
			const after = watched.map((file) => statSync(join(sample, file)).mtimeMs);
			assert.deepEqual(after, before);
		});
	} else if (process.argv.includes("--sample")) {
		console.log("（未找到 flowork-desktop.vetd，跳过真实样本）");
	}

	console.log(`\n${passed} 项通过`);
} finally {
	rmSync(base, { recursive: true, force: true });
}
