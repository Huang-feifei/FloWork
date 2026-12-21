import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { KnowledgeDoc, KnowledgeDocSummary, KnowledgeSearchMatch, KnowledgeSearchResult } from "@shared/knowledge";

const MAX_DOCS = 200;
const MAX_BYTES = 256 * 1024;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

type ProjectLookup = (id: string) => Promise<{ path: string; hostId?: string; missing?: boolean } | undefined>;

function normalizeName(raw: string): string {
	if (typeof raw !== "string") throw new Error("无效的知识文档名称。");
	let name = raw.trim();
	if (name.toLowerCase().endsWith(".md")) name = name.slice(0, -3).trim();
	if (!name || name.length > 80) throw new Error("文档名称长度需为 1 到 80 个字符。");
	if (/[<>:"/\\|?*\u0000-\u001f]/.test(name) || name === "." || name === ".." || /[. ]$/.test(name) || WINDOWS_RESERVED.test(name)) {
		throw new Error("文档名称不能包含路径分隔符、非法字符或以点结尾。");
	}
	return name;
}

function inside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep) && !rel.includes(":"));
}

export class KnowledgeStore {
	constructor(private readonly lookupProject: ProjectLookup) {}

	private async projectRoot(projectId: string): Promise<{ real: string }> {
		const project = await this.lookupProject(projectId);
		if (!project) throw new Error("未找到项目。");
		if (project.hostId) throw new Error("知识库仅支持本地项目。");
		if (project.missing) throw new Error("项目目录不存在。");
		const real = await realpath(project.path).catch(() => { throw new Error("项目目录不存在。"); });
		return { real };
	}

