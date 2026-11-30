/** 本机项目记忆：项目规范路径隔离、跨进程锁、版本校验与原子替换。 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { MAX_PROJECT_MEMORY_CHARS, type ProjectMemory } from "@shared/project-memory";
import { getFloworkDataDir } from "./paths";

export function validateMemoryContent(content: unknown): asserts content is string {
	if (typeof content !== "string" || content.length > MAX_PROJECT_MEMORY_CHARS || content.includes("\0")) {
		throw new Error(`项目记忆须为不含空字符的文本，最多 ${MAX_PROJECT_MEMORY_CHARS.toLocaleString()} 字符`);
	}
}

export class ProjectMemoryStore {
	constructor(private readonly directory = join(getFloworkDataDir(), "project-memory")) {}

	private async path(root: string): Promise<string> {
		if (typeof root !== "string" || !isAbsolute(root)) throw new Error("项目路径必须为本地绝对路径");
		let canonical = normalize(await realpath(root));
		if (!(await stat(canonical)).isDirectory()) throw new Error("项目路径不是目录");
		if (process.platform === "win32") canonical = canonical.toLowerCase();
		return join(this.directory, `${createHash("sha256").update(canonical).digest("hex")}.json`);
	}

	private async read(path: string): Promise<ProjectMemory> {
		try {
			if ((await stat(path)).size > 100_000) throw new Error("项目记忆文件过大");
			const data = JSON.parse(await readFile(path, "utf8")) as ProjectMemory;
			validateMemoryContent(data.content);
			if (typeof data.revision !== "string" || !data.revision || typeof data.updatedAt !== "string") throw new Error("项目记忆文件格式无效");
			return { content: data.content, revision: data.revision, updatedAt: data.updatedAt };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { content: "", revision: "", updatedAt: null };
			throw error;
		}
	}

	async get(root: string): Promise<ProjectMemory> {
		return this.read(await this.path(root));
	}

	async save(root: string, content: string, expectedRevision: string, signal?: AbortSignal): Promise<ProjectMemory> {
		validateMemoryContent(content);
		if (typeof expectedRevision !== "string") throw new Error("缺少项目记忆版本，请重新加载");
		const path = await this.path(root);
		await mkdir(this.directory, { recursive: true });
		signal?.throwIfAborted();
		// 不自动抢占锁：进程崩溃留下的锁宁可明确报错，也不冒险覆盖并发写入。
		const lockPath = `${path}.lock`;
		const lock = await open(lockPath, "wx").catch((error: NodeJS.ErrnoException) => {
			if (error.code === "EEXIST") throw new Error(`项目记忆正在保存；请稍后重试。若应用异常退出，请关闭 FloWork 后移除锁文件：${lockPath}`);
			throw error;
		});
		const temp = `${path}.${randomUUID()}.tmp`;
		try {
			const current = await this.read(path);
			if (current.revision !== expectedRevision) throw new Error("项目记忆已被其他会话修改，请重新加载后再保存");
			signal?.throwIfAborted();
			const next: ProjectMemory = { content: content.trim(), revision: randomUUID(), updatedAt: new Date().toISOString() };
			await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
			signal?.throwIfAborted();
			await rename(temp, path);
			return next;
		} finally {
			await rm(temp, { force: true });
			await lock.close();
			await rm(lockPath, { force: true });
		}
	}
}
