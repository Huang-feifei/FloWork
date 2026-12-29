/**
 * 会话文件引用：把用户选择/粘贴/拖入的本地文件转换成输入框里的 @ 路径。
 *
 * - 项目目录内的文件不复制、不读取内容，只返回相对路径；
 * - 项目目录外的文件限制大小后复制到「会话附件目录」再返回绝对路径；
 * - 结果只包含路径与元信息，绝不把文件内容回传或塞进模型上下文。
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AttachedFileReference, AttachFilesResult } from "@shared/protocol";
import { getFloworkDataDir } from "./paths";

/** 单次可添加的文件数上限，避免一次拖入大量文件刷屏。 */
export const MAX_ATTACH_FILES = 20;
/** 项目外文件复制到会话附件目录前的体积上限；更大的文件请先放进项目目录。 */
export const MAX_EXTERNAL_ATTACH_BYTES = 25 * 1024 * 1024;
const MAX_PATH_CHARS = 4096;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function toSlash(path: string): string {
	return path.split(sep).join("/");
}

function isInside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

function safeFileName(name: string): string {
	let safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/\s+/g, " ").trim().replace(/[. ]+$/g, "");
	if (!safe || safe === "." || safe === "..") safe = "file";
	if (safe.length > 120) {
		const dot = safe.lastIndexOf(".");
		const ext = dot > 0 && dot > safe.length - 16 ? safe.slice(dot) : "";
		safe = `${safe.slice(0, 120 - ext.length)}${ext}`;
	}
	return safe;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 处理一批本地文件引用。
 * 单个文件失败记录在 errors 中，不会让整批失败；项目/会话参数无效则直接抛错。
 */
export async function attachLocalFiles(rootInput: string, sessionId: string, pathsInput: string[]): Promise<AttachFilesResult> {
	if (typeof rootInput !== "string" || !rootInput || rootInput.includes("\0") || rootInput.length > MAX_PATH_CHARS) {
		throw new Error("无效的项目路径。");
	}
	if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
		throw new Error("无效的会话标识。");
	}
	if (!Array.isArray(pathsInput)) throw new Error("无效的文件列表。");
	const rootAbs = resolve(rootInput);
	const rootInfo = await stat(rootAbs).catch(() => undefined);
	if (!rootInfo?.isDirectory()) throw new Error("项目目录不存在或不可访问。");

	const files: AttachedFileReference[] = [];
	const errors: AttachFilesResult["errors"] = [];
	const seen = new Set<string>();
	const attachmentDir = join(getFloworkDataDir(), "attachments", sessionId);

	for (const raw of pathsInput) {
		if (typeof raw !== "string" || !raw || raw.includes("\0") || raw.length > MAX_PATH_CHARS) {
			errors.push({ name: "文件", path: String(raw).slice(0, 240), message: "文件路径无效。" });
			continue;
		}
		const abs = resolve(raw);
		const dedupeKey = process.platform === "win32" ? abs.toLowerCase() : abs;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		const name = basename(abs) || abs;
		if (files.length >= MAX_ATTACH_FILES) {
			errors.push({ name, path: abs, message: `一次最多添加 ${MAX_ATTACH_FILES} 个文件。` });
			continue;
		}
		try {
			const info = await stat(abs);
			if (!info.isFile()) {
				errors.push({ name, path: abs, message: "仅支持文件，不支持文件夹。" });
				continue;
			}
			if (isInside(rootAbs, abs)) {
				files.push({ path: toSlash(relative(rootAbs, abs)), name, size: info.size, copied: false });
				continue;
			}
			if (info.size > MAX_EXTERNAL_ATTACH_BYTES) {
				errors.push({
					name,
					path: abs,
					message: `文件超过 ${Math.round(MAX_EXTERNAL_ATTACH_BYTES / 1024 / 1024)} MB 上限，请先放进项目目录后再引用。`,
				});
				continue;
			}
			const data = await readFile(abs);
			if (data.length > MAX_EXTERNAL_ATTACH_BYTES) {
				errors.push({
					name,
					path: abs,
					message: `文件超过 ${Math.round(MAX_EXTERNAL_ATTACH_BYTES / 1024 / 1024)} MB 上限，请先放进项目目录后再引用。`,
				});
				continue;
			}
			const safeName = safeFileName(name);
			const digest = createHash("sha256").update(data).digest("hex").slice(0, 12);
			await mkdir(attachmentDir, { recursive: true });
			const target = join(attachmentDir, `${digest}-${safeName}`);
			let reused = false;
			try {
				const existing = await stat(target);
				reused = existing.isFile() && existing.size === data.length;
			} catch {
				// 目标不存在，下面写入
			}
			if (!reused) await writeFile(target, data);
			files.push({ path: toSlash(target), name: safeName, size: data.length, copied: true });
		} catch (error) {
			errors.push({ name, path: abs, message: errorMessage(error) });
		}
	}

	return { files, errors };
}
