/**
 * `.vetd` 设计画框的离线编译器。
 *
 * 安全边界（与只读画布不同，这里会读取 TSX/CSS/资源，但绝不执行）：
 * - 只打包设计目录内、经 realpath / 符号链接校验的本地文件；
 * - 用户源码只允许裸导入 React / React DOM / React Router，运行库从应用自身
 *   已发布的 node_modules 解析；设计目录里的 node_modules 永不参与解析；
 * - 禁止 URL、node: 内置模块、绝对路径、项目配置与插件（@plugin / @config）；
 * - 文件数、单文件与总字节数都有上限；esbuild / tailwindcss 只以固定参数
 *   在 Node 侧解析与打包，产物（JS/CSS）不在 Node 中执行。
 * - 不写任何文件、不启动 watcher；isCurrent 只按已记录的本地依赖哈希做比较。
 */
import { createHash } from "node:crypto";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { builtinModules, createRequire } from "node:module";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Loader, OnLoadResult, OnResolveResult, Plugin } from "esbuild";
import {
	MAX_DESIGN_FRAME_SOURCE_BYTES,
	MAX_DESIGN_MANIFEST_BYTES,
	readDesignFrameTarget,
	readDesignPreviewFrames,
} from "./design-documents";

export interface CompiledDesignFrame {
	/** 独立 JS bundle：已包含 React 运行时与挂载逻辑，只应在 Chromium 沙箱里执行 */
	js: string;
	/** 独立 CSS bundle：Tailwind 工具类 + 设计目录里的普通 CSS */
	css: string;
	width: number;
	height: number;
	title: string;
	/** 当前磁盘内容是否仍能复用这份产物（无 watcher，只做一次性哈希比较） */
	isCurrent(): Promise<boolean>;
}

const LOCAL_NS = "flowork-design-local";
const DEP_NS = "flowork-design-dep";
const EMPTY_NS = "flowork-design-empty";
const MAX_MODULES = 2_000;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_STYLE_BYTES = 2 * 1024 * 1024;
const MAX_ASSET_BYTES = 8 * 1024 * 1024;
const MAX_DEPENDENCY_BYTES = 12 * 1024 * 1024;
const MAX_CSS_IMPORT_DEPTH = 24;
const MAX_CANDIDATES = 80_000;
const MAX_CANDIDATE_LENGTH = 256;
const MAX_SPECIFIER_LENGTH = 4_096;
const MAX_ESBUILD_ERRORS = 8;

const appRequire = createRequire(import.meta.url);
const BUILTINS = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
const FORBIDDEN_SEGMENTS = new Set(["node_modules", ".history", ".snapshots", ".vetd-build", ".git"]);

/** 用户源码可直接导入的包（精确到公开子路径）。 */
const USER_IMPORTS = new Set([
	"react",
	"react/jsx-runtime",
	"react/jsx-dev-runtime",
	"react-dom",
	"react-dom/client",
	"react-router",
	"react-router/dom",
]);

/** 运行库自身的传递依赖；只允许从已允许的运行库内部解析，用户源码不能直接导入。 */
const RUNTIME_PACKAGES = new Set(["react", "react-dom", "react-router", "scheduler", "cookie", "set-cookie-parser"]);

const SOURCE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs"] as const;
const LOCAL_EXTENSIONS = [...SOURCE_EXTENSIONS, ".json", ".css"] as const;

const MIME_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".eot": "application/vnd.ms-fontobject",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".txt": "text/plain",
};

type TailwindCompile = (
	css: string,
	options?: { base?: string },
) => Promise<{ build(candidates: string[]): string }>;

interface Tooling {
	esbuild: typeof import("esbuild");
	compile: TailwindCompile;
	baseCss: string;
}

interface LocalDependency {
	path: string;
	hash: string;
	size: number;
	maxBytes: number;
}

interface BuildContext {
	designDir: string;
	dependencies: Map<string, LocalDependency>;
	readPaths: Set<string>;
	moduleCount: number;
	totalBytes: number;
	cssChunks: string[];
	cssStack: Set<string>;
	candidates: Set<string>;
}

let toolingPromise: Promise<Tooling> | null = null;

