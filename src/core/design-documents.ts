/**
 * `.vetd` 设计文档：项目根目录下的 `<name>.vetd/design.json`、`.snapshots/` 与本地 TSX。
 *
 * 设计约束（与工作区文件浏览不同，这里不直接复用 workspace.read 的路径解析，
 * 因为它只做了字符串层面的边界检查，没有 realpath / 符号链接校验）：
 * - 只从已登记的本地项目根解析：未登记或 SSH 项目在打开任何项目文件之前拒绝；
 * - 只读 `design.json`（v1 + type=vetta-design）与 `.snapshots` 中 `<id>-<timestamp>.png`；
 *   快照按魔数只接受 PNG / JPEG 位图（真实样本里存在 JPEG 字节的 .png 文件）。
 * - 画布读取通道绝不加载 / 执行 TSX；只有预览目标 API 会把已校验的 manifest 相对
 *   TSX 路径交给编译器，编译器再做一次 realpath / 链接校验。
 * - 单个 manifest、单个快照 / 画框源码都有大小上限，画框数量有上限；
 * - 新建设计只独占创建自己的 `.vetd` 目录，同名时绝不覆盖；
 * - 不信任 manifest 之外的 `frame.file`：只接受 manifest 中通过格式校验的相对 TSX 路径。
 */
import { randomBytes } from "node:crypto";
import { unzipSync, zipSync } from "fflate";
import { lstat, mkdir, open, opendir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DesignAnnotation, DesignDocument, DesignFrame, DesignVersionSummary, DesignViewport } from "@shared/design";
import type { Project } from "@shared/protocol";

/** manifest 最多 2 MB；正常设计文档在几十 KB 量级。 */
export const MAX_DESIGN_MANIFEST_BYTES = 2 * 1024 * 1024;
/** 单张快照最多 8 MB，与文档图片上限保持一致。 */
export const MAX_DESIGN_SNAPSHOT_BYTES = 8 * 1024 * 1024;
/** 一份设计最多 500 个画框，超过即视为坏文档。 */
export const MAX_DESIGN_FRAMES = 500;
/** 单个画框源码上限；预览编译器读取同一上限。 */
export const MAX_DESIGN_FRAME_SOURCE_BYTES = 4 * 1024 * 1024;
/** 新建设计名（含 .vetd 后缀）的合理长度上限。 */
const MAX_NEW_DESIGN_NAME = 120;
/** 新建设计的默认画框。 */
const STARTER_FRAME_ID = "home";
const STARTER_FRAME_FILE = "frames/home.tsx";
const STARTER_WIDTH = 1440;
const STARTER_HEIGHT = 900;
/** 项目根目录与 .snapshots 目录的条目上限，避免在超大目录上做无界扫描。 */
const MAX_DESIGN_ENTRIES = 10_000;
const MAX_SNAPSHOT_ENTRIES = 5_000;
/** 画布坐标 / 尺寸 / 缩放的合理边界，拒绝 NaN、Infinity 与离谱数值。 */
const MAX_COORDINATE = 10_000_000;
const MAX_FRAME_SIZE = 1_000_000;
const MAX_ZOOM = 16;
const DEFAULT_FRAME_RADIUS = 12;
const MAX_FRAME_TITLE = 512;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);

/**
 * 快照文件名固定是 `.png`，但真实样本里的字节是 JPEG（见报告）。
 * 这里按魔数只接受 PNG / JPEG 两种位图，其它内容（尤其 SVG / 任意文本）一律拒绝。
 */
function snapshotMime(buffer: Buffer): "image/png" | "image/jpeg" | null {
	if (buffer.length >= 16 && buffer.subarray(0, 8).equals(PNG_SIGNATURE) && buffer.toString("latin1", 12, 16) === "IHDR") {
		return "image/png";
	}
	if (buffer.length >= 4 && buffer.subarray(0, 3).equals(JPEG_SIGNATURE)) return "image/jpeg";
	return null;
}

/** 目录 / 画框 id：必须非空、以字母数字或下划线开头，不允许路径分隔符与控制字符。 */
const ID_PATTERN = /^[\p{L}\p{N}_][\p{L}\p{N}._-]{0,127}$/u;
/** 快照文件名：`<id>-<timestamp>.png` */
const SNAPSHOT_PATTERN = /^[\p{L}\p{N}_][\p{L}\p{N}._-]{0,198}-\d{1,15}\.png$/u;

interface ProjectLookup {
	findById(id: string): Promise<Project | undefined>;
}

function assertRootPath(root: unknown): string {
	if (typeof root !== "string" || !root.trim()) throw new Error("项目路径为空");
	if (!isAbsolute(root)) throw new Error("项目路径必须是绝对路径");
	return resolve(root);
}

function assertProjectId(projectId: unknown): string {
	if (typeof projectId !== "string" || !projectId.trim() || projectId.length > 256) {
		throw new Error("项目 ID 无效");
	}
	return projectId;
}

