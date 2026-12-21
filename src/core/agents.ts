import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { AgentDefinition, AgentInput, AgentScopeSource } from "@shared/agents";
import { getPiAgentDir } from "./paths";

const MAX_AGENTS = 100;
const MAX_BYTES = 64 * 1024;
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,39}$/u;
const TOOL_RE = /^[a-z][a-z0-9_-]{0,39}$/;

type ProjectLookup = (id: string) => Promise<{ path: string; hostId?: string; missing?: boolean } | undefined>;

function inside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep) && !rel.includes(":"));
}

function unquote(value: string): string {
	const trimmed = value.trim();
	if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
		if (trimmed.startsWith("\"")) { try { return JSON.parse(trimmed) as string; } catch { /* fallthrough */ } }
		return trimmed.slice(1, -1).replace(/''/g, "'");
	}
	return trimmed;
}

/** 解析本应用写出的 frontmatter 以及常见子代理 Markdown 标量字段。 */
export function parseAgentMarkdown(content: string): { name: string; description: string; tools?: string[]; model?: string; systemPrompt: string } | null {
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
	if (!match) return null;
	const frontmatter = match[1];
	if (frontmatter === undefined) return null;
	const lines = frontmatter.split(/\r?\n/);
	const values: Record<string, string> = {};
	const listValues: Record<string, string[]> = {};
	let currentList: string | null = null;
	for (const line of lines) {
		if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
		const item = /^\s*-\s+(.*)$/.exec(line);
		const itemValue = item?.[1];
		if (item && currentList && itemValue !== undefined) { listValues[currentList]?.push(unquote(itemValue)); continue; }
		const field = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
		if (!field) { currentList = null; continue; }
		const key = field[1];
		const raw = field[2] ?? "";
		if (!key) { currentList = null; continue; }
		currentList = null;
		if (!raw.trim()) { listValues[key] = []; currentList = key; values[key] = ""; continue; }
		values[key] = raw.trim();
	}
	const name = values.name ? unquote(values.name).trim() : "";
	const description = values.description ? unquote(values.description).trim() : "";
	if (!name || !description) return null;
	let tools: string[] | undefined;
	const rawTools = values.tools ?? "";
	if (listValues.tools?.length) tools = listValues.tools;
	else if (rawTools.startsWith("[") && rawTools.endsWith("]")) tools = rawTools.slice(1, -1).split(",").map(unquote).filter(Boolean);
	else if (rawTools) tools = rawTools.split(",").map((tool) => unquote(tool)).filter(Boolean);
	const systemPrompt = content.slice(match[0].length).replace(/^\s+/, "");
	return { name, description, tools: tools && tools.length ? [...new Set(tools)] : undefined, model: values.model ? unquote(values.model).trim() || undefined : undefined, systemPrompt };
}