	/** 只允许项目根下真实的 `.flowork/knowledge`，拒绝把目录替换成符号链接越界。 */
	private async knowledgeDir(projectId: string, create: boolean): Promise<{ dir: string; root: string }> {
		const { real: root } = await this.projectRoot(projectId);
		let current = root;
		for (const part of [".flowork", "knowledge"]) {
			current = join(current, part);
			if (!inside(root, current)) throw new Error("无效的知识库路径。");
			let stat;
			try { stat = await lstat(current); } catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				if (!create) throw new Error("知识库目录尚未创建。");
				await mkdir(current, { recursive: true, mode: 0o700 });
				continue;
			}
			if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("知识库目录必须是项目内的真实目录。");
		}
		return { dir: current, root };
	}

	private filePath(dir: string, name: string): { file: string; relativePath: string } {
		const safe = normalizeName(name);
		const file = join(dir, `${safe}.md`);
		if (!inside(dir, file)) throw new Error("无效的知识库路径。");
		return { file, relativePath: `.flowork/knowledge/${safe}.md` };
	}

	async list(projectId: string): Promise<KnowledgeDocSummary[]> {
		let dir: string;
		try { dir = (await this.knowledgeDir(projectId, false)).dir; } catch (error) {
			if (/尚未创建/.test(error instanceof Error ? error.message : "")) return [];
			throw error;
		}
		const entries = await readdir(dir, { withFileTypes: true });
		const out: KnowledgeDocSummary[] = [];
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
			const name = entry.name.slice(0, -3);
			if (!name) continue;
			try { normalizeName(name); } catch { continue; }
			const file = join(dir, entry.name);
			const stat = await lstat(file);
			if (!stat.isFile() || stat.size > MAX_BYTES) continue;
			const content = await readFile(file, "utf8");
			out.push({ name, path: `.flowork/knowledge/${entry.name}`, size: stat.size, updatedAt: stat.mtimeMs, excerpt: content.replace(/\s+/g, " ").trim().slice(0, 180) });
		}
		return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_DOCS);
	}

	async search(projectId: string, rawQuery: string, rawLimit?: number): Promise<KnowledgeSearchResult> {
		const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
		if (!query || query.length > 200) throw new Error("搜索关键词需为 1–200 个字符。");
		const limit = Math.max(1, Math.min(50, Number.isFinite(rawLimit) ? Math.floor(Number(rawLimit)) : 20));
		const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
		const docs = await this.list(projectId);
		const items: KnowledgeSearchResult["items"] = [];
		for (const summary of docs) {
			let doc: KnowledgeDoc;
			try { doc = await this.read(projectId, summary.name); } catch { continue; }
			const title = doc.name.toLowerCase();
			let score = 0;
			if (title === query.toLowerCase()) score += 200;
			else if (title.includes(query.toLowerCase())) score += 80;
			for (const term of terms) {
				if (title.includes(term)) score += 30;
				let index = 0;
				while ((index = doc.content.toLowerCase().indexOf(term, index)) >= 0) { score += 4; index += term.length; }
			}
			if (score <= 0) continue;
			const matches: KnowledgeSearchMatch[] = [];
			const lines = doc.content.split(/\r?\n/);
			for (let i = 0; i < lines.length && matches.length < 5; i++) {
				const line = lines[i] ?? "";
				const lower = line.toLowerCase();
				if (terms.some((term) => lower.includes(term))) matches.push({ line: i + 1, text: line.trim().slice(0, 240) });
			}
			items.push({ ...summary, excerpt: matches[0]?.text || summary.excerpt, score, matches });
		}
		items.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
		return { query, total: items.length, items: items.slice(0, limit) };
	}

	async read(projectId: string, name: string): Promise<KnowledgeDoc> {
		const { dir, root } = await this.knowledgeDir(projectId, false);
		const { file, relativePath } = this.filePath(dir, name);
		const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") throw new Error("知识文档不存在。");
			throw error;
		});
		if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("知识文档必须是普通文件。");
		if (stat.size > MAX_BYTES) throw new Error("知识文档超过 256 KB 上限。");
		const realFile = await realpath(file);
		if (!inside(root, realFile)) throw new Error("知识文档不在项目内。");
		const content = await readFile(file, "utf8");
		return { name: normalizeName(name), path: relativePath, size: stat.size, updatedAt: stat.mtimeMs, excerpt: content.replace(/\s+/g, " ").trim().slice(0, 180), content };
	}

	async create(projectId: string, name: string, content = ""): Promise<KnowledgeDoc> {
		const safe = normalizeName(name);
		if (content.length > MAX_BYTES) throw new Error("知识文档超过 256 KB 上限。");
		const { dir } = await this.knowledgeDir(projectId, true);
		const { file } = this.filePath(dir, safe);
		const exists = await lstat(file).then(() => true, () => false);
		if (exists) throw new Error(`知识文档「${safe}」已存在。`);
		const all = await this.list(projectId);
		if (all.length >= MAX_DOCS) throw new Error(`知识库最多保存 ${MAX_DOCS} 篇文档。`);
		await writeFile(file, content, { encoding: "utf8", flag: "wx" });
		return this.read(projectId, safe);
	}

	async save(projectId: string, name: string, content: string): Promise<KnowledgeDoc> {
		const safe = normalizeName(name);
		if (content.length > MAX_BYTES) throw new Error("知识文档超过 256 KB 上限。");
		const { dir, root } = await this.knowledgeDir(projectId, true);
		const { file } = this.filePath(dir, safe);
		const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") throw new Error("知识文档不存在。");
			throw error;
		});
		if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("知识文档必须是普通文件。");
		const realFile = await realpath(file);
		if (!inside(root, realFile)) throw new Error("知识文档不在项目内。");
		await writeFile(file, content, "utf8");
		return this.read(projectId, safe);
	}

	async remove(projectId: string, name: string): Promise<null> {
		const { dir, root } = await this.knowledgeDir(projectId, false);
		const { file } = this.filePath(dir, name);
		const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") throw new Error("知识文档不存在。");
			throw error;
		});
		if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("知识文档必须是普通文件。");
		const realFile = await realpath(file);
		if (!inside(root, realFile)) throw new Error("知识文档不在项目内。");
		await rm(file);
		return null;
	}
}
