import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	TERMINAL_LOG_MAX_BYTES, TERMINAL_LOG_MAX_COUNT, TERMINAL_SNIPPET_MAX_BYTES, TERMINAL_SNIPPET_MAX_COUNT, TERMINAL_SNIPPET_MAX_NAME,
	type TerminalLog, type TerminalSnippet, type TerminalSnippetInput,
} from "@shared/terminal-extras";
import { getFloworkDataDir } from "./paths";

const MAX_SNIPPET_FILE = 2 * 1024 * 1024; // Includes JSON escaping and metadata.
const MAX_ACTIVE_LOGS = 8;
const MAX_PENDING_BYTES = 1024 * 1024;
const MAX_PENDING_CHUNKS = 512;
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const ID = new RegExp(`^${UUID}$`);
const TERMINAL_ID = "[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}";
const TERMINAL = new RegExp(`^${TERMINAL_ID}$`);
const LOG_FILE = new RegExp(`^(${TERMINAL_ID})\\.(\\d{13})\\.(${UUID})\\.log$`);

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

function assertTerminalId(id: string): void {
	if (typeof id !== "string" || !TERMINAL.test(id)) throw new Error("无效的终端 ID");
}

function assertId(id: string): void {
	if (typeof id !== "string" || !ID.test(id)) throw new Error("无效的记录 ID");
}

function normalizeSnippet(input: unknown): TerminalSnippetInput {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("无效的命令片段");
	const { name, command, ...extra } = input as Record<string, unknown>;
	if (Object.keys(extra).length) throw new Error("命令片段包含不支持的字段");
	if (typeof name !== "string" || name.length > TERMINAL_SNIPPET_MAX_NAME || /[\x00-\x1f\x7f-\x9f]/.test(name) || !name.trim()) throw new Error("片段名称无效或过长");
	if (typeof command !== "string" || command.length > TERMINAL_SNIPPET_MAX_BYTES * 2) throw new Error("片段命令无效或过长");
	const normalized = command.replaceAll("\r\n", "\n");
	if (Buffer.byteLength(normalized, "utf8") > TERMINAL_SNIPPET_MAX_BYTES || /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(normalized) || !normalized.trim()) throw new Error("片段命令为空、过长或包含不支持的控制字符");
	return { name: name.trim(), command: normalized };
}

type ClosedStatus = "stopped" | "limited" | "error";
type Recording = {
	log: TerminalLog;
	file: FileHandle;
	accepted: number;
	pendingBytes: number;
	pendingChunks: number;
	work: Promise<void>;
	closing?: Promise<void>;
};

/** Owned by one backend. Only its trusted PTY output hook can write logs. */
export class TerminalExtrasManager {
	private readonly root: string;
	private readonly snippetsFile: string;
	private readonly logsDir: string;
	private readonly recordings = new Map<string, Recording>();
	private readonly lastFailures = new Map<string, "limited" | "error">();
	private snippetQueue: Promise<unknown> = Promise.resolve();
	private logQueue: Promise<unknown> = Promise.resolve();
	private disposed = false;

	constructor(private readonly options: { isTerminalActive: (terminalId: string) => boolean; dataDir?: string }) {
		this.root = resolve(options.dataDir ?? getFloworkDataDir());
		this.snippetsFile = join(this.root, "terminal-snippets.json");
		this.logsDir = join(this.root, "terminal-logs");
	}

	private assertOpen(): void {
		if (this.disposed) throw new Error("终端片段与日志服务已关闭");
	}

	private serial<T>(kind: "snippetQueue" | "logQueue", fn: () => Promise<T>): Promise<T> {
		const next = this[kind].then(() => { this.assertOpen(); return fn(); });
		this[kind] = next.catch(() => undefined);
		return next;
	}

	private async readSnippets(): Promise<TerminalSnippet[]> {
		try {
			const stat = await lstat(this.snippetsFile);
			if (!stat.isFile() || stat.size > MAX_SNIPPET_FILE) throw new Error();
			const file = await open(this.snippetsFile, "r");
			let text: string;
			try {
				const buffer = Buffer.allocUnsafe(stat.size + 1);
				let size = 0;
				while (size < buffer.length) {
					const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
					if (!bytesRead) break;
					size += bytesRead;
				}
				if (size > stat.size) throw new Error();
				text = buffer.toString("utf8", 0, size);
			} finally { await file.close(); }
			const state = JSON.parse(text);
			if (state?.version !== 1 || !Array.isArray(state.snippets) || state.snippets.length > TERMINAL_SNIPPET_MAX_COUNT) throw new Error();
			const ids = new Set<string>();
			return state.snippets.map((raw: TerminalSnippet) => {
				const { id, ...input } = raw;
				assertId(id);
				if (ids.has(id)) throw new Error();
				ids.add(id);
				return { id, ...normalizeSnippet(input) };
			});
		} catch (error) {
			if (missing(error)) return [];
			throw new Error("无法读取命令片段配置；请备份并检查 terminal-snippets.json");
		}
	}

