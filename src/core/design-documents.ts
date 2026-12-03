/**
 * 只读 `.vetd` 设计文档：项目根目录下的 `<name>.vetd/design.json` 与 `.snapshots/`。
 *
 * 设计约束（与工作区文件浏览不同，这里不直接复用 workspace.read 的路径解析，
 * 因为它只做了字符串层面的边界检查，没有 realpath / 符号链接校验）：
 * - 只从已登记的本地项目根解析：未登记或 SSH 项目在打开任何项目文件之前拒绝；
 * - 只读 `design.json`（v1 + type=vetta-design）与 `.snapshots` 中 `<id>-<timestamp>.png`；
 *   快照按魔数只接受 PNG / JPEG 位图（真实样本里存在 JPEG 字节的 .png 文件）。
 * - 绝不加载 / 执行 TSX，绝不回写；
 * - 单个 manifest、单个快照都有大小上限，画框数量有上限；
 * - 不信任 `frame.file`：只做格式检查，不用它读任何文件。
 */
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DesignDocument, DesignFrame, DesignViewport } from "@shared/design";
import type { Project } from "@shared/protocol";

/** manifest 最多 2 MB；正常设计文档在几十 KB 量级。 */
export const MAX_DESIGN_MANIFEST_BYTES = 2 * 1024 * 1024;
/** 单张快照最多 8 MB，与文档图片上限保持一致。 */
export const MAX_DESIGN_SNAPSHOT_BYTES = 8 * 1024 * 1024;
/** 一份设计最多 500 个画框，超过即视为坏文档。 */
export const MAX_DESIGN_FRAMES = 500;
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
function isSafeFrameFile(value: unknown): boolean {
	if (typeof value !== "string" || !value || value.length > 512) return false;
	if (!value.endsWith(".tsx")) return false;
	if (/[\u0000-\u001f\\]/.test(value)) return false;
	if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return false;
	return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function parseFrame(value: unknown): DesignFrame | null {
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
	if (raw.file !== undefined && !isSafeFrameFile(raw.file)) return null;
	const title = typeof raw.title === "string" ? raw.title.trim().slice(0, MAX_FRAME_TITLE) : "";
	const rawRadius = boundedNumber(raw.radius, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
	const radius = Math.max(0, Math.min(rawRadius ?? DEFAULT_FRAME_RADIUS, Math.min(width, height) / 2));
	return { id, title: title || id, x, y, width, height, radius, snapshot: null };
}

function parseManifest(text: string): { viewport: DesignViewport | null; frames: DesignFrame[] } {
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
	const seen = new Set<string>();
	for (const item of manifest.frames) {
		const frame = parseFrame(item);
		// 坏画框与重复 id 只跳过该项，不让整份文档不可用；重复时保留第一个。
		if (!frame || seen.has(frame.id)) continue;
		seen.add(frame.id);
		frames.push(frame);
	}
	return { viewport: parseViewport(manifest.canvas), frames };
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