function yamlValue(value: string): string {
	return /^[A-Za-z0-9_./:-]+$/.test(value) && !/^[-?:,[\]{}#&*!|>'"%@`]/.test(value) ? value : JSON.stringify(value);
}

export function serializeAgentMarkdown(input: AgentInput): string {
	const lines = ["---", `name: ${yamlValue(input.name.trim())}`, `description: ${yamlValue(input.description.trim())}`];
	const tools = input.tools?.map((tool) => tool.trim()).filter(Boolean);
	if (tools?.length) lines.push(`tools: ${tools.join(", ")}`);
	if (input.model?.trim()) lines.push(`model: ${yamlValue(input.model.trim())}`);
	lines.push("---", "", input.systemPrompt.trim(), "");
	return lines.join("\n");
}

function validateInput(raw: AgentInput): AgentInput {
	if (!raw || typeof raw !== "object") throw new Error("无效的智能体配置。");
	const name = typeof raw.name === "string" ? raw.name.trim() : "";
	if (!NAME_RE.test(name)) throw new Error("名称需为 1–40 个字母、数字、下划线或连字符（支持中文），且不能包含空格或路径。");
	const description = typeof raw.description === "string" ? raw.description.trim() : "";
	if (!description || description.length > 300) throw new Error("描述需为 1–300 个字符。");
	const systemPrompt = typeof raw.systemPrompt === "string" ? raw.systemPrompt.trim() : "";
	if (!systemPrompt || systemPrompt.length > 40_000) throw new Error("系统提示词需为 1–40000 个字符。");
	const tools = Array.isArray(raw.tools) ? [...new Set(raw.tools.map((tool) => String(tool).trim()).filter(Boolean))] : [];
	for (const tool of tools) if (!TOOL_RE.test(tool)) throw new Error(`无效的工具名称：${tool}`);
	const model = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : undefined;
	if (model && (model.length > 160 || /[\r\n]/.test(model))) throw new Error("模型标识过长或包含换行。");
	if (serializeAgentMarkdown({ name, description, tools: tools.length ? tools : undefined, model, systemPrompt }).length > MAX_BYTES) throw new Error("智能体定义超过 64 KB 上限。");
	return { name, description, tools: tools.length ? tools : undefined, model, systemPrompt };
}

export class AgentCenterStore {
	constructor(private readonly lookupProject: ProjectLookup) {}

	private async directory(projectId: string | undefined, source: AgentScopeSource, create: boolean): Promise<{ dir: string; root: string; displayPrefix: string }> {
		if (source === "user") {
			const root = await realpath(getPiAgentDir()).catch(() => null);
			if (!root) {
				if (!create) return { dir: join(getPiAgentDir(), "agents"), root: getPiAgentDir(), displayPrefix: "" };
				await mkdir(join(getPiAgentDir(), "agents"), { recursive: true, mode: 0o700 });
			}
			const base = root ?? getPiAgentDir();
			for (const part of ["agents"]) {
				const target = join(base, part);
				if (!inside(base, target)) throw new Error("无效的智能体目录。");
				let stat;
				try { stat = await lstat(target); } catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
					if (!create) return { dir: target, root: base, displayPrefix: "" };
					await mkdir(target, { recursive: true, mode: 0o700 });
					continue;
				}
				if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("用户智能体目录必须是真实目录。");
			}
			return { dir: join(base, "agents"), root: base, displayPrefix: "" };
		}
		if (!projectId) throw new Error("项目级智能体需要指定项目。");
		const project = await this.lookupProject(projectId);
		if (!project) throw new Error("未找到项目。");
		if (project.hostId) throw new Error("项目级智能体仅支持本地项目。");
		if (project.missing) throw new Error("项目目录不存在。");
		const root = await realpath(project.path).catch(() => { throw new Error("项目目录不存在。"); });
		let current = root;
		for (const part of [".pi", "agents"]) {
			current = join(current, part);
			if (!inside(root, current)) throw new Error("无效的智能体目录。");
			let stat;
			try { stat = await lstat(current); } catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				if (!create) return { dir: current, root, displayPrefix: ".pi/agents/" };
				await mkdir(current, { recursive: true, mode: 0o700 });
				continue;
			}
			if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("项目智能体目录必须是真实目录。");
		}
		return { dir: current, root, displayPrefix: ".pi/agents/" };
	}

	private async listScope(projectId: string | undefined, source: AgentScopeSource): Promise<AgentDefinition[]> {
		const { dir, root, displayPrefix } = await this.directory(projectId, source, false);
		let entries;
		try { entries = await readdir(dir, { withFileTypes: true }); } catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const out: AgentDefinition[] = [];
		for (const entry of entries) {
			if (!entry.name.endsWith(".md")) continue;
			const file = join(dir, entry.name);
			if (!inside(root, file)) continue;
			const stat = await lstat(file).catch(() => null);
			if (!stat || !stat.isFile() || stat.size > MAX_BYTES) continue;
			const real = await realpath(file).catch(() => null);
			if (!real || !inside(root, real)) continue;
			const content = await readFile(file, "utf8");
			const parsed = parseAgentMarkdown(content);
			if (!parsed) continue;
			out.push({
				id: entry.name.slice(0, -3),
				...parsed,
				source,
				path: `${displayPrefix}${entry.name}`,
				updatedAt: stat.mtimeMs,
			});
		}
		return out.sort((a, b) => a.name.localeCompare(b.name));
	}

	async list(projectId?: string): Promise<AgentDefinition[]> {
		const user = await this.listScope(undefined, "user");
		const project = projectId ? await this.listScope(projectId, "project") : [];
		return [...user, ...project];
	}

	private async writeFileFor(projectId: string | undefined, source: AgentScopeSource, fileBase: string, input: AgentInput): Promise<AgentDefinition> {
		const { dir, root, displayPrefix } = await this.directory(projectId, source, true);
		const file = join(dir, `${fileBase}.md`);
		if (!inside(root, file)) throw new Error("无效的智能体文件路径。");
		let stat = await lstat(file).catch(() => null);
		if (stat && (stat.isSymbolicLink() || !stat.isFile())) throw new Error("智能体文件必须是普通文件。");
		const real = await realpath(file).catch(() => null);
		if (real && !inside(root, real)) throw new Error("智能体文件不在允许目录内。");
		const existing = await this.listScope(projectId, source);
		const duplicate = existing.find((agent) => agent.name.toLowerCase() === input.name.toLowerCase() && agent.id !== fileBase);
		if (duplicate) throw new Error(`智能体名称「${input.name}」已存在于当前范围。`);
		if (existing.length >= MAX_AGENTS && !stat) throw new Error(`当前范围最多保存 ${MAX_AGENTS} 个智能体。`);
		const content = serializeAgentMarkdown(input);
		await writeFile(file, content, "utf8");
		const updated = await lstat(file);
		return { id: fileBase, ...input, source, path: `${displayPrefix}${fileBase}.md`, updatedAt: updated.mtimeMs };
	}

	async create(projectId: string | undefined, source: AgentScopeSource, raw: AgentInput): Promise<AgentDefinition> {
		const input = validateInput(raw);
		const base = input.name.replace(/[^\p{L}\p{N}_-]/gu, "_").slice(0, 60) || "agent";
		const { dir } = await this.directory(projectId, source, true);
		let id = base;
		for (let index = 2; ; index++) {
			const exists = await lstat(join(dir, `${id}.md`)).then(() => true, () => false);
			if (!exists) break;
			id = `${base}-${index}`;
		}
		// 同一文件的名称唯一性在写前校验。
		return this.writeFileFor(projectId, source, id, input);
	}

	async update(projectId: string | undefined, source: AgentScopeSource, id: string, raw: AgentInput): Promise<AgentDefinition> {
		const safe = typeof id === "string" && /^[^/\\]+$/.test(id) && !id.includes("..") ? id : null;
		if (!safe) throw new Error("无效的智能体标识。");
		const { dir, root } = await this.directory(projectId, source, false);
		const file = join(dir, `${safe}.md`);
		if (!inside(root, file)) throw new Error("无效的智能体文件路径。");
		const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") throw new Error("智能体不存在。");
			throw error;
		});
		if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("智能体文件必须是普通文件。");
		const input = validateInput(raw);
		return this.writeFileFor(projectId, source, safe, input);
	}

	async remove(projectId: string | undefined, source: AgentScopeSource, id: string): Promise<null> {
		const safe = typeof id === "string" && /^[^/\\]+$/.test(id) && !id.includes("..") ? id : null;
		if (!safe) throw new Error("无效的智能体标识。");
		const { dir, root } = await this.directory(projectId, source, false);
		const file = join(dir, `${safe}.md`);
		if (!inside(root, file)) throw new Error("无效的智能体文件路径。");
		const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") throw new Error("智能体不存在。");
			throw error;
		});
		if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("智能体文件必须是普通文件。");
		const real = await realpath(file);
		if (!inside(root, real)) throw new Error("智能体文件不在允许目录内。");
		await rm(file);
		return null;
	}
}