	private async saveSnippets(snippets: TerminalSnippet[]): Promise<void> {
		const text = `${JSON.stringify({ version: 1, snippets })}\n`;
		if (Buffer.byteLength(text) > MAX_SNIPPET_FILE) throw new Error("命令片段配置已达到大小上限");
		await mkdir(this.root, { recursive: true, mode: 0o700 });
		const temp = `${this.snippetsFile}.${randomUUID()}.tmp`;
		const file = await open(temp, "wx", 0o600);
		try {
			try { await file.writeFile(text, "utf8"); await file.sync(); }
			finally { await file.close(); }
			await rename(temp, this.snippetsFile);
		} finally { await unlink(temp).catch(() => undefined); }
	}

	listSnippets(): Promise<TerminalSnippet[]> {
		return this.serial("snippetQueue", () => this.readSnippets());
	}

	createSnippet(input: unknown): Promise<TerminalSnippet> {
		return this.serial("snippetQueue", async () => {
			const item = { id: randomUUID(), ...normalizeSnippet(input) };
			const snippets = await this.readSnippets();
			if (snippets.length >= TERMINAL_SNIPPET_MAX_COUNT) throw new Error("已达到片段数量上限，请先删除不需要的片段");
			await this.saveSnippets([...snippets, item]);
			return item;
		});
	}

	updateSnippet(id: string, input: unknown): Promise<TerminalSnippet> {
		return this.serial("snippetQueue", async () => {
			assertId(id);
			const item = { id, ...normalizeSnippet(input) };
			const snippets = await this.readSnippets();
			const index = snippets.findIndex((snippet) => snippet.id === id);
			if (index < 0) throw new Error("命令片段不存在，可能已被删除");
			snippets[index] = item;
			await this.saveSnippets(snippets);
			return item;
		});
	}

	removeSnippet(id: string): Promise<null> {
		return this.serial("snippetQueue", async () => {
			assertId(id);
			const snippets = await this.readSnippets();
			const next = snippets.filter((snippet) => snippet.id !== id);
			if (next.length !== snippets.length) await this.saveSnippets(next);
			return null;
		});
	}

	private async scanLogs(terminalId?: string): Promise<{ path: string; log: TerminalLog }[]> {
		let names: string[];
		try {
			if (!(await lstat(this.logsDir)).isDirectory()) throw new Error("终端日志目录无效");
			names = await readdir(this.logsDir);
		} catch (error) {
			if (missing(error)) return [];
			throw error;
		}
		const logs: { path: string; log: TerminalLog }[] = [];
		for (const name of names) {
			const [, owner, timestamp, id] = LOG_FILE.exec(name) ?? [];
			if (!owner || !timestamp || !id || (terminalId !== undefined && owner !== terminalId)) continue;
			const path = join(this.logsDir, name);
			const stat = await lstat(path).catch(error => { if (!missing(error)) throw error; });
			if (!stat?.isFile() || stat.nlink !== 1) continue;
			const active = this.recordings.get(owner);
			const bytes = stat.size;
			const status = active?.log.id === id ? active.log.status : this.lastFailures.get(id) ?? (bytes >= TERMINAL_LOG_MAX_BYTES ? "limited" : "stopped");
			logs.push({ path, log: { id, terminalId: owner, startedAt: Number(timestamp), bytes, status } });
		}
		return logs;
	}

	listLogs(terminalId?: string): Promise<TerminalLog[]> {
		return this.serial("logQueue", async () => {
			if (terminalId !== undefined) assertTerminalId(terminalId);
			return (await this.scanLogs(terminalId)).map(({ log }) => log).sort((a, b) => b.startedAt - a.startedAt);
		});
	}

	startLog(terminalId: string): Promise<TerminalLog> {
		return this.serial("logQueue", async () => {
			assertTerminalId(terminalId);
			this.assertTerminalActive(terminalId);
			const previous = this.recordings.get(terminalId);
			if (previous && !previous.closing) return { ...previous.log };
			await previous?.closing;
			if (this.recordings.size >= MAX_ACTIVE_LOGS) throw new Error("同时录制的终端过多，请先停止其他记录");
			await mkdir(this.logsDir, { recursive: true, mode: 0o700 });
			const logs = await this.scanLogs();
			// Reserve a full per-file allowance for every managed slot, including active writers.
			const reserved = logs.reduce((sum, { log }) => sum + Math.max(log.bytes, TERMINAL_LOG_MAX_BYTES), 0);
			if (reserved + TERMINAL_LOG_MAX_BYTES > TERMINAL_LOG_MAX_COUNT * TERMINAL_LOG_MAX_BYTES) {
				throw new Error("终端日志已达到存储上限，请先删除不需要的日志");
			}
			this.assertTerminalActive(terminalId);
			const log: TerminalLog = { terminalId, id: randomUUID(), startedAt: Date.now(), bytes: 0, status: "recording" };
			const path = join(this.logsDir, `${terminalId}.${String(log.startedAt).padStart(13, "0")}.${log.id}.log`);
			const file = await open(path, "wx", 0o600);
			try { this.assertTerminalActive(terminalId); }
			catch (error) {
				await file.close().catch(() => undefined);
				await unlink(path).catch(() => undefined);
				throw error;
			}
			this.recordings.set(terminalId, { log, file, accepted: 0, pendingBytes: 0, pendingChunks: 0, work: Promise.resolve() });
			return { ...log };
		});
	}