function loadTooling(): Promise<Tooling> {
	if (!toolingPromise) {
		toolingPromise = (async () => {
			let esbuild: typeof import("esbuild");
			let tailwind: { compile: TailwindCompile };
			try {
				// Electron 能读 asar 内的 npm 模块，但 child_process 不能从虚拟路径启动本机二进制。
				// 打包规则已解包整个 esbuild 与 @esbuild；从实体 JS 入口加载可让它解析到实体可执行文件。
				const entry = appRequire.resolve("esbuild").replace(/([\\/])app\.asar([\\/])/i, "$1app.asar.unpacked$2");
				esbuild = appRequire(entry) as typeof import("esbuild");
			} catch {
				throw new Error("预览编译器缺少可用的 esbuild，请重新安装 FloWork 或重新配置开发依赖");
			}
			try {
				tailwind = appRequire("tailwindcss") as { compile: TailwindCompile };
			} catch {
				throw new Error("预览编译器缺少 tailwindcss，请重新安装 FloWork 或项目依赖");
			}
			let baseCssPath: string;
			try {
				baseCssPath = appRequire.resolve("tailwindcss/index.css");
			} catch {
				try {
					baseCssPath = join(dirname(appRequire.resolve("tailwindcss/package.json")), "index.css");
				} catch {
					throw new Error("无法定位 tailwindcss 的基础样式（index.css）");
				}
			}
			const baseCss = await readFile(baseCssPath, "utf8");
			return { esbuild, compile: tailwind.compile.bind(tailwind), baseCss };
		})().catch((error: unknown) => {
			toolingPromise = null;
			throw error;
		});
	}
	return toolingPromise;
}

function normalizePathEnd(path: string): string {
	return path.replace(/[\\/]+$/, "");
}

function samePath(a: string, b: string): boolean {
	const left = normalizePathEnd(a);
	const right = normalizePathEnd(b);
	return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isInside(root: string, target: string): boolean {
	const rel = relative(root, target);
	if (!rel) return true;
	if (isAbsolute(rel)) return false;
	return rel.split(sep)[0] !== "..";
}

function slashPath(path: string): string {
	return path.split(sep).join("/");
}

function displayPath(designDir: string, abs: string): string {
	if (isInside(designDir, abs)) return slashPath(relative(designDir, abs)) || ".";
	return abs;
}

function hashBuffer(buffer: Buffer): string {
	return createHash("sha256").update(buffer).digest("hex");
}

function noteRead(ctx: BuildContext, abs: string, size: number): void {
	if (ctx.readPaths.has(abs)) return;
	ctx.readPaths.add(abs);
	ctx.moduleCount++;
	ctx.totalBytes += size;
	if (ctx.moduleCount > MAX_MODULES) throw new Error(`预览依赖模块过多（最多 ${MAX_MODULES} 个）`);
	if (ctx.totalBytes > MAX_TOTAL_BYTES) throw new Error("预览依赖总大小超过上限（32 MB）");
}

function recordLocal(ctx: BuildContext, abs: string, data: Buffer, maxBytes: number): void {
	ctx.dependencies.set(abs, { path: abs, hash: hashBuffer(data), size: data.byteLength, maxBytes });
}

async function readBounded(abs: string, maxBytes: number, label: string): Promise<Buffer> {
	let handle;
	try {
		handle = await open(abs, "r");
	} catch {
		throw new Error(`${label} 不存在或无法读取`);
	}
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new Error(`${label} 不是普通文件`);
		if (info.size > maxBytes) throw new Error(`${label} 超过大小上限`);
		const buffer = Buffer.alloc(Math.min(info.size + 1, maxBytes + 1));
		let size = 0;
		while (size < buffer.length) {
			const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
			if (!bytesRead) break;
			size += bytesRead;
		}
		if (size > info.size) throw new Error(`${label} 在读取期间已变化，请重试`);
		return buffer.subarray(0, size);
	} finally {
		await handle.close();
	}
}

function hasForbiddenSegment(designDir: string, abs: string): boolean {
	const rel = relative(designDir, abs);
	if (!rel || isAbsolute(rel)) return false;
	return rel.split(sep).some((segment) => FORBIDDEN_SEGMENTS.has(segment));
}

async function assertLocalFile(ctx: BuildContext, abs: string, label: string): Promise<string> {
	if (!isInside(ctx.designDir, abs)) throw new Error(`${label} 不在设计目录内`);
	if (hasForbiddenSegment(ctx.designDir, abs)) throw new Error(`${label} 位于依赖 / 生成目录中，不能打包`);
	let entry;
	try {
		entry = await lstat(abs);
	} catch {
		throw new Error(`${label} 不存在`);
	}
	if (entry.isSymbolicLink()) throw new Error(`${label} 不能是符号链接`);
	if (!entry.isFile()) throw new Error(`${label} 不是普通文件`);
	const real = await realpath(abs);
	if (!isInside(ctx.designDir, real) || !samePath(real, abs)) throw new Error(`${label} 不在设计目录内`);
	return real;
}

/** 找到本地候选文件；不存在返回 null，链接 / 越界直接报错。 */
async function tryLocalFile(ctx: BuildContext, abs: string): Promise<string | null> {
	if (!isInside(ctx.designDir, abs)) return null;
	if (hasForbiddenSegment(ctx.designDir, abs)) {
		throw new Error(`不允许导入依赖 / 生成目录中的文件：${displayPath(ctx.designDir, abs)}`);
	}
	let entry;
	try {
		entry = await lstat(abs);
	} catch {
		return null;
	}
	if (entry.isSymbolicLink()) throw new Error(`不能导入符号链接：${displayPath(ctx.designDir, abs)}`);
	const real = await realpath(abs);
	if (!isInside(ctx.designDir, real) || !samePath(real, abs)) {
		throw new Error(`文件不在设计目录内：${displayPath(ctx.designDir, abs)}`);
	}
	if (entry.isFile()) return real;
	return null;
}