function validDesignName(name: string): boolean {
	return name.length <= 255 && name.endsWith(".vetd") && Boolean(name.slice(0, -5).trim())
		&& !/[<>:"/\\|?*\u0000-\u001f]/.test(name)
		&& !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\s*\./i.test(name);
}

function assertDesignName(name: unknown): string {
	if (typeof name !== "string" || !validDesignName(name)) throw new Error("设计目录名称无效（必须是一级 .vetd 目录名）");
	return name;
}

function assertFrameId(frameId: unknown): string {
	if (typeof frameId !== "string") throw new Error("画框 ID 无效");
	const id = frameId.trim();
	if (!ID_PATTERN.test(id)) throw new Error("画框 ID 无效");
	return id;
}

function assertSnapshotName(snapshot: unknown): string {
	if (typeof snapshot !== "string" || snapshot.length > 255) throw new Error("快照名称无效");
	if (snapshot.startsWith(".") || !SNAPSHOT_PATTERN.test(snapshot)) throw new Error("快照名称无效");
	const dash = snapshot.lastIndexOf("-");
	if (!ID_PATTERN.test(snapshot.slice(0, dash))) throw new Error("快照名称无效");
	return snapshot;
}

/** Windows 上路径大小写不敏感。 */
function sameResolvedPath(a: string, b: string): boolean {
	const norm = (p: string) => p.replace(/[\\/]+$/, "");
	return process.platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/** target 是否位于 root 之内（含 root 自身），只做路径语义，不做 realpath。 */
function isInside(root: string, target: string): boolean {
	const rel = relative(root, target);
	if (!rel) return true;
	if (isAbsolute(rel)) return false;
	return rel.split(sep)[0] !== "..";
}

/**
 * 根据已登记项目 ID 找到本地项目根。
 * 未登记或 SSH 项目在任何项目文件读取之前抛出。
 */
export async function designProjectRoot(projects: ProjectLookup, projectId: unknown): Promise<string> {
	const id = assertProjectId(projectId);
	const project = await projects.findById(id);
	if (!project) throw new Error("项目未登记，无法读取设计文档");
	if (project.hostId) throw new Error("远程项目暂不支持读取设计画布");
	return assertRootPath(project.path);
}

async function resolveProjectRoot(root: unknown): Promise<string> {
	const abs = assertRootPath(root);
	let real: string;
	try {
		real = await realpath(abs);
	} catch {
		throw new Error("项目目录不存在或无法访问");
	}
	const info = await lstat(real);
	if (!info.isDirectory()) throw new Error("项目路径不是目录");
	return real;
}

/**
 * 打开 `<root>/<name>.vetd` 并确认它确实是项目根内的真实目录。
 * 符号链接 / Windows junction 一律拒绝：清单列表也只会给出真实目录。
 */
async function resolveDesignDir(root: unknown, name: unknown): Promise<string> {
	const designName = assertDesignName(name);
	const rootReal = await resolveProjectRoot(root);
	const abs = join(rootReal, designName);
	if (!isInside(rootReal, abs)) throw new Error(`设计目录不在项目目录内：${designName}`);
	let entry;
	try {
		entry = await lstat(abs);
	} catch {
		throw new Error(`设计目录不存在：${designName}`);
	}
	if (entry.isSymbolicLink()) throw new Error(`设计目录不能是符号链接或联接：${designName}`);
	if (!entry.isDirectory()) throw new Error(`不是设计目录：${designName}`);
	const dirReal = await realpath(abs);
	if (!isInside(rootReal, dirReal) || !sameResolvedPath(dirReal, abs)) {
		throw new Error(`设计目录不在项目目录内：${designName}`);
	}
	return dirReal;
}

async function* boundedDir(path: string, max: number, label: string) {
	let count = 0;
	for await (const entry of await opendir(path)) {
		if (++count > max) throw new Error(`${label}条目过多，已拒绝读取`);
		yield entry;
	}
}

/** 列出项目根一级的真实 `.vetd` 目录名（不含符号链接 / 联接、文件或更深层目录）。 */
export async function listDesignDocuments(root: unknown): Promise<string[]> {
	const rootReal = await resolveProjectRoot(root);
	const names: string[] = [];
	for await (const dirent of boundedDir(rootReal, MAX_DESIGN_ENTRIES, "项目根目录")) {
		const name = dirent.name;
		if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
		if (!validDesignName(name)) continue;
		const abs = join(rootReal, name);
		try {
			const info = await lstat(abs);
			if (!info.isDirectory() || info.isSymbolicLink()) continue;
			const real = await realpath(abs);
			if (!isInside(rootReal, real) || !sameResolvedPath(real, abs)) continue;
		} catch {
			continue;
		}
		names.push(name);
	}
	return names.sort((a, b) => a.localeCompare(b));
}

/** 打开并读取一个有界普通文件；拒绝链接、越界以及读取期间增长的文件。 */
async function readBoundedRegularFile(dirReal: string, name: string, maxBytes: number): Promise<Buffer> {
	const abs = join(dirReal, name);
	let entry;
	try {
		entry = await lstat(abs);
	} catch {
		throw new Error(`文件不存在：${name}`);
	}
	if (entry.isSymbolicLink()) throw new Error(`${name} 不能是符号链接`);
	if (!entry.isFile()) throw new Error(`${name} 不是普通文件`);
	if (entry.size > maxBytes) throw new Error(`${name} 超过大小上限`);
	const real = await realpath(abs);
	if (!isInside(dirReal, real) || !sameResolvedPath(real, abs)) throw new Error(`${name} 不在设计目录内`);
	const handle = await open(real, "r");
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new Error(`${name} 不是普通文件`);
		if (info.size > maxBytes) throw new Error(`${name} 超过大小上限`);
		const buffer = Buffer.alloc(Math.min(info.size + 1, maxBytes + 1));
		let size = 0;
		while (size < buffer.length) {
			const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
			if (!bytesRead) break;
			size += bytesRead;
		}
		if (size > info.size) throw new Error(`${name} 在读取期间已变化，请重试`);
		return buffer.subarray(0, size);
	} finally {
		await handle.close();
	}
}

/** `.snapshots` 必须是设计目录内的真实子目录；不存在或越界时返回 null。 */
async function resolveSnapshotsDir(dirReal: string): Promise<string | null> {
	const abs = join(dirReal, ".snapshots");
	try {
		const entry = await lstat(abs);
		if (entry.isSymbolicLink() || !entry.isDirectory()) return null;
		const real = await realpath(abs);
		if (!isInside(dirReal, real) || !sameResolvedPath(real, abs)) return null;
		return real;
	} catch {
		return null;
	}
}

/** 列出可用于快照匹配的文件名；目录缺失 / 链接 / 越界一律视为没有快照。 */
async function indexSnapshots(snapshotDir: string): Promise<Map<string, { name: string; timestamp: number }>> {
	const latest = new Map<string, { name: string; timestamp: number }>();
	for await (const entry of boundedDir(snapshotDir, MAX_SNAPSHOT_ENTRIES, "快照目录")) {
		const { name } = entry;
		if (!entry.isFile() || entry.isSymbolicLink() || !SNAPSHOT_PATTERN.test(name)) continue;
		// 用最后一个连字符，避免把 `x-100-5.png` 当成 `x` 的快照。
		const dash = name.lastIndexOf("-");
		const id = name.slice(0, dash);
		const timestamp = Number(name.slice(dash + 1, -4));
		const previous = latest.get(id);
		if (!previous || timestamp > previous.timestamp || (timestamp === previous.timestamp && name > previous.name)) {
			latest.set(id, { name, timestamp });
		}
	}
	return latest;
}

/** 快照必须是 `.snapshots` 内、大小有界且魔数为 PNG / JPEG 的普通文件。 */
async function isUsableSnapshot(snapshotDir: string, name: string): Promise<boolean> {
	try {
		const abs = join(snapshotDir, name);
		const entry = await lstat(abs);
		if (entry.isSymbolicLink() || !entry.isFile()) return false;
		if (entry.size < 16 || entry.size > MAX_DESIGN_SNAPSHOT_BYTES) return false;
		const real = await realpath(abs);
		if (!isInside(snapshotDir, real) || !sameResolvedPath(real, abs)) return false;
		const handle = await open(real, "r");
		try {
			const header = Buffer.alloc(16);
			const { bytesRead } = await handle.read(header, 0, header.length, 0);
			return snapshotMime(header.subarray(0, bytesRead)) !== null;
		} finally {
			await handle.close();
		}
	} catch {
		return false;
	}
}

function boundedNumber(value: unknown, min: number, max: number): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	if (value < min || value > max) return null;
	return value;
}

function parseViewport(value: unknown): DesignViewport | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const canvas = value as Record<string, unknown>;
	const x = boundedNumber(canvas.x, -MAX_COORDINATE, MAX_COORDINATE);
	const y = boundedNumber(canvas.y, -MAX_COORDINATE, MAX_COORDINATE);
	const zoom = boundedNumber(canvas.zoom, 0.0001, MAX_ZOOM);
	if (x === null || y === null || zoom === null) return null;
	return { x, y, zoom };
}

