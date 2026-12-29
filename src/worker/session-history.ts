/**
 * 历史会话回顾：让新会话里的 Agent 能找到并读取本项目（或全部项目）的旧会话，
 * 生成交接摘要后在新会话继续工作。
 *
 * - 只读：不修改旧会话文件，也不把完整 JSONL 或图片 base64 塞进上下文；
 * - 分页：messages 按行分页，summaries 按字符分页，单次输出有上限；
 * - 长会话友好：逐行流式解析，显示文本截断，只遍历当前活动分支。
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MESSAGE_ROW_LIMIT_DEFAULT = 30;
const MESSAGE_ROW_LIMIT_MAX = 60;
const MESSAGE_OUTPUT_MAX_CHARS = 22_000;
const MESSAGE_TEXT_MAX_CHARS = 1_400;
const SUMMARY_CHARS_DEFAULT = 12_000;
const SUMMARY_CHARS_MAX = 24_000;
const OVERVIEW_FILES_MAX = 40;
const CACHE_MAX = 4;

interface CompactRow {
	id: string;
	kind: "user" | "assistant" | "compaction";
	timestamp: string;
	text: string;
	images: number;
	files: string[];
}

interface ScannedSession {
	path: string;
	id: string;
	cwd: string;
	created: string;
	name?: string;
	rows: CompactRow[];
	compactions: CompactRow[];
	parentById: Map<string, string | null>;
	leafId: string | null;
	userCount: number;
	assistantCount: number;
	files: string[];
}

const scanCache = new Map<string, { mtimeMs: number; size: number; scanned: ScannedSession }>();

function toText(value: unknown): string {
	if (typeof value === "string") return value.trim();
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return "";
}

function clip(text: string, max: number): string {
	const normalized = text.replace(/\r\n/g, "\n").trim();
	if (normalized.length <= max) return normalized;
	return `${normalized.slice(0, max)}…（截断，原文 ${normalized.length} 字）`;
}

function formatTime(iso: string | number | Date): string {
	const time = typeof iso === "number" ? iso : new Date(iso).getTime();
	if (!Number.isFinite(time)) return "时间未知";
	const d = new Date(time);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function contentInfo(content: unknown): { text: string; images: number; files: string[] } {
	if (typeof content === "string") return { text: content.trim(), images: 0, files: [] };
	if (!Array.isArray(content)) return { text: "", images: 0, files: [] };
	const texts: string[] = [];
	const files: string[] = [];
	let images = 0;
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "text" && typeof b.text === "string") {
			const value = b.text.trim();
			if (value) texts.push(value);
		} else if (b.type === "image") {
			images += 1;
		} else if (b.type === "toolCall" && (b.name === "write" || b.name === "edit")) {
			const args = b.arguments;
			if (args && typeof args === "object") {
				const path = (args as Record<string, unknown>).path ?? (args as Record<string, unknown>).file_path;
				if (typeof path === "string" && path.trim() && !files.includes(path.trim())) files.push(path.trim());
			}
		}
	}
	return { text: texts.join("\n").trim(), images, files };
}

async function scanSessionFile(info: SessionInfo): Promise<ScannedSession> {
	const fileStat = await stat(info.path);
	const cacheKey = info.path;
	const cached = scanCache.get(cacheKey);
	if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
		// 触达顺序移到末尾
		scanCache.delete(cacheKey);
		scanCache.set(cacheKey, cached);
		return cached.scanned;
	}

	const parentById = new Map<string, string | null>();
	const rows: CompactRow[] = [];
	let headerId = info.id;
	let cwd = info.cwd;
	let created = info.created.toISOString();
	let name: string | undefined;
	let leafId: string | null = null;
	let lineNo = 0;
	const stream = createReadStream(info.path, { encoding: "utf8" });
	const rl = createInterface({ input: stream, crlfDelay: Infinity });
	try {
		for await (const rawLine of rl) {
			lineNo += 1;
			const line = rawLine.trim();
			if (!line) continue;
			let entry: Record<string, unknown>;
			try {
				const parsed = JSON.parse(line) as unknown;
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
				entry = parsed as Record<string, unknown>;
			} catch {
				continue;
			}
			if (lineNo === 1) {
				if (entry.type !== "session") throw new Error("不是有效的 FloWork 会话文件（缺少会话头）。");
				if (typeof entry.id === "string") headerId = entry.id;
				if (typeof entry.cwd === "string") cwd = entry.cwd;
				if (typeof entry.timestamp === "string") created = entry.timestamp;
				continue;
			}
			const id = typeof entry.id === "string" ? entry.id : "";
			const parentId = typeof entry.parentId === "string" ? entry.parentId : null;
			if (id) {
				parentById.set(id, parentId);
				leafId = id;
			}
			const timestamp = typeof entry.timestamp === "string" ? entry.timestamp : "";
			if (entry.type === "session_info") {
				const value = toText(entry.name);
				if (value) name = value;
				continue;
			}
			if (entry.type === "compaction") {
				const summary = toText(entry.summary);
				if (!id || !summary) continue;
				rows.push({ id, kind: "compaction", timestamp, text: summary, images: 0, files: [] });
				continue;
			}
			if (entry.type !== "message" || !id) continue;
			const message = entry.message;
			if (!message || typeof message !== "object") continue;
			const msg = message as Record<string, unknown>;
			const role = msg.role === "user" || msg.role === "assistant" ? msg.role : null;
			if (!role) continue;
			const content = contentInfo(msg.content);
			if (role === "assistant" && !content.text) continue;
			const text = content.text || (content.images > 0 ? `（${content.images} 张图片）` : "");
			if (!text && content.images === 0) continue;
			rows.push({
				id,
				kind: role,
				timestamp,
				text,
				images: content.images,
				files: role === "assistant" ? content.files : [],
			});
		}
	} finally {
		rl.close();
		stream.destroy();
	}

	const activeIds = new Set<string>();
	let cursor = leafId;
	while (cursor && !activeIds.has(cursor)) {
		activeIds.add(cursor);
		cursor = parentById.get(cursor) ?? null;
	}
	// 保持文件中的时间顺序即可；parent 链只用来剔除废弃分支。
	const orderedActive = rows.filter((row) => activeIds.has(row.id));
	const compactions = orderedActive.filter((row) => row.kind === "compaction");
	const userCount = orderedActive.filter((row) => row.kind === "user").length;
	const assistantCount = orderedActive.filter((row) => row.kind === "assistant").length;
	const files: string[] = [];
	for (const row of orderedActive) {
		for (const file of row.files) {
			if (!files.includes(file)) files.push(file);
		}
	}
	const scanned: ScannedSession = {
		path: info.path,
		id: headerId,
		cwd,
		created,
		name: name || info.name,
		rows: orderedActive,
		compactions,
		parentById,
		leafId,
		userCount,
		assistantCount,
		files,
	};
	scanCache.set(cacheKey, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, scanned });
	if (scanCache.size > CACHE_MAX) {
		const oldest = scanCache.keys().next().value;
		if (oldest) scanCache.delete(oldest);
	}
	return scanned;
}

async function resolveSession(sessionRef: string, cwd: string): Promise<SessionInfo> {
	const ref = typeof sessionRef === "string" ? sessionRef.trim() : "";
	if (!ref || ref.length > 160) throw new Error("请提供有效的历史会话 id。");
	const match = (list: SessionInfo[]): { info?: SessionInfo; ambiguity?: string[] } => {
		const exact = list.find((item) => item.id === ref);
		if (exact) return { info: exact };
		const prefix = list.filter((item) => item.id.startsWith(ref));
		if (prefix.length === 1) return { info: prefix[0] };
		if (prefix.length > 1) return { ambiguity: prefix.map((item) => item.id) };
		return {};
	};
	const local = match(await SessionManager.list(cwd));
	if (local.info) return local.info;
	if (local.ambiguity) throw new Error(`会话 id 前缀不唯一，请写完整 id：${local.ambiguity.join("、")}`);
	const all = match(await SessionManager.listAll());
	if (all.info) return all.info;
	if (all.ambiguity) throw new Error(`会话 id 前缀不唯一，请写完整 id：${all.ambiguity.join("、")}`);
	throw new Error(`找不到历史会话：${ref}。请先调用 list_past_sessions 查找准确 id。`);
}

export interface PastSessionListOptions {
	query?: string;
	scope?: "project" | "all";
	limit?: number;
	excludeSessionId?: string;
}

export interface PastSessionListItem {
	id: string;
	name?: string;
	cwd: string;
	firstMessage: string;
	messageCount: number;
	modified: string;
	created: string;
}

export async function listPastSessions(cwd: string, options: PastSessionListOptions = {}): Promise<{ sessions: PastSessionListItem[]; total: number }> {
	const scope = options.scope === "all" ? "all" : "project";
	const limit = Math.max(1, Math.min(50, Number.isFinite(options.limit) ? Math.floor(options.limit as number) : 15));
	const needle = (options.query ?? "").trim().toLowerCase();
	const infos = scope === "all" ? await SessionManager.listAll() : await SessionManager.list(cwd);
	const filtered = infos
		.filter((info) => !options.excludeSessionId || info.id !== options.excludeSessionId)
		.filter((info) => !needle || [info.id, info.name ?? "", info.firstMessage, info.cwd].some((value) => value.toLowerCase().includes(needle)))
		.sort((a, b) => b.modified.getTime() - a.modified.getTime());
	return {
		sessions: filtered.slice(0, limit).map((info) => ({
			id: info.id,
			name: info.name,
			cwd: info.cwd,
			firstMessage: info.firstMessage,
			messageCount: info.messageCount,
			modified: info.modified.toISOString(),
			created: info.created.toISOString(),
		})),
		total: filtered.length,
	};
}

export interface ReadPastSessionOptions {
	part?: "overview" | "messages" | "summaries";
	from?: number;
	limit?: number;
	role?: "all" | "user" | "assistant";
}

export interface ReadPastSessionResult {
	text: string;
	details: {
		id: string;
		name?: string;
		cwd: string;
		part: string;
		total?: number;
		nextFrom?: number | null;
		hasMore?: boolean;
	};
}

export async function readPastSession(sessionRef: string, cwd: string, options: ReadPastSessionOptions = {}): Promise<ReadPastSessionResult> {
	const info = await resolveSession(sessionRef, cwd);
	const scanned = await scanSessionFile(info);
	const part = options.part === "messages" || options.part === "summaries" ? options.part : "overview";

	if (part === "summaries") {
		const summaries = scanned.compactions;
		if (summaries.length === 0) {
			return {
				text: `会话 ${scanned.id} 没有压缩摘要。请改用 read_past_session({ session: "${scanned.id}", part: "messages" }) 分页读取用户请求和助手结论。`,
				details: { id: scanned.id, name: scanned.name, cwd: scanned.cwd, part, total: 0, nextFrom: null, hasMore: false },
			};
		}
		const combined = summaries.map((row, index) => `=== 压缩摘要 ${index + 1}/${summaries.length} · ${formatTime(row.timestamp)} ===\n${row.text}`).join("\n\n");
		const from = Math.max(0, Math.min(combined.length, Number.isFinite(options.from) ? Math.floor(options.from as number) : 0));
		const limit = Math.max(1, Math.min(SUMMARY_CHARS_MAX, Number.isFinite(options.limit) ? Math.floor(options.limit as number) : SUMMARY_CHARS_DEFAULT));
		const end = Math.min(combined.length, from + limit);
		const body = combined.slice(from, end);
		const hasMore = end < combined.length;
		const header = `会话 ${scanned.id} · 压缩摘要 ${summaries.length} 条 · 共 ${combined.length} 字符\n当前显示字符 ${from}–${end - 1}`;
		const footer = hasMore ? `\n\n还有 ${combined.length - end} 字符：再次调用 read_past_session({ session: "${scanned.id}", part: "summaries", from: ${end}, limit: ${limit} })。` : "\n\n（已到摘要末尾）";
		return {
			text: `${header}\n\n${body}${footer}`,
			details: { id: scanned.id, name: scanned.name, cwd: scanned.cwd, part, total: combined.length, nextFrom: hasMore ? end : null, hasMore },
		};
	}

	if (part === "messages") {
		const role = options.role === "user" || options.role === "assistant" ? options.role : "all";
		const source = scanned.rows.filter((row) => (role === "all" ? row.kind === "user" || row.kind === "assistant" : row.kind === role));
		const total = source.length;
		const from = Math.max(0, Math.min(total, Number.isFinite(options.from) ? Math.floor(options.from as number) : 0));
		const limit = Math.max(1, Math.min(MESSAGE_ROW_LIMIT_MAX, Number.isFinite(options.limit) ? Math.floor(options.limit as number) : MESSAGE_ROW_LIMIT_DEFAULT));
		const blocks: string[] = [];
		let chars = 0;
		let index = from;
		for (; index < total && blocks.length < limit; index += 1) {
			const row = source[index];
			if (!row) continue;
			const label = row.kind === "user" ? "用户" : "助手";
			const imageNote = row.images > 0 ? `\n（含 ${row.images} 张图片）` : "";
			const block = `[${index}] ${label} · ${formatTime(row.timestamp)}\n${clip(row.text, MESSAGE_TEXT_MAX_CHARS)}${imageNote}`;
			if (blocks.length > 0 && chars + block.length > MESSAGE_OUTPUT_MAX_CHARS) break;
			blocks.push(block);
			chars += block.length + 2;
		}
		const nextFrom = index < total ? index : null;
		const header = `会话 ${scanned.id}${scanned.name ? `「${scanned.name}」` : ""} · 当前显示第 ${from}–${Math.max(from, index - 1)} 条，共 ${total} 条${role === "all" ? "（用户 + 助手文字）" : role === "user" ? "用户消息" : "助手文字回复"}`;
		const footer = nextFrom !== null ? `\n\n还有 ${total - nextFrom} 条：再次调用 read_past_session({ session: "${scanned.id}", part: "messages", from: ${nextFrom}, limit: ${limit}${role === "all" ? "" : `, role: "${role}"`} })。` : "\n\n（已到末尾）";
		const body = blocks.length > 0 ? `\n\n${blocks.join("\n\n")}` : "\n\n（此范围内没有符合条件的内容）";
		return {
			text: `${header}${body}${footer}`,
			details: { id: scanned.id, name: scanned.name, cwd: scanned.cwd, part, total, nextFrom, hasMore: nextFrom !== null },
		};
	}

	// overview
	const latest = scanned.compactions[scanned.compactions.length - 1];
	const summaryPreview = latest ? clip(latest.text, 1500) : "";
	const recentUsers = scanned.rows.filter((row) => row.kind === "user").slice(-3);
	const fileList = scanned.files.slice(0, OVERVIEW_FILES_MAX).join("、");
	const lines = [
		`会话：${scanned.name ?? info.name ?? "（无标题）"}`,
		`ID：${scanned.id}`,
		`项目：${scanned.cwd}`,
		`创建：${formatTime(scanned.created)} · 最后修改：${formatTime(info.modified)}`,
		`当前分支：用户消息 ${scanned.userCount} 条 · 助手文字回复 ${scanned.assistantCount} 条 · 压缩摘要 ${scanned.compactions.length} 条`,
		scanned.files.length > 0 ? `写/改文件（${scanned.files.length}）：${fileList}${scanned.files.length > OVERVIEW_FILES_MAX ? " 等" : ""}` : "写/改文件：未从会话中识别到",
		`首句：${clip(info.firstMessage || scanned.rows.find((row) => row.kind === "user")?.text || "", 300)}`,
	];
	const out: string[] = [`会话 ${scanned.id} · 概况`, ...lines.filter(Boolean)];
	if (latest) out.push(`最新压缩摘要（${formatTime(latest.timestamp)}，全文 ${latest.text.length} 字符）：\n${summaryPreview}`);
	if (recentUsers.length > 0) {
		out.push(`最近 ${recentUsers.length} 条用户请求：\n${recentUsers.map((row, i) => `${i + 1}. [${formatTime(row.timestamp)}] ${clip(row.text, 300)}`).join("\n")}`);
	}
	const nextStep = latest
		? `下一步：优先调用 read_past_session({ session: "${scanned.id}", part: "summaries" }) 读取压缩摘要；需要细节再用 part: "messages" 分页读取消息。`
		: `下一步：调用 read_past_session({ session: "${scanned.id}", part: "messages" }) 分页读取用户请求和助手结论。`;
	out.push(nextStep);
	return {
		text: out.join("\n\n"),
		details: { id: scanned.id, name: scanned.name, cwd: scanned.cwd, part, total: scanned.rows.length },
	};
}

export function createSessionHistoryExtension(): ExtensionFactory {
	return (pi) => {
		pi.registerTool({
			name: "list_past_sessions",
			label: "查找历史会话",
			description: "列出 FloWork 的历史会话（可按关键词过滤），用于找到并总结之前的会话内容带到当前新会话。只读，不修改任何会话。默认只查当前项目；scope:\"all\" 跨项目。",
			exposure: "model-only",
			executionMode: "sequential",
			parameters: Type.Object({
				query: Type.Optional(Type.String({ maxLength: 200, description: "按会话名、首句、id 或项目路径过滤的关键词；省略则列出最近会话。" })),
				scope: Type.Optional(Type.Union([Type.Literal("project"), Type.Literal("all")], { description: "project 仅当前项目（默认），all 全部项目。" })),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "最多返回条数，默认 15。" })),
			}),
			async execute(_id, params, _signal, _update, ctx) {
				const result = await listPastSessions(ctx.cwd, {
					query: params.query,
					scope: params.scope,
					limit: params.limit,
					excludeSessionId: ctx.sessionManager.getSessionId(),
				});
				if (result.sessions.length === 0) {
					return {
						content: [{ type: "text", text: params.query?.trim() ? `没有找到匹配「${params.query.trim()}」的历史会话。可以放宽关键词，或传 scope:\"all\" 查看其他项目。` : "当前项目没有历史会话。可以传 scope:\"all\" 查看其他项目。" }],
						details: result,
					};
				}
				const lines = result.sessions.map((item, index) => {
					const title = item.name || item.firstMessage || "（无首句）";
					return `${index + 1}. id=${item.id} | 修改=${formatTime(item.modified)} | 消息数=${item.messageCount} | 标题=${clip(title, 120)}\n   首句=${clip(item.firstMessage || "（无）", 160)}${params.scope === "all" ? `\n   项目=${item.cwd}` : ""}`;
				});
				const more = result.total > result.sessions.length ? `\n\n共 ${result.total} 个匹配，已显示前 ${result.sessions.length} 个；可用 query 缩小范围。` : `\n\n共 ${result.total} 个匹配。`;
				return {
					content: [{ type: "text", text: `历史会话（按最后修改时间倒序）：\n\n${lines.join("\n")}${more}\n\n用 read_past_session 传入上方 id 读取概况、摘要或消息。` }],
					details: result,
				};
			},
		});

		pi.registerTool({
			name: "read_past_session",
			label: "读取历史会话",
			description: "按会话 id 读取之前的历史会话（只读）。part:\"overview\"（默认）返回概况、项目、改写文件与最近用户请求；part:\"summaries\" 按字符分页读取会话内已有的压缩摘要；part:\"messages\" 按行分页读取用户消息与助手文字结论（不含 thinking、工具输出和图片 base64）。用于总结旧会话并在新会话继续。",
			exposure: "model-only",
			executionMode: "sequential",
			parameters: Type.Object({
				session: Type.String({ minLength: 1, maxLength: 160, description: "历史会话 id（来自 list_past_sessions，允许唯一前缀）。" }),
				part: Type.Optional(Type.Union([Type.Literal("overview"), Type.Literal("messages"), Type.Literal("summaries")], { description: "读取部分：overview 概况（默认）、messages 消息节选、summaries 压缩摘要。" })),
				from: Type.Optional(Type.Integer({ minimum: 0, description: "messages 为起始行号（从 0 开始）；summaries 为起始字符偏移。" })),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 24_000, description: "messages 为最多返回行数（默认 30，最大 60）；summaries 为最多返回字符数（默认 12000，最大 24000）。" })),
				role: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("user"), Type.Literal("assistant")], { description: "messages 仅返回指定角色，默认 all。" })),
			}),
			async execute(_id, params, signal, _update, ctx) {
				signal?.throwIfAborted();
				const result = await readPastSession(params.session, ctx.cwd, {
					part: params.part,
					from: params.from,
					limit: params.limit,
					role: params.role,
				});
				return { content: [{ type: "text", text: result.text }], details: result.details };
			},
		});
	};
}