function pushUnique(list: string[], value: string): void {
	if (!list.includes(value)) list.push(value);
}

function localCandidates(base: string): string[] {
	const ext = extname(base).toLowerCase();
	const list: string[] = [];
	if (ext) {
		pushUnique(list, base);
		// TS 源码常以 .js / .jsx 结尾书写 import；按 TypeScript 语义回退到 .ts/.tsx。
		if (ext === ".js") {
			pushUnique(list, `${base.slice(0, -3)}.ts`);
			pushUnique(list, `${base.slice(0, -3)}.tsx`);
			pushUnique(list, `${base.slice(0, -3)}.jsx`);
		} else if (ext === ".jsx") {
			pushUnique(list, `${base.slice(0, -4)}.tsx`);
			pushUnique(list, `${base.slice(0, -4)}.ts`);
		}
		return list;
	}
	for (const extension of LOCAL_EXTENSIONS) pushUnique(list, `${base}${extension}`);
	pushUnique(list, base);
	for (const extension of [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".json"]) {
		pushUnique(list, join(base, `index${extension}`));
	}
	return list;
}

function dependencyCandidates(base: string): string[] {
	const ext = extname(base).toLowerCase();
	if (ext) return [base];
	const list: string[] = [];
	for (const extension of [".js", ".mjs", ".cjs", ".json", ".css"]) pushUnique(list, `${base}${extension}`);
	pushUnique(list, base);
	for (const extension of [".js", ".mjs", ".cjs", ".json"]) pushUnique(list, join(base, `index${extension}`));
	return list;
}

function loaderForExtension(ext: string): Loader | null {
	switch (ext) {
		case ".tsx": return "tsx";
		case ".ts": return "ts";
		case ".jsx": return "jsx";
		case ".js":
		case ".mjs":
		case ".cjs": return "js";
		case ".json": return "json";
		case ".txt": return "text";
		default: return MIME_TYPES[ext] ? "dataurl" : null;
	}
}

function isAssetExtension(ext: string): boolean {
	return Boolean(MIME_TYPES[ext]) && !["source", "style"].includes(ext);
}

function isCssExtension(ext: string): boolean {
	return ext === ".css";
}

function isProtocolSpecifier(spec: string): boolean {
	return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(spec);
}

function isBareSpecifier(spec: string): boolean {
	return !spec.startsWith(".") && !spec.startsWith("/") && !spec.startsWith("\\") && !isAbsolute(spec);
}

function isBuiltinSpecifier(spec: string): boolean {
	return spec.startsWith("node:") || BUILTINS.has(spec) || BUILTINS.has(spec.split("/")[0] ?? "");
}

function packageNameFromPath(path: string): { root: string; name: string } | null {
	const normalized = slashPath(path);
	const marker = "/node_modules/";
	const index = normalized.lastIndexOf(marker);
	if (index < 0) return null;
	const rest = normalized.slice(index + marker.length).split("/");
	const first = rest[0];
	if (!first) return null;
	const name = first.startsWith("@") ? `${first}/${rest[1] ?? ""}` : first;
	if (!name || name.endsWith("/")) return null;
	const root = `${normalized.slice(0, index + marker.length)}${name}`;
	return { root, name };
}

function dependencyRoot(path: string): { root: string; name: string } | null {
	const pkg = packageNameFromPath(path);
	if (!pkg || !RUNTIME_PACKAGES.has(pkg.name)) return null;
	return pkg;
}

async function realpathOrSelf(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch {
		// 打包后的 app.asar 在某些 Electron 版本上 realpath 行为不同；运行库的
		// 包边界仍由 path 语义校验，这里回退到解析结果。
		return path;
	}
}

async function resolveRuntimePackage(spec: string, importer: string | undefined): Promise<string> {
	let resolver = appRequire;
	// 只有运行库内部的裸导入才使用它自己的解析基准；用户源码必须始终从应用根
	// node_modules 解析，绝不能落到设计目录的本地 node_modules。
	if (importer && dependencyRoot(importer)) {
		try {
			resolver = createRequire(importer);
		} catch {
			resolver = appRequire;
		}
	}
	let resolved: string;
	try {
		resolved = resolver.resolve(spec);
	} catch {
		throw new Error(`预览运行库缺少依赖：${spec}（请重新安装 FloWork 的 React / React Router 运行库）`);
	}
	const real = await realpathOrSelf(resolved);
	const pkg = packageNameFromPath(real);
	if (!pkg || !RUNTIME_PACKAGES.has(pkg.name)) {
		throw new Error(`运行库依赖不在允许范围内：${spec}`);
	}
	return real;
}

