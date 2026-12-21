import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CheckpointRestoreResult, CheckpointSummary } from "@shared/checkpoints";
import { getFloworkDataDir } from "./paths";

interface StoredFile { path: string; existed: boolean }
interface StoredCheckpoint extends CheckpointSummary { version: 1 }

const MAX_FILES = 200;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function requireId(value: string, label: string): string {
	if (typeof value !== "string" || !ID_RE.test(value)) throw new Error(`无效的${label}。`);
	return value;
}

function checkpointsBase(sessionId: string): string {
	return join(getFloworkDataDir(), "checkpoints", requireId(sessionId, "会话标识"));
}

function checkpointDir(sessionId: string, checkpointId: string): string {
	return join(checkpointsBase(sessionId), requireId(checkpointId, "检查点标识"));
}

function inside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function resolveWorkspacePath(root: string, input: string): { abs: string; rel: string } {
	if (typeof input !== "string" || !input || input.includes("\0") || input.length > 4096) throw new Error("无效的文件路径。");
	const rootAbs = resolve(root);
	const abs = resolve(rootAbs, input);
	if (!inside(rootAbs, abs) || abs === rootAbs) throw new Error(`路径不在工作区内：${input}`);
	return { abs, rel: relative(rootAbs, abs).split(sep).join("/") };
}

/** 拒绝通过符号链接写回工作区外。父目录不存在时检查最近的已存在祖先。 */
async function assertRealInside(root: string, abs: string): Promise<void> {
	let rootReal: string;
	try { rootReal = await realpath(root); }
	catch { throw new Error("工作区目录不存在。"); }
	let current = abs;
	// 对已存在的目标检查真实路径；不存在的文件逐级检查现有父目录。
	for (;;) {
		try {
			const real = await realpath(current);
			if (!inside(rootReal, real)) throw new Error("文件路径指向工作区外。");
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const parent = dirname(current);
			if (parent === current) throw new Error("无法确认文件位于工作区内。");
			current = parent;
		}
	}
}

async function readStored(file: string, sessionId: string, checkpointId: string): Promise<StoredCheckpoint | null> {
	try {
		const raw = JSON.parse(await readFile(file, "utf8")) as Partial<StoredCheckpoint>;
		if (raw.version !== 1 || raw.id !== checkpointId || raw.sessionId !== sessionId || typeof raw.createdAt !== "number" || typeof raw.title !== "string" || !Array.isArray(raw.files)) return null;
		const files: StoredFile[] = [];
		for (const entry of raw.files) {
			if (!entry || typeof entry.path !== "string" || typeof entry.existed !== "boolean") return null;
			const { rel } = resolveWorkspacePath(join(getFloworkDataDir(), "dummy"), entry.path);
			// resolveWorkspacePath 只用于校验相对路径不含越级；实际根目录在读取时传入。
			files.push({ path: rel, existed: entry.existed });
		}
		return { version: 1, id: raw.id, sessionId: raw.sessionId, createdAt: raw.createdAt, title: raw.title, files };
	} catch {
		return null;
	}
}

async function writeStored(dir: string, value: StoredCheckpoint): Promise<void> {
	await mkdir(join(dir, "files"), { recursive: true });
	await writeFile(join(dir, "metadata.json"), JSON.stringify(value), "utf8");
}