/** 只校验 `frame.file` 的格式，绝不据此读文件；格式可疑的整帧跳过。 */
function isSafeFrameFile(value: unknown): value is string {
	if (typeof value !== "string" || !value || value.length > 512) return false;
	if (!value.endsWith(".tsx")) return false;
	if (/[\u0000-\u001f\\]/.test(value)) return false;
	if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return false;
	return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** 预览目标额外拒绝隐藏目录、依赖目录与生成目录，避免把外部/链接内容带进来。 */
const FORBIDDEN_FRAME_SEGMENTS = new Set(["node_modules", ".history", ".snapshots", ".vetd-build", ".git"]);
function isPermittedFrameFile(file: string): boolean {
	if (!isSafeFrameFile(file)) return false;
	// `?` / `#` / `%` / `:` 会被导入器当成查询、片段或驱动器语义，预览目标一律拒绝。
	if (/[?#%:]/.test(file)) return false;
	for (const segment of file.split("/")) {
		if (segment.startsWith(".")) return false;
		if (FORBIDDEN_FRAME_SEGMENTS.has(segment)) return false;
	}
	return true;
}

function parseFrame(value: unknown): { frame: DesignFrame; file: string | null } | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	if (typeof raw.id !== "string") return null;
	const id = raw.id.trim();
	if (!ID_PATTERN.test(id)) return null;
	const x = boundedNumber(raw.x, -MAX_COORDINATE, MAX_COORDINATE);
	const y = boundedNumber(raw.y, -MAX_COORDINATE, MAX_COORDINATE);
	const width = boundedNumber(raw.width, 0.0001, MAX_FRAME_SIZE);
	const height = boundedNumber(raw.height, 0.0001, MAX_FRAME_SIZE);
	if (x === null || y === null || width === null || height === null) return null;
	let file: string | null = null;
	if (raw.file !== undefined) {
		if (!isSafeFrameFile(raw.file)) return null;
		file = raw.file;
	}
	const title = typeof raw.title === "string" ? raw.title.trim().slice(0, MAX_FRAME_TITLE) : "";
	const rawRadius = boundedNumber(raw.radius, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
	const radius = Math.max(0, Math.min(rawRadius ?? DEFAULT_FRAME_RADIUS, Math.min(width, height) / 2));
	return { frame: { id, title: title || id, x, y, width, height, radius, snapshot: null }, file };
}

function parseManifest(text: string): {
	viewport: DesignViewport | null;
	frames: DesignFrame[];
	frameFiles: Map<string, string | null>;
} {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error("design.json 不是有效的 JSON");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("design.json 顶层必须是对象");
	const manifest = parsed as Record<string, unknown>;
	if (manifest.version !== 1) throw new Error("不支持的 design.json 版本（仅支持 version 1）");
	if (manifest.type !== "vetta-design") throw new Error("不是 vetta-design 设计文档");
	if (!Array.isArray(manifest.frames)) throw new Error("design.json 缺少 frames 数组");
	if (manifest.frames.length > MAX_DESIGN_FRAMES) {
		throw new Error(`画框数量超过上限（最多 ${MAX_DESIGN_FRAMES}）`);
	}
	const frames: DesignFrame[] = [];
	const frameFiles = new Map<string, string | null>();
	const seen = new Set<string>();
	for (const item of manifest.frames) {
		const parsedFrame = parseFrame(item);
		// 坏画框与重复 id 只跳过该项，不让整份文档不可用；重复时保留第一个。
		if (!parsedFrame || seen.has(parsedFrame.frame.id)) continue;
		seen.add(parsedFrame.frame.id);
		frames.push(parsedFrame.frame);
		frameFiles.set(parsedFrame.frame.id, parsedFrame.file);
	}
	return { viewport: parseViewport(manifest.canvas), frames, frameFiles };
}

/** 读取并解析 `<root>/<name>.vetd` 的只读画布。 */
export async function readDesignDocument(root: unknown, name: unknown): Promise<DesignDocument> {
	const dirReal = await resolveDesignDir(root, name);
	const manifest = await readBoundedRegularFile(dirReal, "design.json", MAX_DESIGN_MANIFEST_BYTES);
	const { viewport, frames } = parseManifest(manifest.toString("utf8"));
	// 快照目录异常不应让画框整体不可读；失败时按「没有快照」处理。
	const snapshotDir = await resolveSnapshotsDir(dirReal);
	const snapshots = snapshotDir ? await indexSnapshots(snapshotDir).catch(() => null) : null;
	if (snapshotDir && snapshots) for (const frame of frames) {
		const snapshot = snapshots.get(frame.id)?.name;
		if (snapshot && (await isUsableSnapshot(snapshotDir, snapshot))) frame.snapshot = snapshot;
	}
	return { viewport, frames };
}

/** 本地设计画框的预览目标（`file` 是 manifest 中已校验的相对 TSX 路径）。 */
export interface DesignFrameTargetFrame {
	id: string;
	file: string;
	title: string;
	width: number;
	height: number;
}

export interface DesignFrameTarget {
	/** 设计目录的真实绝对路径 */
	directory: string;
	frame: DesignFrameTargetFrame;
}

/** 兼容别名：强调这是「本地、可编译」的目标，不是公开的只读 DesignFrame。 */
export type DesignLocalFrameTarget = DesignFrameTarget;

/**
 * 从**已校验的 manifest** 中取出一个画框的本地预览目标。
 * 不扫描 `.snapshots`，也不信任 manifest 以外的路径；只匹配 manifest 里通过
 * `isSafeFrameFile` 校验的 `<frames...>.tsx` 相对路径。文件存在时必须是不在链接链上的
 * 真实普通文件；文件缺失时仍返回目标路径，方便父会话先构造 AI 上下文，编译时再报
 * 可操作的「找不到文件」错误。
 */
export async function readDesignFrameTarget(root: unknown, name: unknown, frameId: unknown): Promise<DesignFrameTarget> {
	const dirReal = await resolveDesignDir(root, name);
	const id = assertFrameId(frameId);
	const manifest = await readBoundedRegularFile(dirReal, "design.json", MAX_DESIGN_MANIFEST_BYTES);
	const { frames, frameFiles } = parseManifest(manifest.toString("utf8"));
	const frame = frames.find((item) => item.id === id);
	if (!frame) throw new Error(`画框不存在：${id}`);
	const file = frameFiles.get(id) ?? null;
	if (!file) throw new Error(`画框 ${id} 没有可渲染的 TSX 文件`);
	if (!isPermittedFrameFile(file)) throw new Error(`画框 ${id} 的 TSX 文件路径不被允许：${file}`);
	const abs = join(dirReal, ...file.split("/"));
	let entry;
	try {
		entry = await lstat(abs);
	} catch {
		entry = null;
	}
	if (entry) {
		if (entry.isSymbolicLink()) throw new Error(`画框源文件不能是符号链接：${file}`);
		if (!entry.isFile()) throw new Error(`画框源文件不是普通文件：${file}`);
		if (entry.size > MAX_DESIGN_FRAME_SOURCE_BYTES) throw new Error(`画框源文件超过大小上限：${file}`);
		const real = await realpath(abs);
		if (!isInside(dirReal, real) || !sameResolvedPath(real, abs)) {
			throw new Error(`画框源文件不在设计目录内：${file}`);
		}
	}
	return {
		directory: dirReal,
		frame: { id: frame.id, file, title: frame.title, width: frame.width, height: frame.height },
	};
}

/**
 * 列出可从 manifest 解析到本地真实源文件的全部画框（用于交互模式跨画框路由）。
 * 不可用 / 缺文件 / 链接 / 越界的画框只跳过自身，不阻断其它画框；所有校验与
 * readDesignFrameTarget 保持一致。
 */
export async function readDesignPreviewFrames(root: unknown, name: unknown): Promise<DesignFrameTargetFrame[]> {
	const dirReal = await resolveDesignDir(root, name);
	const manifest = await readBoundedRegularFile(dirReal, "design.json", MAX_DESIGN_MANIFEST_BYTES);
	const { frames, frameFiles } = parseManifest(manifest.toString("utf8"));
	const result: DesignFrameTargetFrame[] = [];
	for (const frame of frames) {
		const file = frameFiles.get(frame.id) ?? null;
		if (!file || !isPermittedFrameFile(file)) continue;
		const abs = join(dirReal, ...file.split("/"));
		try {
			const entry = await lstat(abs);
			if (entry.isSymbolicLink() || !entry.isFile() || entry.size > MAX_DESIGN_FRAME_SOURCE_BYTES) continue;
			const real = await realpath(abs);
			if (!isInside(dirReal, real) || !sameResolvedPath(real, abs)) continue;
		} catch { continue; }
		result.push({ id: frame.id, file, title: frame.title, width: frame.width, height: frame.height });
	}
	return result;
}

function isErrnoCode(error: unknown, code: string): boolean {
	return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === code);
}

function designNameInput(input: unknown): unknown {
	if (typeof input === "string") return input;
	if (input && typeof input === "object" && !Array.isArray(input)) return (input as Record<string, unknown>).name;
	return input;
}

/** 规范化用户输入：补 `.vetd`、折叠空白，并拒绝遍历 / 设备名 / 非法字符。 */
function normalizeNewDesignName(input: unknown): string {
	const value = designNameInput(input);
	if (typeof value !== "string") throw new Error("请输入设计名称");
	let text = value.normalize("NFC");
	if (/[\u0000-\u001f\u007f]/.test(text)) throw new Error("设计名称不能包含控制字符");
	if (/[<>:"/\\|?*]/.test(text)) throw new Error("设计名称不能包含 < > : \" / \\ | ? * 等字符");
	text = text.trim().replace(/\s+/g, " ");
	if (!text) throw new Error("设计名称不能为空");
	if (/\.vetd$/i.test(text)) text = text.slice(0, -5);
	const stem = text.trim();
	if (!stem) throw new Error("设计名称不能为空");
	if (stem === "." || stem === ".." || stem.includes("..")) throw new Error("设计名称不能包含 .. 路径片段");
	if (stem.startsWith(".") || stem.endsWith(".")) throw new Error("设计名称不能以点开头或结尾");
	if (/^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i.test(stem)) {
		throw new Error("设计名称不能使用 Windows 设备名");
	}
	const name = `${stem}.vetd`;
	if (name.length > MAX_NEW_DESIGN_NAME) throw new Error(`设计名称过长（最多 ${MAX_NEW_DESIGN_NAME} 个字符，含 .vetd）`);
	if (!validDesignName(name)) throw new Error("设计名称无效（必须是一级 .vetd 目录名）");
	return name;
}

const STARTER_FRAME_SOURCE = `export const frame = { width: 1440, height: 900, title: "开始页" };

const tips = [
	{ label: "编辑画框", text: "修改 frames/home.tsx 的文案与布局，预览会重新编译并刷新。" },
	{ label: "添加画框", text: "在 design.json 的 frames 中追加一项，就能在画布上摆放新的页面。" },
	{ label: "建立样式", text: "在根目录新建 theme.css，用 @theme 定义颜色、字体与品牌样式。" },
];

export default function HomeFrame() {
	return (
		<div className="min-h-screen bg-slate-50 text-slate-900 antialiased">
			<div className="mx-auto flex min-h-screen max-w-6xl flex-col justify-center gap-10 px-12 py-16">
				<header className="flex items-center gap-3 text-sm text-slate-500">
					<span className="inline-flex size-9 items-center justify-center rounded-xl bg-blue-600 text-base font-semibold text-white shadow-sm">F</span>
					<span>FloWork 设计画布</span>
					<span className="ml-auto rounded-full border border-slate-200 bg-white px-3 py-1 text-xs">本地 React 画框</span>
				</header>
				<div className="grid gap-6 lg:grid-cols-[1.3fr_0.7fr]">
					<section className="rounded-3xl border border-slate-200 bg-white p-10 shadow-sm">
						<p className="text-xs font-medium tracking-[0.18em] text-blue-600">你好，欢迎回来</p>
						<h1 className="mt-4 text-4xl font-semibold tracking-tight text-slate-900">从这里开始你的第一张设计稿。</h1>
						<p className="mt-4 max-w-2xl text-base leading-relaxed text-slate-600">
							这是一个可以直接编辑的 React 画框。修改{" "}
							<code className="rounded bg-slate-100 px-1.5 py-0.5 text-[13px] text-slate-700">frames/home.tsx</code>
							{" "}里的文字和布局，右侧预览会重新编译。
						</p>
						<div className="mt-8 flex flex-wrap gap-3">
							<button className="rounded-full bg-blue-600 px-5 py-2.5 text-sm font-medium text-white shadow-sm">开始编辑</button>
							<button className="rounded-full border border-slate-200 bg-white px-5 py-2.5 text-sm font-medium text-slate-700">查看示例</button>
						</div>
						<div className="mt-10 grid gap-3 sm:grid-cols-3">
							<div className="rounded-2xl bg-slate-50 p-4">
								<p className="text-xs text-slate-500">画框尺寸</p>
								<p className="mt-1 text-lg font-semibold">1440 × 900</p>
							</div>
							<div className="rounded-2xl bg-slate-50 p-4">
								<p className="text-xs text-slate-500">样式方案</p>
								<p className="mt-1 text-lg font-semibold">Tailwind CSS</p>
							</div>
							<div className="rounded-2xl bg-slate-50 p-4">
								<p className="text-xs text-slate-500">运行方式</p>
								<p className="mt-1 text-lg font-semibold">离线编译</p>
							</div>
						</div>
					</section>
					<aside className="flex flex-col gap-4">
						{tips.map((tip) => (
							<article key={tip.label} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
								<h2 className="text-sm font-semibold text-slate-900">{tip.label}</h2>
								<p className="mt-2 text-sm leading-relaxed text-slate-600">{tip.text}</p>
							</article>
						))}
					</aside>
				</div>
				<footer className="flex items-center justify-between text-xs text-slate-400">
					<span>提示：所有内容都保存在本地 .vetd 目录中。</span>
					<span>FloWork Design</span>
				</footer>
			</div>
		</div>
	);
}
`;

async function cleanupNewDesignDir(rootReal: string, dirAbs: string): Promise<void> {
	try {
		const real = await realpath(dirAbs);
		if (isInside(rootReal, real) && sameResolvedPath(real, dirAbs)) await rm(real, { recursive: true, force: true });
	} catch {
		// 清理失败不覆盖原始错误；用户仍能看到创建失败的原因。
	}
}

/**
 * 在项目根目录独占创建一个可用的 `.vetd` 设计：`design.json`、`frames/home.tsx`。
 * 同名目录已存在时绝不覆盖，只返回友好错误。
 */
export async function createDesignDocument(root: unknown, input: unknown, template?: { frameSource: string; themeCss: string; designMd: string; attribution: string }): Promise<{ name: string; frameId: string }> {
	const rootReal = await resolveProjectRoot(root);
	const name = normalizeNewDesignName(input);
	const dirAbs = join(rootReal, name);
	if (!isInside(rootReal, dirAbs) || relative(rootReal, dirAbs).split(sep).includes("..")) {
		throw new Error(`设计目录不在项目目录内：${name}`);
	}
	try {
		await mkdir(dirAbs);
	} catch (error) {
		if (isErrnoCode(error, "EEXIST")) throw new Error(`设计已存在，请换一个名称：${name}`);
		if (isErrnoCode(error, "EACCES") || isErrnoCode(error, "EPERM")) {
			throw new Error(`无法在项目目录中创建设计（权限不足）：${name}`);
		}
		throw error;
	}

	let dirReal: string;
	try {
		dirReal = await realpath(dirAbs);
		if (!isInside(rootReal, dirReal) || !sameResolvedPath(dirReal, dirAbs)) {
			throw new Error(`设计目录路径校验失败：${name}`);
		}
		await mkdir(join(dirReal, "frames"));
		const manifest = {
			version: 1,
			type: "vetta-design",
			canvas: { x: 0, y: 0, zoom: 1 },
			frames: [{
				id: STARTER_FRAME_ID,
				file: STARTER_FRAME_FILE,
				x: 0,
				y: 0,
				width: STARTER_WIDTH,
				height: STARTER_HEIGHT,
				title: template ? "风格起始页" : "开始页",
				radius: 12,
			}],
		};
		await writeFile(join(dirReal, "design.json"), `${JSON.stringify(manifest, null, "\t")}\n`, { encoding: "utf8", flag: "wx" });
		await writeFile(join(dirReal, "frames", "home.tsx"), template?.frameSource ?? STARTER_FRAME_SOURCE, { encoding: "utf8", flag: "wx" });
		if (template) {
			for (const [file, text] of [["theme.css", template.themeCss], ["DESIGN.md", template.designMd], ["TEMPLATE-LICENSE.txt", template.attribution]] as const) {
				await writeFile(join(dirReal, file), text, { encoding: "utf8", flag: "wx" });
			}
		}
		// 复用只读通道的 manifest / 路径 / 链接校验，确认刚写出的设计真实可用。
		const target = await readDesignFrameTarget(rootReal, name, STARTER_FRAME_ID);
		return { name, frameId: target.frame.id };
	} catch (error) {
		await cleanupNewDesignDir(rootReal, dirAbs);
		throw error;
	}
}

export interface DesignSystemTemplate {
	id: string;
	name: string;
	/** 已带 system frontmatter 的完整 DESIGN.md */
	designMd: string;
	themeCss: string;
}

const SYSTEM_BACKUP_DIR = ".snapshots/design-system-backup";
const SYSTEM_BACKUP_SCOPES = ["theme.css", "DESIGN.md", "frames", "components"] as const;
const MAX_SYSTEM_BACKUP_FILES = 500;
const MAX_SYSTEM_BACKUP_BYTES = 64 * 1024 * 1024;
const MAX_DESIGN_MD_BYTES = 2 * 1024 * 1024;

function designSystemBackupPath(dirReal: string): string {
	return join(dirReal, ".snapshots", "design-system-backup");
}

function isMissingFile(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function readOptionalDesignFile(dirReal: string, relPath: string, maxBytes: number): Promise<Buffer | null> {
	try {
		await lstat(join(dirReal, ...relPath.split("/")));
		return await readBoundedRegularFile(dirReal, relPath, maxBytes);
	} catch (error) {
		if (isMissingFile(error) || (error instanceof Error && error.message.startsWith("文件不存在"))) return null;
		throw error;
	}
}

export function designMdTemplateId(raw: string): string | null {
	const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
	if (!match) return null;
	const system = /(?:^|\n)system:\s*([^\r\n]+)/.exec(match[1] ?? "");
	const value = system?.[1]?.trim();
	return value && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value) ? value : null;
}

async function readDesignMdTemplateId(dirReal: string): Promise<string | null> {
	const raw = await readOptionalDesignFile(dirReal, "DESIGN.md", MAX_DESIGN_MD_BYTES);
	return raw ? designMdTemplateId(raw.toString("utf8")) : null;
}

async function listSystemScopedFiles(baseDir: string): Promise<string[]> {
	const files: string[] = [];
	let bytes = 0;
	const visit = async (relPath: string): Promise<void> => {
		const abs = join(baseDir, ...relPath.split("/"));
		let entry;
		try {
			entry = await lstat(abs);
		} catch (error) {
			if (isMissingFile(error)) return;
			throw error;
		}
		if (entry.isSymbolicLink()) throw new Error(`设计目录内的文件不能是符号链接：${relPath}`);
		if (entry.isDirectory()) {
			for await (const child of await opendir(abs)) {
				await visit(`${relPath}/${child.name}`);
			}
			return;
		}
		if (!entry.isFile()) throw new Error(`设计目录内包含不支持的文件：${relPath}`);
		if (files.length >= MAX_SYSTEM_BACKUP_FILES) throw new Error("设计目录文件过多，无法应用设计体系");
		if (entry.size > MAX_SYSTEM_BACKUP_BYTES || (bytes += entry.size) > MAX_SYSTEM_BACKUP_BYTES) {
			throw new Error("设计源码体积过大，无法应用设计体系");
		}
		files.push(relPath);
	};
	for (const scope of SYSTEM_BACKUP_SCOPES) await visit(scope);
	return files;
}

async function ensureSystemBackupDir(dirReal: string): Promise<string> {
	const snapshots = join(dirReal, ".snapshots");
	let entry;
	try {
		entry = await lstat(snapshots);
	} catch (error) {
		if (!isMissingFile(error)) throw error;
	}
	if (entry) {
		if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error(".snapshots 必须是设计目录内的真实目录");
		const real = await realpath(snapshots);
		if (!isInside(dirReal, real) || !sameResolvedPath(real, snapshots)) throw new Error(".snapshots 不在设计目录内");
	}
	const backup = designSystemBackupPath(dirReal);
	let backupEntry;
	try {
		backupEntry = await lstat(backup);
	} catch (error) {
		if (!isMissingFile(error)) throw error;
	}
	if (backupEntry) {
		if (backupEntry.isSymbolicLink() || !backupEntry.isDirectory()) throw new Error("设计体系备份路径无效");
		await rm(backup, { recursive: true, force: true });
	}
	await mkdir(snapshots, { recursive: true });
	await mkdir(backup, { recursive: true });
	const real = await realpath(backup);
	if (!isInside(dirReal, real) || !sameResolvedPath(real, backup)) throw new Error("设计体系备份目录无效");
	return backup;
}

async function backupDesignSystemFiles(dirReal: string): Promise<string[]> {
	const files = await listSystemScopedFiles(dirReal);
	const backup = await ensureSystemBackupDir(dirReal);
	for (const relPath of files) {
		const bytes = await readBoundedRegularFile(dirReal, relPath, MAX_SYSTEM_BACKUP_BYTES);
		const target = join(backup, ...relPath.split("/"));
		await mkdir(join(target, ".."), { recursive: true });
		await writeFile(target, bytes);
	}
	return files;
}

async function hasSystemBackup(dirReal: string): Promise<boolean> {
	const backup = designSystemBackupPath(dirReal);
	try {
		const entry = await lstat(backup);
		if (entry.isSymbolicLink() || !entry.isDirectory()) return false;
		const real = await realpath(backup);
		if (!isInside(dirReal, real) || !sameResolvedPath(real, backup)) return false;
		return (await listSystemScopedFiles(backup)).length > 0;
	} catch {
		return false;
	}
}

function buildRestylePrompt(template: Pick<DesignSystemTemplate, "name" | "id">, frames: readonly DesignFrame[]): string {
	const list = frames.map((frame) => `${frame.id}（${frame.title}）`).join("、");
	return [
		`请将当前设计稿整体重设为「${template.name}」设计体系（${template.id}）。设计规范已写入 DESIGN.md（先 Read 它），主题 token 在 theme.css，应用前的备份已保存。`,
		"",
		"要求：",
		"1. 按 DESIGN.md 的规范重写 theme.css，保留基础 token 名称（primary / primary-foreground / surface / surface-foreground / muted / accent / danger），体系特有的 token 只增不减。",
		`2. 按 DESIGN.md 全量重设以下 ${frames.length} 个画框（允许调整布局、间距、圆角、阴影、字重等视觉层，但保留每个页面的信息与功能结构）：${list}。`,
		"3. 修改完成后通过设计画布的实时预览核对溢出、对齐与对比度问题。",
		"",
		"不要修改正在运行的产品源码；只改当前 .vetd 设计目录。",
	].join("\n");
}

/** 读取当前设计应用过的体系、备份与画框数量。 */
export async function getDesignSystemState(root: unknown, name: unknown): Promise<{ templateId: string | null; backupAvailable: boolean; frameCount: number }> {
	const dirReal = await resolveDesignDir(root, name);
	const doc = await readDesignDocument(root, name);
	return { templateId: await readDesignMdTemplateId(dirReal), backupAvailable: await hasSystemBackup(dirReal), frameCount: doc.frames.length };
}

/**
 * 把设计体系应用到已有设计：先完整备份 theme.css / DESIGN.md / frames / components，再写入 DESIGN.md。
 * 无画框时直接写入 theme.css；已有画框时返回 restyle 指令，由用户在会话里交给 AI 按规范重设。
 */
export async function applyDesignSystem(root: unknown, name: unknown, template: DesignSystemTemplate): Promise<{ mode: "direct" | "restyle"; frameCount: number; prompt?: string; templateId: string; backupAvailable: boolean }> {
	const dirReal = await resolveDesignDir(root, name);
	const doc = await readDesignDocument(root, name);
	const backedUp = await backupDesignSystemFiles(dirReal);
	const backupAvailable = backedUp.length > 0;
	const target = join(dirReal, "DESIGN.md");
	const existing = await lstat(target).catch((error: unknown) => {
		if (isMissingFile(error)) return null;
		throw error;
	});
	if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw new Error("DESIGN.md 不能是链接或目录");
	await writeFile(target, template.designMd, "utf8");
	if (doc.frames.length === 0) {
		const themePath = join(dirReal, "theme.css");
		const themeEntry = await lstat(themePath).catch((error: unknown) => {
			if (isMissingFile(error)) return null;
			throw error;
		});
		if (themeEntry && (themeEntry.isSymbolicLink() || !themeEntry.isFile())) throw new Error("theme.css 不能是链接或目录");
		await writeFile(themePath, template.themeCss, "utf8");
		return { mode: "direct", frameCount: 0, templateId: template.id, backupAvailable };
	}
	return { mode: "restyle", frameCount: doc.frames.length, prompt: buildRestylePrompt(template, doc.frames), templateId: template.id, backupAvailable };
}

/** 从应用前备份还原主题、规范和画框源码；备份本身保留。 */
export async function restoreDesignSystemBackup(root: unknown, name: unknown): Promise<{ templateId: string | null; backupAvailable: boolean; frameCount: number }> {
	const dirReal = await resolveDesignDir(root, name);
	const backup = designSystemBackupPath(dirReal);
	const backupEntry = await lstat(backup).catch((error: unknown) => {
		if (isMissingFile(error)) return null;
		throw error;
	});
	if (!backupEntry || backupEntry.isSymbolicLink() || !backupEntry.isDirectory()) throw new Error("没有可还原的设计体系备份");
	const backupReal = await realpath(backup);
	if (!isInside(dirReal, backupReal) || !sameResolvedPath(backupReal, backup)) throw new Error("设计体系备份路径无效");
	const backupFiles = await listSystemScopedFiles(backupReal);
	if (backupFiles.length === 0) throw new Error("没有可还原的设计体系备份");
	const existing = await listSystemScopedFiles(dirReal);
	for (const relPath of existing) await rm(join(dirReal, ...relPath.split("/")), { force: true });
	for (const scope of ["frames", "components"]) {
		const dir = join(dirReal, scope);
		if (await lstat(dir).then((entry) => entry.isDirectory() && !entry.isSymbolicLink()).catch(() => false)) {
			await rm(dir, { recursive: true, force: true });
		}
	}
	for (const relPath of backupFiles) {
		const bytes = await readBoundedRegularFile(backupReal, relPath, MAX_SYSTEM_BACKUP_BYTES);
		const target = join(dirReal, ...relPath.split("/"));
		await mkdir(join(target, ".."), { recursive: true });
		await writeFile(target, bytes);
	}
	const doc = await readDesignDocument(root, name);
	return { templateId: await readDesignMdTemplateId(dirReal), backupAvailable: await hasSystemBackup(dirReal), frameCount: doc.frames.length };
}

/** 读取一张有界快照图片并转成 data URL；只允许设计目录 `.snapshots` 内的普通文件。 */
export async function readDesignThumbnail(root: unknown, name: unknown, snapshot: unknown): Promise<{ dataUrl: string }> {
	const dirReal = await resolveDesignDir(root, name);
	const snapshotName = assertSnapshotName(snapshot);
	const snapshotDir = await resolveSnapshotsDir(dirReal);
	if (!snapshotDir) throw new Error("设计没有可用的 .snapshots 目录");
	const buffer = await readBoundedRegularFile(snapshotDir, snapshotName, MAX_DESIGN_SNAPSHOT_BYTES);
	const mime = snapshotMime(buffer);
	if (!mime) throw new Error("快照不是有效的 PNG/JPEG 图片数据");
	return { dataUrl: `data:${mime};base64,${buffer.toString("base64")}` };
}

const DESIGN_VERSIONS_DIR = ".snapshots/design-versions";
const DESIGN_VERSION_SCOPES = ["DESIGN.md", "theme.css", "design.json", "annotations.json", "frames", "components", "TEMPLATE-LICENSE.txt"] as const;
const MAX_DESIGN_VERSIONS = 20;
const MAX_VERSION_FILES = 500;
const MAX_VERSION_BYTES = 64 * 1024 * 1024;
const VERSION_ID_RE = /^v-[A-Za-z0-9_-]{4,80}$/;

async function ensureDesignVersionsRoot(dirReal: string): Promise<string> {
	const snapshots = join(dirReal, ".snapshots");
	let entry;
	try { entry = await lstat(snapshots); } catch (error) {
		if (!isMissingFile(error)) throw error;
	}
	if (entry) {
		if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error(".snapshots 必须是设计目录内的真实目录");
		const real = await realpath(snapshots);
		if (!isInside(dirReal, real) || !sameResolvedPath(real, snapshots)) throw new Error(".snapshots 不在设计目录内");
	} else {
		await mkdir(snapshots, { recursive: true });
	}
	const versions = join(snapshots, "design-versions");
	entry = await lstat(versions).catch((error: unknown) => {
		if (isMissingFile(error)) return null;
		throw error;
	});
	if (entry) {
		if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error("设计版本目录无效");
		const real = await realpath(versions);
		if (!isInside(dirReal, real) || !sameResolvedPath(real, versions)) throw new Error("设计版本目录不在设计目录内");
	} else {
		await mkdir(versions, { recursive: true });
	}
	return versions;
}

async function listDesignVersionFiles(baseDir: string): Promise<string[]> {
	const files: string[] = [];
	let bytes = 0;
	const visit = async (relPath: string): Promise<void> => {
		const abs = join(baseDir, ...relPath.split("/"));
		let entry;
		try { entry = await lstat(abs); } catch (error) {
			if (isMissingFile(error)) return;
			throw error;
		}
		if (entry.isSymbolicLink()) throw new Error(`设计目录内的文件不能是符号链接：${relPath}`);
		if (entry.isDirectory()) {
			for await (const child of await opendir(abs)) await visit(`${relPath}/${child.name}`);
			return;
		}
		if (!entry.isFile()) throw new Error(`设计目录内包含不支持的文件：${relPath}`);
		if (files.length >= MAX_VERSION_FILES) throw new Error("设计目录文件过多，无法保存版本");
		if (entry.size > MAX_VERSION_BYTES || (bytes += entry.size) > MAX_VERSION_BYTES) throw new Error("设计源码体积过大，无法保存版本");
		files.push(relPath);
	};
	for (const scope of DESIGN_VERSION_SCOPES) await visit(scope);
	return files;
}

function parseVersionMetadata(raw: string, id: string): DesignVersionSummary | null {
	try {
		const value = JSON.parse(raw) as Partial<DesignVersionSummary>;
		if (value.id !== id || typeof value.label !== "string" || typeof value.createdAt !== "number" || typeof value.fileCount !== "number") return null;
		return { id, label: value.label.slice(0, 120), createdAt: value.createdAt, fileCount: value.fileCount };
	} catch { return null; }
}

export async function listDesignVersions(root: unknown, name: unknown): Promise<DesignVersionSummary[]> {
	const dirReal = await resolveDesignDir(root, name);
	const versionsRoot = join(dirReal, DESIGN_VERSIONS_DIR);
	let entries;
	try { entries = await readdir(versionsRoot, { withFileTypes: true }); } catch (error) {
		if (isMissingFile(error)) return [];
		throw error;
	}
	const out: DesignVersionSummary[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || !VERSION_ID_RE.test(entry.name)) continue;
		const dir = join(versionsRoot, entry.name);
		try {
			const meta = parseVersionMetadata((await readBoundedRegularFile(dir, "metadata.json", 32 * 1024)).toString("utf8"), entry.name);
			if (meta) out.push(meta);
		} catch { /* 跳过损坏的版本记录 */ }
	}
	return out.sort((a, b) => b.createdAt - a.createdAt);
}

export async function saveDesignVersion(root: unknown, name: unknown, rawLabel?: unknown): Promise<{ versions: DesignVersionSummary[]; saved: DesignVersionSummary }> {
	const dirReal = await resolveDesignDir(root, name);
	const files = await listDesignVersionFiles(dirReal);
	if (files.length === 0) throw new Error("设计目录没有可保存的文件");
	const label = typeof rawLabel === "string" && rawLabel.trim() ? rawLabel.trim().slice(0, 80) : new Date().toLocaleString("zh-CN", { hour12: false });
	const versionsRoot = await ensureDesignVersionsRoot(dirReal);
	const id = `v-${Date.now()}-${randomBytes(2).toString("hex")}`;
	const target = join(versionsRoot, id);
	await mkdir(target, { recursive: true });
	for (const relPath of files) {
		const bytes = await readBoundedRegularFile(dirReal, relPath, MAX_VERSION_BYTES);
		const file = join(target, ...relPath.split("/"));
		await mkdir(join(file, ".."), { recursive: true });
		await writeFile(file, bytes);
	}
	const saved: DesignVersionSummary = { id, label, createdAt: Date.now(), fileCount: files.length };
	await writeFile(join(target, "metadata.json"), JSON.stringify(saved), "utf8");
	const versions = await listDesignVersions(root, name);
	for (const old of versions.slice(MAX_DESIGN_VERSIONS)) {
		await rm(join(versionsRoot, old.id), { recursive: true, force: true });
	}
	return { saved, versions: await listDesignVersions(root, name) };
}

export async function restoreDesignVersion(root: unknown, name: unknown, rawId: unknown): Promise<{ versions: DesignVersionSummary[]; safetyVersionId: string | null }> {
	const id = typeof rawId === "string" ? rawId : "";
	if (!VERSION_ID_RE.test(id)) throw new Error("无效的设计版本标识");
	const dirReal = await resolveDesignDir(root, name);
	const versionsRoot = join(dirReal, DESIGN_VERSIONS_DIR);
	const versionDir = join(versionsRoot, id);
	let entry;
	try { entry = await lstat(versionDir); } catch (error) {
		if (isMissingFile(error)) throw new Error("设计版本不存在");
		throw error;
	}
	if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error("设计版本目录无效");
	const real = await realpath(versionDir);
	if (!isInside(dirReal, real) || !sameResolvedPath(real, versionDir)) throw new Error("设计版本目录不在设计目录内");
	const meta = parseVersionMetadata((await readBoundedRegularFile(versionDir, "metadata.json", 32 * 1024)).toString("utf8"), id);
	if (!meta) throw new Error("设计版本记录已损坏");
	const files = await listDesignVersionFiles(versionDir);
	if (files.length === 0) throw new Error("设计版本没有可恢复的文件");
	let safetyVersionId: string | null = null;
	try { safetyVersionId = (await saveDesignVersion(root, name, "恢复前自动备份")).saved.id; } catch { /* 当前目录不可读时仍允许恢复 */ }
	const existing = await listDesignVersionFiles(dirReal);
	for (const relPath of existing) await rm(join(dirReal, ...relPath.split("/")), { force: true });
	for (const scope of ["frames", "components"]) {
		const dir = join(dirReal, scope);
		if (await lstat(dir).then((item) => item.isDirectory() && !item.isSymbolicLink()).catch(() => false)) await rm(dir, { recursive: true, force: true });
	}
	for (const relPath of files) {
		const bytes = await readBoundedRegularFile(versionDir, relPath, MAX_VERSION_BYTES);
		const target = join(dirReal, ...relPath.split("/"));
		await mkdir(join(target, ".."), { recursive: true });
		await writeFile(target, bytes);
	}
	return { versions: await listDesignVersions(root, name), safetyVersionId };
}

const ANNOTATIONS_FILE = "annotations.json";
const MAX_ANNOTATIONS = 200;
const MAX_ANNOTATION_TEXT = 2000;

async function readAnnotationsFile(dirReal: string): Promise<DesignAnnotation[]> {
	const file = join(dirReal, ANNOTATIONS_FILE);
	try {
		const entry = await lstat(file);
		if (entry.isSymbolicLink() || !entry.isFile()) throw new Error("annotations.json 不能是链接或目录");
		const raw = JSON.parse((await readBoundedRegularFile(dirReal, ANNOTATIONS_FILE, 256 * 1024)).toString("utf8")) as { annotations?: unknown };
		if (!Array.isArray(raw.annotations)) return [];
		return raw.annotations.filter((item): item is DesignAnnotation => !!item && typeof item === "object"
			&& typeof (item as DesignAnnotation).id === "string" && typeof (item as DesignAnnotation).text === "string"
			&& typeof (item as DesignAnnotation).createdAt === "number" && typeof (item as DesignAnnotation).resolved === "boolean"
			&& typeof (item as DesignAnnotation).x === "number" && typeof (item as DesignAnnotation).y === "number"
			&& ((item as DesignAnnotation).frameId === null || typeof (item as DesignAnnotation).frameId === "string")).slice(0, MAX_ANNOTATIONS);
	} catch (error) {
		if (isMissingFile(error)) return [];
		throw error;
	}
}

async function writeAnnotationsFile(dirReal: string, annotations: DesignAnnotation[]): Promise<void> {
	const file = join(dirReal, ANNOTATIONS_FILE);
	const entry = await lstat(file).catch((error: unknown) => { if (isMissingFile(error)) return null; throw error; });
	if (entry && (entry.isSymbolicLink() || !entry.isFile())) throw new Error("annotations.json 不能是链接或目录");
	await writeFile(file, `${JSON.stringify({ version: 1, annotations }, null, "\t")}\n`, "utf8");
}

function validAnnotationText(raw: unknown): string {
	if (typeof raw !== "string") throw new Error("批注内容必须是文本");
	const text = raw.trim();
	if (!text || text.length > MAX_ANNOTATION_TEXT) throw new Error("批注内容需为 1–2000 个字符");
	return text;
}

export async function listDesignAnnotations(root: unknown, name: unknown): Promise<DesignAnnotation[]> {
	return readAnnotationsFile(await resolveDesignDir(root, name));
}

export async function addDesignAnnotation(root: unknown, name: unknown, input: unknown): Promise<DesignAnnotation[]> {
	const dirReal = await resolveDesignDir(root, name);
	const raw = input && typeof input === "object" ? input as Record<string, unknown> : {};
	const text = validAnnotationText(raw.text);
	const frameId = raw.frameId === undefined || raw.frameId === null ? null : typeof raw.frameId === "string" && raw.frameId.length <= 128 ? raw.frameId : null;
	if (raw.frameId !== undefined && raw.frameId !== null && frameId === null) throw new Error("无效的画框标识");
	const x = typeof raw.x === "number" && Number.isFinite(raw.x) ? Math.max(0, Math.min(1, raw.x)) : 0.5;
	const y = typeof raw.y === "number" && Number.isFinite(raw.y) ? Math.max(0, Math.min(1, raw.y)) : 0.5;
	const annotations = await readAnnotationsFile(dirReal);
	if (annotations.length >= MAX_ANNOTATIONS) throw new Error(`设计批注最多 ${MAX_ANNOTATIONS} 条`);
	const annotation: DesignAnnotation = { id: `a-${Date.now()}-${randomBytes(2).toString("hex")}`, frameId, x, y, text, createdAt: Date.now(), resolved: false };
	annotations.push(annotation);
	await writeAnnotationsFile(dirReal, annotations);
	return annotations;
}

export async function updateDesignAnnotation(root: unknown, name: unknown, id: unknown, patch: unknown): Promise<DesignAnnotation[]> {
	const dirReal = await resolveDesignDir(root, name);
	if (typeof id !== "string" || !id) throw new Error("无效的批注标识");
	const annotations = await readAnnotationsFile(dirReal);
	const index = annotations.findIndex((item) => item.id === id);
	if (index < 0) throw new Error("批注不存在");
	const current = annotations[index];
	if (!current) throw new Error("批注不存在");
	const raw = patch && typeof patch === "object" ? patch as Record<string, unknown> : {};
	const next: DesignAnnotation = { ...current };
	if (raw.text !== undefined) next.text = validAnnotationText(raw.text);
	if (raw.resolved !== undefined) next.resolved = raw.resolved === true;
	annotations[index] = next;
	await writeAnnotationsFile(dirReal, annotations);
	return annotations;
}

export async function removeDesignAnnotation(root: unknown, name: unknown, id: unknown): Promise<DesignAnnotation[]> {
	const dirReal = await resolveDesignDir(root, name);
	if (typeof id !== "string" || !id) throw new Error("无效的批注标识");
	const annotations = await readAnnotationsFile(dirReal);
	const next = annotations.filter((item) => item.id !== id);
	if (next.length === annotations.length) throw new Error("批注不存在");
	await writeAnnotationsFile(dirReal, next);
	return next;
}

const MAX_EXPORT_BYTES = 32 * 1024 * 1024;
const EXPORT_ROOT_FILES = new Set(["design.json", "DESIGN.md", "theme.css", "annotations.json", "TEMPLATE-LICENSE.txt"]);

function validArchivePath(raw: string): string {
	if (!raw || raw.includes("\\") || raw.includes("\0") || raw.startsWith("/")) throw new Error(`压缩包包含非法路径：${raw}`);
	const parts = raw.split("/");
	if (parts.some((part) => !part || part === "." || part === "..")) throw new Error(`压缩包包含非法路径：${raw}`);
	if (parts[0] === ".snapshots" || parts[0] === "metadata.json") throw new Error(`压缩包包含不允许的文件：${raw}`);
	if (EXPORT_ROOT_FILES.has(raw)) return raw;
	if ((parts[0] === "frames" || parts[0] === "components") && parts.length >= 2) return raw;
	throw new Error(`压缩包包含不允许的文件：${raw}`);
}

/** 导出设计源码为 .vetdz（zip）分享包；不包含 .snapshots。 */
export async function exportDesignArchive(root: unknown, name: unknown): Promise<{ filename: string; bytes: number; dataBase64: string }> {
	const dirReal = await resolveDesignDir(root, name);
	const safeName = assertDesignName(name);
	const files = await listDesignVersionFiles(dirReal);
	if (!files.includes("design.json")) throw new Error("设计目录缺少 design.json，无法导出");
	const entries: Record<string, Uint8Array> = {};
	for (const relPath of files) {
		const bytes = await readBoundedRegularFile(dirReal, relPath, MAX_VERSION_BYTES);
		entries[relPath] = new Uint8Array(bytes);
	}
	const zipped = zipSync(entries, { level: 6 });
	if (zipped.length > MAX_EXPORT_BYTES) throw new Error("设计导出包超过 32 MB 上限");
	return { filename: `${safeName}.vetdz`, bytes: zipped.length, dataBase64: Buffer.from(zipped).toString("base64") };
}

/** 导入 .vetdz 分享包：校验路径/大小后独占创建目标设计，不覆盖同名设计。 */
export async function importDesignArchive(root: unknown, inputName: unknown, rawBase64: unknown): Promise<{ name: string; frameId: string }> {
	const rootReal = await resolveProjectRoot(root);
	const name = normalizeNewDesignName(inputName);
	if (typeof rawBase64 !== "string" || !rawBase64) throw new Error("缺少导入文件内容");
	let compressed: Buffer;
	try { compressed = Buffer.from(rawBase64, "base64"); } catch { throw new Error("导入文件不是有效的 .vetdz 压缩包"); }
	if (compressed.length === 0 || compressed.length > MAX_EXPORT_BYTES) throw new Error("导入包为空或超过 32 MB 上限");
	let total = 0;
	let count = 0;
	let extracted: Record<string, Uint8Array>;
	try {
		extracted = unzipSync(new Uint8Array(compressed), {
			filter: (file) => {
				if (file.name.endsWith("/")) return false;
				const safePath = validArchivePath(file.name);
				count += 1;
				if (count > MAX_VERSION_FILES) throw new Error("压缩包文件过多");
				if (file.originalSize > MAX_VERSION_BYTES || (total += file.originalSize) > MAX_VERSION_BYTES) throw new Error("压缩包解压后体积超过 64 MB 上限");
				return safePath.length > 0;
			},
		});
	} catch (error) {
		if (error instanceof Error && /压缩包|上限/.test(error.message)) throw error;
		throw new Error("导入文件不是有效的 .vetdz 压缩包");
	}
	if (!extracted["design.json"]) throw new Error("导入包缺少 design.json");
	for (const relPath of Object.keys(extracted)) validArchivePath(relPath);
	const dirAbs = join(rootReal, name);
	if (!isInside(rootReal, dirAbs) || relative(rootReal, dirAbs).split(sep).includes("..")) throw new Error(`设计目录不在项目目录内：${name}`);
	try { await mkdir(dirAbs); } catch (error) {
		if (isErrnoCode(error, "EEXIST")) throw new Error(`设计已存在，请换一个名称：${name}`);
		throw error;
	}
	let dirReal: string;
	try {
		dirReal = await realpath(dirAbs);
		if (!isInside(rootReal, dirReal) || !sameResolvedPath(dirReal, dirAbs)) throw new Error(`设计目录路径校验失败：${name}`);
		for (const [relPath, data] of Object.entries(extracted)) {
			const target = join(dirReal, ...relPath.split("/"));
			if (!isInside(dirReal, target)) throw new Error(`压缩包路径不在设计目录内：${relPath}`);
			await mkdir(join(target, ".."), { recursive: true });
			await writeFile(target, data, { flag: "wx" });
		}
		const doc = await readDesignDocument(rootReal, name);
		return { name, frameId: doc.frames[0]?.id ?? "home" };
	} catch (error) {
		await cleanupNewDesignDir(rootReal, dirAbs);
		if (error instanceof Error && /manifest|design.json|画框/.test(error.message)) throw new Error(`导入的设计文档无效：${error.message}`);
		throw error;
	}
}