async function resolveDependencyImport(importer: string, spec: string): Promise<string> {
	if (isBareSpecifier(spec)) {
		if (!RUNTIME_PACKAGES.has(spec.split("/")[0] ?? "")) {
			throw new Error(`运行库只能导入 React / React DOM / React Router 及其传递依赖，收到：${spec}`);
		}
		return resolveRuntimePackage(spec, importer);
	}
	const importerRoot = dependencyRoot(importer);
	if (!importerRoot) throw new Error(`无法确认运行库依赖的包边界：${importer}`);
	const abs = resolve(dirname(importer), spec);
	if (!isInside(importerRoot.root, abs)) {
		throw new Error(`运行库不允许引用包外文件：${spec}`);
	}
	for (const candidate of dependencyCandidates(abs)) {
		let entry;
		try {
			entry = await lstat(candidate);
		} catch {
			continue;
		}
		if (!entry.isFile()) continue;
		const real = await realpathOrSelf(candidate);
		if (!isInside(importerRoot.root, real)) throw new Error(`运行库文件不在包内：${spec}`);
		return real;
	}
	throw new Error(`运行库文件不存在：${spec}`);
}

async function resolveLocalImport(ctx: BuildContext, base: string, spec: string, importer: string | undefined): Promise<string> {
	if (!isInside(ctx.designDir, base)) {
		throw new Error(`不允许引用设计目录之外的路径：${spec}${importer ? `（来自 ${displayPath(ctx.designDir, importer)}）` : ""}`);
	}
	let found: string | null = null;
	for (const candidate of localCandidates(base)) {
		found = await tryLocalFile(ctx, candidate);
		if (found) break;
	}
	if (!found) {
		throw new Error(`找不到本地文件：${spec}${importer ? `（来自 ${displayPath(ctx.designDir, importer)}）` : ""}`);
	}
	const ext = extname(found).toLowerCase();
	if (!isCssExtension(ext) && !isAssetExtension(ext) && !loaderForExtension(ext)) {
		throw new Error(`不支持的文件类型：${ext || "（无扩展名）"}（${displayPath(ctx.designDir, found)}）`);
	}
	return found;
}

function sanitizeDesignCss(css: string, label: string): string {
	if (/^\s*@plugin\b/m.test(css)) throw new Error(`${label} 包含 @plugin：离线预览不会执行项目插件`);
	if (/^\s*@config\b/m.test(css)) throw new Error(`${label} 包含 @config：离线预览不会执行项目配置`);
	return css.replace(/^\s*@tailwind\s+[^;]+;/gmi, "/* Tailwind 指令已由预览自动注入 */");
}