	private assertTerminalActive(id: string): void {
		this.assertOpen();
		if (!this.options.isTerminalActive(id)) throw new Error("终端不存在或已退出");
	}

	/** Fan out existing terminal_data only. Never waits on disk or throws I/O errors into the PTY. */
	output(terminalId: string, data: string): void {
		const recording = this.recordings.get(terminalId);
		if (this.disposed || !recording || recording.closing || !data) return;
		const allowed = Math.min(TERMINAL_LOG_MAX_BYTES - recording.accepted, MAX_PENDING_BYTES - recording.pendingBytes);
		if (allowed <= 0 || recording.pendingChunks >= MAX_PENDING_CHUNKS) { void this.finish(recording, "limited"); return; }
		const text = data.slice(0, allowed + 1);
		const bytes = Buffer.byteLength(text);
		const chunk = Buffer.allocUnsafe(Math.min(allowed, bytes));
		const length = chunk.write(text, "utf8"); // No partial UTF-8 character at the cap.
		if (length) {
			recording.accepted += length;
			recording.pendingBytes += chunk.length;
			recording.pendingChunks++;
			recording.work = recording.work.then(async () => {
				try {
					if (recording.log.status !== "error") {
						let offset = 0;
						while (offset < length) {
							const { bytesWritten } = await recording.file.write(chunk, offset, length - offset, null);
							if (!bytesWritten) throw new Error();
							offset += bytesWritten;
							recording.log.bytes += bytesWritten;
						}
					}
				} catch {
					recording.log.status = "error";
					void this.finish(recording, "error");
				} finally {
					recording.pendingBytes -= chunk.length;
					recording.pendingChunks--;
				}
			});
		}
		if (length < bytes || text.length < data.length || recording.accepted >= TERMINAL_LOG_MAX_BYTES) void this.finish(recording, "limited");
	}

	private finish(recording: Recording, reason: ClosedStatus): Promise<void> {
		if (!recording.closing) {
			recording.log.status = reason;
			recording.closing = recording.work.then(async () => {
				try { await recording.file.close(); }
				catch { recording.log.status = "error"; }
				const { id, terminalId, status } = recording.log;
				if (status === "limited" || status === "error") {
					this.lastFailures.set(id, status);
					const oldest = this.lastFailures.keys().next().value;
					if (oldest !== undefined && this.lastFailures.size > TERMINAL_LOG_MAX_COUNT) this.lastFailures.delete(oldest);
				}
				this.recordings.delete(terminalId);
			});
		}
		return recording.closing;
	}

	/** Call after the terminal is removed from the backend's active registry. */
	terminalEnded(terminalId: string): Promise<void> {
		const recording = this.recordings.get(terminalId);
		return recording ? this.finish(recording, "stopped") : Promise.resolve();
	}

	stopLog(terminalId: string): Promise<null> {
		return this.serial("logQueue", async () => {
			assertTerminalId(terminalId);
			await this.terminalEnded(terminalId);
			return null;
		});
	}

	private async requireLog(terminalId: string, id: string): Promise<string> {
		assertTerminalId(terminalId);
		assertId(id);
		const entry = (await this.scanLogs(terminalId)).find(({ log }) => log.id === id);
		if (!entry) throw new Error("终端日志不存在，可能已被删除");
		return entry.path;
	}

	/** For the trusted host's reveal callback only; never return this path over IPC. */
	resolveLogPath(terminalId: string, id: string): Promise<string> {
		return this.serial("logQueue", () => this.requireLog(terminalId, id));
	}

	removeLog(terminalId: string, id: string): Promise<null> {
		return this.serial("logQueue", async () => {
			const path = await this.requireLog(terminalId, id);
			const recording = this.recordings.get(terminalId);
			if (recording?.log.id === id) {
				if (!recording.closing) throw new Error("请先停止记录，再删除终端日志");
				await recording.closing;
			}
			await unlink(path);
			this.lastFailures.delete(id);
			return null;
		});
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		await Promise.all([this.snippetQueue, this.logQueue, ...[...this.recordings.values()].map((recording) => this.finish(recording, "stopped"))]);
	}
}