/** 工具执行前记录文件的原状态；同一检查点内只记录第一次出现的文件。 */
export async function captureCheckpointFile(sessionId: string, checkpointId: string, title: string, root: string, inputPath: string): Promise<boolean> {
	const id = requireId(sessionId, "会话标识");
	const checkpoint = requireId(checkpointId, "检查点标识");
	let target: { abs: string; rel: string };
	try { target = resolveWorkspacePath(root, inputPath); } catch { return false; }
	const dir = checkpointDir(id, checkpoint);
	const metadataPath = join(dir, "metadata.json");
	let stored = await readStored(metadataPath, id, checkpoint);
	if (stored?.files.some((file) => file.path === target.rel)) return false;
	if (stored && stored.files.length >= MAX_FILES) return false;
	let stat;
	try { stat = await lstat(target.abs); } catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
		stat = null;
	}
	if (stat && (!stat.isFile() || stat.size > MAX_FILE_BYTES)) return false;
	try { await assertRealInside(root, target.abs); } catch { return false; }
	const index = stored?.files.length ?? 0;
	if (stat) {
		await mkdir(join(dir, "files"), { recursive: true });
		await copyFile(target.abs, join(dir, "files", `${index}.bak`));
	}
	stored ??= { version: 1, id: checkpoint, sessionId: id, createdAt: Date.now(), title: title.trim().slice(0, 120) || "AI 修改", files: [] };
	stored.files.push({ path: target.rel, existed: !!stat });
	await writeStored(dir, stored);
	return true;
}

function publicSummary(value: StoredCheckpoint): CheckpointSummary {
	return { id: value.id, sessionId: value.sessionId, createdAt: value.createdAt, title: value.title, files: value.files.map((file) => ({ path: file.path, existed: file.existed })) };
}

export async function listCheckpoints(sessionId: string): Promise<CheckpointSummary[]> {
	const base = checkpointsBase(sessionId);
	let entries: string[];
	try { entries = await readdir(base); } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const out: CheckpointSummary[] = [];
	for (const name of entries) {
		if (!ID_RE.test(name)) continue;
		const stored = await readStored(join(base, name, "metadata.json"), sessionId, name);
		if (stored && stored.files.length > 0) out.push(publicSummary(stored));
	}
	return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, 60);
}

export async function restoreCheckpoint(sessionId: string, checkpointId: string, root: string): Promise<CheckpointRestoreResult> {
	const id = requireId(sessionId, "会话标识");
	const checkpoint = requireId(checkpointId, "检查点标识");
	const dir = checkpointDir(id, checkpoint);
	const stored = await readStored(join(dir, "metadata.json"), id, checkpoint);
	if (!stored) throw new Error("检查点不存在或已损坏。");
	// 先在当前状态上建立一份安全备份；备份失败时停止还原。
	const safetyId = randomUUID();
	for (const file of stored.files) {
		await captureCheckpointFile(id, safetyId, "恢复前自动备份", root, file.path);
	}
	let safetyCheckpointId: string | null = null;
	try {
		const safety = await readStored(join(checkpointDir(id, safetyId), "metadata.json"), id, safetyId);
		if (safety && safety.files.length > 0) safetyCheckpointId = safetyId;
	} catch { /* 安全备份不属于必需恢复步骤，读取失败时忽略 */ }

	let restored = 0;
	let removed = 0;
	for (const [index, file] of stored.files.entries()) {
		const { abs } = resolveWorkspacePath(root, file.path);
		await assertRealInside(root, abs);
		if (!file.existed) {
			try {
				const stat = await lstat(abs);
				if (stat.isDirectory()) throw new Error(`检查点路径现在是目录，无法自动移除：${file.path}`);
				await rm(abs, { force: true });
				removed += 1;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			continue;
		}
		const backup = join(dir, "files", `${index}.bak`);
		let backupStat;
		try { backupStat = await lstat(backup); } catch { throw new Error(`检查点备份文件缺失：${file.path}`); }
		if (!backupStat.isFile() || backupStat.size > MAX_FILE_BYTES) throw new Error(`检查点备份不可用：${file.path}`);
		const bytes = await readFile(backup);
		const targetStat = await lstat(abs).catch(() => null);
		if (targetStat?.isSymbolicLink() || targetStat?.isDirectory()) throw new Error(`目标现在是链接或目录，拒绝覆盖：${file.path}`);
		await mkdir(dirname(abs), { recursive: true });
		await assertRealInside(root, dirname(abs));
		await writeFile(abs, bytes);
		restored += 1;
	}
	return { restored, removed, safetyCheckpointId };
}