function escapeCssComment(value: string): string {
	return value.replace(/\*\//g, "* /");
}

async function replaceAsync(input: string, pattern: RegExp, replacer: (match: RegExpExecArray) => Promise<string>): Promise<string> {
	const parts: string[] = [];
	let last = 0;
	let match: RegExpExecArray | null;
	pattern.lastIndex = 0;
	while ((match = pattern.exec(input))) {
		parts.push(input.slice(last, match.index));
		parts.push(await replacer(match));
		last = match.index + match[0].length;
		if (match[0].length === 0) pattern.lastIndex++;
	}
	parts.push(input.slice(last));
	return parts.join("");
}

async function loadCssImport(ctx: BuildContext, abs: string, depth: number): Promise<string> {
	if (depth > MAX_CSS_IMPORT_DEPTH) throw new Error("样式 @import 嵌套过深");
	const real = await assertLocalFile(ctx, abs, `样式文件 ${displayPath(ctx.designDir, abs)}`);
	if (extname(real).toLowerCase() !== ".css") throw new Error(`@import 只能引用 .css 文件：${displayPath(ctx.designDir, abs)}`);
	if (ctx.cssStack.has(real)) throw new Error(`样式 @import 出现循环：${displayPath(ctx.designDir, real)}`);
	const data = await readBounded(real, MAX_STYLE_BYTES, `样式文件 ${displayPath(ctx.designDir, real)}`);
	noteRead(ctx, real, data.byteLength);
	recordLocal(ctx, real, data, MAX_STYLE_BYTES);
	ctx.cssStack.add(real);
	try {
		return await loadCssContent(ctx, real, data.toString("utf8"), depth + 1);
	} finally {
		ctx.cssStack.delete(real);
	}
}

async function loadCssContent(ctx: BuildContext, abs: string, content: string, depth: number): Promise<string> {
	const label = `样式文件 ${displayPath(ctx.designDir, abs)}`;
	const sanitized = sanitizeDesignCss(content, label);
	addCandidates(ctx, sanitized);
	const expanded = await replaceAsync(
		sanitized,
		/^\s*@import\s+(?:url\(\s*)?(?:(["'])([^"']+)\1|([^'")\s;]+))\s*\)?\s*([^;]*);/gmi,
		async (match) => {
			const spec = (match[2] ?? match[3] ?? "").trim();
			const extra = (match[4] ?? "").trim();
			if (!spec) return match[0];
			if (/^@fontsource(?:-variable)?\//.test(spec)) {
				// 旧设计会导入字体包；离线预览不允许 npm 依赖，直接使用设计里的系统字体栈。
				return `/* 已忽略外部字体包：${escapeCssComment(spec)}（使用系统字体回退） */`;
			}
			if (spec === "tailwindcss" || spec.startsWith("tailwindcss/")) {
				return "/* Tailwind 基础样式已由预览自动注入 */";
			}
			if (isProtocolSpecifier(spec)) throw new Error(`${label} 不能 @import 远程 / 绝对地址：${spec}`);
			if (!spec.startsWith(".") && !isAbsolute(spec)) {
				throw new Error(`${label} 只能 @import 设计目录内的相对 CSS 或 tailwindcss，收到：${spec}`);
			}
			if (isAbsolute(spec)) throw new Error(`${label} 不能 @import 绝对路径：${spec}`);
			if (/layer\s*\(/i.test(extra) || /supports\s*\(/i.test(extra)) {
				throw new Error(`${label} 不支持带 layer() / supports() 条件的 @import：${spec}`);
			}
			const imported = await loadCssImport(ctx, resolve(dirname(abs), spec), depth);
			if (!extra) return imported;
			return `@media ${extra} {\n${imported}\n}`;
		},
	);
	return rewriteCssUrls(ctx, expanded, dirname(abs), label);
}

async function rewriteCssUrls(ctx: BuildContext, css: string, cssDir: string, label: string): Promise<string> {
	return replaceAsync(css, /url\(\s*(?:(["'])(.*?)\1|([^'")]+))\s*\)/g, async (match) => {
		const raw = (match[2] ?? match[3] ?? "").trim();
		if (!raw) return match[0];
		if (/^(?:#|data:|about:|blob:|var\()/i.test(raw)) return match[0];
		if (isProtocolSpecifier(raw)) throw new Error(`${label} 不能引用远程资源：${raw}`);
		if (isAbsolute(raw)) throw new Error(`${label} 只能引用设计目录内的相对资源：${raw}`);
		if (!raw.startsWith(".")) throw new Error(`${label} 只能引用设计目录内的相对资源：${raw}`);
		const abs = resolve(cssDir, raw);
		const real = await assertLocalFile(ctx, abs, `样式资源 ${displayPath(ctx.designDir, abs)}`);
		const ext = extname(real).toLowerCase();
		const mime = MIME_TYPES[ext];
		if (!mime) throw new Error(`不支持的样式资源类型：${ext || "（无扩展名）"}（${displayPath(ctx.designDir, real)}）`);
		const data = await readBounded(real, MAX_ASSET_BYTES, `样式资源 ${displayPath(ctx.designDir, real)}`);
		noteRead(ctx, real, data.byteLength);
		recordLocal(ctx, real, data, MAX_ASSET_BYTES);
		addCandidates(ctx, raw);
		return `url("data:${mime};base64,${data.toString("base64")}")`;
	});
}

function addCandidate(ctx: BuildContext, raw: string): void {
	if (ctx.candidates.size >= MAX_CANDIDATES) return;
	let token = raw.trim();
	if (!token || token.length > MAX_CANDIDATE_LENGTH) return;
	token = token.replace(/^["'`]+|["'`]+$/g, "");
	if (!token || token.length > MAX_CANDIDATE_LENGTH) return;
	if (/[\u0000-\u001f\u007f]/.test(token)) return;
	if (/[\\]/.test(token)) return;
	if (!/[A-Za-z0-9_[\]!@%&*#:/.,()%~<>-]/.test(token)) return;
	ctx.candidates.add(token);
}

/** 有界的词法候选提取：只扫描已加载的本地源码 / 样式，绝不运行代码。 */
function addCandidates(ctx: BuildContext, text: string): void {
	if (ctx.candidates.size >= MAX_CANDIDATES) return;
	const stringPattern = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/gs;
	for (const match of text.matchAll(stringPattern)) {
		for (const token of match[0].slice(1, -1).split(/\s+/)) addCandidate(ctx, token);
		if (ctx.candidates.size >= MAX_CANDIDATES) return;
	}
	for (const match of text.matchAll(/@apply\s+([^;]+);/g)) {
		for (const token of (match[1] ?? "").split(/\s+/)) addCandidate(ctx, token);
	}
	for (const match of text.matchAll(/@utility\s+([^\s{]+)/g)) addCandidate(ctx, match[1] ?? "");
}

function entrySource(frames: Array<{ id: string; file: string }>, homeId: string, layoutFile: string | null, title: string): string {
	const sceneImports = frames.map((frame, index) => `import * as SceneModule${index} from ${jsString(`./${frame.file}`)};`).join("\n");
	const layoutImport = layoutFile ? `import * as LayoutModule from ${jsString(`./${layoutFile}`)};\n` : "";
	const entries = frames.map((frame, index) => `\t{ id: ${jsString(frame.id)}, path: ${jsString(frame.id === homeId ? "*" : `/${frame.id}/*`)}, Component: (SceneModule${index} as any).default }`).join(",\n");
	return `import { createRoot } from "react-dom/client";
import { HashRouter, MemoryRouter, Route, Routes } from "react-router";
${sceneImports}
${layoutImport}
const container = document.getElementById("root");
document.title = ${jsString(title)};
if (!container) {
	throw new Error("预览容器 #root 不存在");
}
${layoutFile ? "const Layout = (LayoutModule as any).default;" : "const Layout = null;"}
const entries = [
${entries}
];
const homeEntry = entries[0];
if (!homeEntry?.Component || (typeof homeEntry.Component !== "function" && typeof homeEntry.Component !== "object")) {
	container.innerHTML = '<pre style="margin:0;padding:24px;font:14px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;color:#b91c1c;white-space:pre-wrap">画框缺少默认导出的 React 组件。</pre>';
} else {
	const routeElements = entries.filter((entry) => entry.Component && (typeof entry.Component === "function" || typeof entry.Component === "object")).map((entry) => {
		const Component = entry.Component;
		return <Route key={entry.id} path={entry.path} element={<Component />} />;
	});
	const content = Layout
		? <Routes><Route element={<Layout />}>{routeElements}</Route></Routes>
		: <Routes>{routeElements}</Routes>;
	// 独立预览走 HashRouter 才能保留路由历史并支持跨画框点击跳转；其它环境保持内存路由。
	const Router = window.location.protocol === "flowork-design:" ? HashRouter : MemoryRouter;
	createRoot(container).render(<Router>{content}</Router>);
}
`;
}

/** 生成安全的 JS 字符串字面量：即使父会话把它内联进 <script> 也不会提前闭合。 */
function jsString(value: string): string {
	return JSON.stringify(value)
		.replace(/</g, "\\u003c")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

function esbuildErrorText(error: unknown, designDir: string): string {
	const failure = error as {
		errors?: Array<{ text?: string; location?: { file?: string; line?: number; column?: number } | null }>;
		message?: string;
	};
	if (Array.isArray(failure.errors) && failure.errors.length) {
		const details = failure.errors.slice(0, MAX_ESBUILD_ERRORS).map((item) => {
			const location = item.location;
			const where = location?.file
				? `${displayPath(designDir, location.file)}${location.line ? `:${location.line}:${location.column ?? 0}` : ""}`
				: "";
			return `${where ? `${where} ` : ""}${item.text ?? "未知错误"}`;
		});
		return details.join("\n");
	}
	if (failure.message) return failure.message;
	return autoMessage(error);
}

function autoMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function optionalLocalKind(designDir: string, abs: string): Promise<"absent" | "file" | "invalid"> {
	return lstat(abs).then(
		async (entry) => {
			if (entry.isSymbolicLink() || !entry.isFile()) return "invalid";
			try {
				const real = await realpath(abs);
				if (!isInside(designDir, real) || !samePath(real, abs)) return "invalid";
			} catch {
				return "invalid";
			}
			return "file";
		},
		() => "absent",
	);
}

function createDesignPlugin(ctx: BuildContext): Plugin {
	return {
		name: "flowork-design",
		setup(build) {
			build.onResolve({ filter: /.*/ }, async (args): Promise<OnResolveResult | null> => {
				const spec = args.path;
				if (!spec || spec.length > MAX_SPECIFIER_LENGTH || spec.includes("\0")) {
					throw new Error("导入路径为空、过长或包含非法字符");
				}
				if (isProtocolSpecifier(spec) || isAbsolute(spec) || spec.startsWith("/") || spec.startsWith("\\")) {
					throw new Error(`不允许 URL / 绝对路径导入：${spec}（请使用设计目录内的相对路径）`);
				}
				if (isBuiltinSpecifier(spec)) throw new Error(`不允许导入 Node 内置模块：${spec}`);
				if (spec.startsWith("@fontsource-variable/") || spec.startsWith("@fontsource/")) {
					return { path: spec, namespace: EMPTY_NS };
				}
				if (spec === "tailwindcss" || spec.startsWith("tailwindcss/")) {
					return { path: spec, namespace: EMPTY_NS };
				}

				const importer = args.importer || undefined;
				const importerRoot = importer ? dependencyRoot(importer) : null;
				if (importer && importerRoot) {
					const resolved = await resolveDependencyImport(importer, spec);
					return { path: resolved, namespace: DEP_NS };
				}

				if (!isBareSpecifier(spec)) {
					const importerDir = args.resolveDir || (importer ? dirname(importer) : ctx.designDir);
					const real = await resolveLocalImport(ctx, resolve(importerDir, spec), spec, importer);
					return { path: real, namespace: LOCAL_NS };
				}

				if (!USER_IMPORTS.has(spec)) {
					throw new Error(`不允许导入裸依赖：${spec}（用户源码只允许 React / React DOM / React Router）`);
				}
				const resolved = await resolveRuntimePackage(spec, importer);
				return { path: resolved, namespace: DEP_NS };
			});

			build.onLoad({ filter: /.*/, namespace: LOCAL_NS }, async (args): Promise<OnLoadResult> => {
				const ext = extname(args.path).toLowerCase();
				const label = `文件 ${displayPath(ctx.designDir, args.path)}`;
				if (isCssExtension(ext)) {
					const data = await readBounded(args.path, MAX_STYLE_BYTES, label);
					noteRead(ctx, args.path, data.byteLength);
					recordLocal(ctx, args.path, data, MAX_STYLE_BYTES);
					ctx.cssStack.add(args.path);
					try {
						ctx.cssChunks.push(await loadCssContent(ctx, args.path, data.toString("utf8"), 0));
					} finally {
						ctx.cssStack.delete(args.path);
					}
					return { contents: "export {};", loader: "js", resolveDir: dirname(args.path) };
				}
				const maxBytes = isAssetExtension(ext) ? MAX_ASSET_BYTES : MAX_DESIGN_FRAME_SOURCE_BYTES;
				const data = await readBounded(args.path, maxBytes, label);
				noteRead(ctx, args.path, data.byteLength);
				recordLocal(ctx, args.path, data, maxBytes);
				const loader = loaderForExtension(ext);
				if (!loader) throw new Error(`不支持的文件类型：${ext || "（无扩展名）"}（${displayPath(ctx.designDir, args.path)}）`);
				if (loader === "dataurl") {
					return { contents: data, loader: "dataurl", resolveDir: dirname(args.path) };
				}
				const text = data.toString("utf8");
				if (!isCssExtension(ext)) addCandidates(ctx, text);
				return { contents: text, loader, resolveDir: dirname(args.path) };
			});

			build.onLoad({ filter: /.*/, namespace: DEP_NS }, async (args): Promise<OnLoadResult> => {
				const ext = extname(args.path).toLowerCase();
				const label = `运行库文件 ${args.path}`;
				if (isCssExtension(ext)) {
					// 运行库样式不是设计源码的一部分；忽略，避免把 node_modules 的 CSS 带进画框。
					return { contents: "export {};", loader: "js", resolveDir: dirname(args.path) };
				}
				const data = await readBounded(args.path, MAX_DEPENDENCY_BYTES, label);
				noteRead(ctx, args.path, data.byteLength);
				const loader = loaderForExtension(ext);
				if (!loader) throw new Error(`运行库包含不支持的文件类型：${ext || "（无扩展名）"}（${args.path}）`);
				return {
					contents: loader === "dataurl" ? data : data.toString("utf8"),
					loader,
					resolveDir: dirname(args.path),
				};
			});

			build.onLoad({ filter: /.*/, namespace: EMPTY_NS }, async (): Promise<OnLoadResult> => ({
				contents: "export {};",
				loader: "js",
			}));
		},
	};
}

/**
 * 编译一个画框：返回独立的 JS / CSS 字符串与 manifest 中的尺寸、标题。
 * JS 只包含运行时代码，绝不在 Node 中执行；调用方只应把它送进 Chromium 沙箱。
 */
export async function compileDesignFrame(root: string, name: string, frameId: string): Promise<CompiledDesignFrame> {
	const target = await readDesignFrameTarget(root, name, frameId);
	const previewFrames = await readDesignPreviewFrames(root, name).catch(() => []);
	const frames = [{ id: target.frame.id, file: target.frame.file }, ...previewFrames.filter((frame) => frame.id !== target.frame.id).map((frame) => ({ id: frame.id, file: frame.file }))];
	const tooling = await loadTooling();
	const designDir = target.directory;
	const ctx: BuildContext = {
		designDir,
		dependencies: new Map(),
		readPaths: new Set(),
		moduleCount: 0,
		totalBytes: 0,
		cssChunks: [],
		cssStack: new Set(),
		candidates: new Set(),
	};

	// manifest 本身也是依赖：任何画框 / 尺寸 / 文件路径变化都应让 isCurrent() 返回 false。
	const manifestPath = join(designDir, "design.json");
	const manifestData = await readBounded(manifestPath, MAX_DESIGN_MANIFEST_BYTES, "design.json");
	noteRead(ctx, manifestPath, manifestData.byteLength);
	recordLocal(ctx, manifestPath, manifestData, MAX_DESIGN_MANIFEST_BYTES);

	const themePath = join(designDir, "theme.css");
	const themeKind = await optionalLocalKind(designDir, themePath);
	if (themeKind === "invalid") throw new Error("theme.css 不能是符号链接、目录或设计目录外的文件");
	if (themeKind === "file") {
		const themeData = await readBounded(themePath, MAX_STYLE_BYTES, "theme.css");
		noteRead(ctx, themePath, themeData.byteLength);
		recordLocal(ctx, themePath, themeData, MAX_STYLE_BYTES);
		ctx.cssStack.add(themePath);
		try {
			ctx.cssChunks.push(await loadCssContent(ctx, themePath, themeData.toString("utf8"), 0));
		} finally {
			ctx.cssStack.delete(themePath);
		}
	}

	// Vetta 约定：frames/_layout.tsx 是包住所有画框的路由布局（例如统一导入 Workbench.css）。
	const layoutFile = target.frame.file === "frames/_layout.tsx" ? null : "frames/_layout.tsx";
	const layoutPath = layoutFile ? join(designDir, ...layoutFile.split("/")) : null;
	let layoutEnabled = false;
	if (layoutFile && layoutPath) {
		const layoutKind = await optionalLocalKind(designDir, layoutPath);
		if (layoutKind === "invalid") throw new Error("frames/_layout.tsx 不能是符号链接、目录或设计目录外的文件");
		layoutEnabled = layoutKind === "file";
	}

	let js = "";
	try {
		const result = await tooling.esbuild.build({
			stdin: {
				contents: entrySource(frames, target.frame.id, layoutEnabled ? layoutFile : null, target.frame.title),
				resolveDir: designDir,
				sourcefile: "flowork-design-entry.tsx",
				loader: "tsx",
			},
			bundle: true,
			write: false,
			format: "iife",
			platform: "browser",
			target: ["chrome120"],
			charset: "utf8",
			jsx: "automatic",
			jsxImportSource: "react",
			tsconfigRaw: {
				compilerOptions: {
					jsx: "react-jsx",
					target: "ES2022",
					module: "ESNext",
					moduleResolution: "Bundler",
					allowJs: true,
					resolveJsonModule: true,
					useDefineForClassFields: true,
					verbatimModuleSyntax: false,
				},
			},
			define: { "process.env.NODE_ENV": '"production"' },
			mainFields: ["browser", "module", "main"],
			resolveExtensions: [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".json", ".css"],
			treeShaking: true,
			legalComments: "none",
			sourcemap: false,
			logLevel: "silent",
			absWorkingDir: designDir,
			plugins: [createDesignPlugin(ctx)],
		});
		const output = result.outputFiles?.find((file) => file.path.endsWith(".js") || file.path === "<stdout>")
			?? result.outputFiles?.[0];
		if (!output || !output.text) throw new Error("esbuild 没有返回 JS 产物");
		js = output.text;
	} catch (error) {
		throw new Error(`画框编译失败：\n${esbuildErrorText(error, designDir)}\n提示：只允许导入设计目录内的相对文件，以及 React / React DOM / React Router。`);
	}

	let css = "";
	try {
		const combined = [tooling.baseCss, ...ctx.cssChunks].filter(Boolean).join("\n");
		const compiler = await tooling.compile(combined, { base: designDir });
		css = compiler.build([...ctx.candidates]);
	} catch (error) {
		throw new Error(`样式编译失败：${autoMessage(error)}\n提示：离线预览不会执行 @plugin / @config，样式只能 @import 设计目录内的相对 CSS 或 tailwindcss。`);
	}
	if (!css) throw new Error("样式编译结果为空");

	const expectedDependencies = [...ctx.dependencies.values()].sort((a, b) => a.path.localeCompare(b.path));
	const expectedTheme = themeKind === "file";
	const expectedLayout = layoutEnabled;
	const expectedFrameFile = target.frame.file;

	return {
		js,
		css,
		width: target.frame.width,
		height: target.frame.height,
		title: target.frame.title,
		async isCurrent(): Promise<boolean> {
			try {
				const current = await readDesignFrameTarget(root, name, frameId);
				if (!samePath(current.directory, designDir)) return false;
				if (current.frame.file !== expectedFrameFile) return false;
				if (current.frame.width !== target.frame.width || current.frame.height !== target.frame.height) return false;
				if (current.frame.title !== target.frame.title) return false;
				if ((await optionalLocalKind(designDir, themePath)) !== (expectedTheme ? "file" : "absent")) return false;
				if (layoutPath && (await optionalLocalKind(designDir, layoutPath)) !== (expectedLayout ? "file" : "absent")) return false;
				for (const dependency of expectedDependencies) {
					if (!isInside(designDir, dependency.path)) return false;
					const entry = await lstat(dependency.path);
					if (entry.isSymbolicLink() || !entry.isFile()) return false;
					if (entry.size !== dependency.size) return false;
					const real = await realpath(dependency.path);
					if (!isInside(designDir, real) || !samePath(real, dependency.path)) return false;
					const data = await readBounded(real, dependency.maxBytes, `依赖文件 ${dependency.path}`);
					if (hashBuffer(data) !== dependency.hash) return false;
				}
				return true;
			} catch {
				return false;
			}
		},
	};
}
