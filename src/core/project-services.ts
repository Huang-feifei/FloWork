import { randomUUID } from "node:crypto";
import type { ProjectService } from "../shared/project-services";
import { launchProjectService, type ProjectServiceProcess } from "./project-service-process";

const ACTIVE_LIMIT = 24;
const PROJECT_ACTIVE_LIMIT = 8;
const HISTORY_LIMIT = 64;
const PROJECT_HISTORY_LIMIT = 16;
const LOG_LIMIT = 64 * 1024;
const START_MS = 20_000; // Windows PowerShell compiles the bundled supervisor on startup.
const STOP_MS = 10_000;

/** Fixed-size byte ring, allocated only for services that write output. */
class LogTail {
	private bytes?: Buffer;
	private end = 0;
	private size = 0;
	private truncated = false;

	append(chunk: Buffer) {
		const bytes = this.bytes ??= Buffer.allocUnsafe(LOG_LIMIT);
		this.truncated ||= this.size + chunk.length > LOG_LIMIT;
		if (chunk.length >= LOG_LIMIT) {
			chunk.copy(bytes, 0, chunk.length - LOG_LIMIT);
			this.end = 0;
			this.size = LOG_LIMIT;
			return;
		}
		const first = Math.min(chunk.length, LOG_LIMIT - this.end);
		chunk.copy(bytes, this.end, 0, first);
		if (first < chunk.length) chunk.copy(bytes, 0, first);
		this.end = (this.end + chunk.length) % LOG_LIMIT;
		this.size = Math.min(LOG_LIMIT, this.size + chunk.length);
	}

	text(): string {
		if (!this.bytes) return "";
		const data = this.size < LOG_LIMIT ? this.bytes.subarray(0, this.end)
			: this.end === 0 ? this.bytes
			: Buffer.concat([this.bytes.subarray(this.end), this.bytes.subarray(0, this.end)]);
		let start = 0;
		// Skip a UTF-8 continuation byte sequence cut by the ring boundary.
		if (this.truncated) while (start < data.length && ((data[start] ?? 0) & 0xc0) === 0x80) start++;
		return (this.truncated ? "[较早的输出已截断]\n" : "") + data.toString("utf8", start);
	}
}

interface Entry {
	info: ProjectService;
	log: LogTail;
	control?: ProjectServiceProcess;
	stopping?: Promise<void>;
	discard?: boolean;
}

function deadline<T>(task: Promise<T>, ms: number, message: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), ms);
		void task.then((value) => { clearTimeout(timer); resolve(value); }, (error: unknown) => { clearTimeout(timer); reject(error); });
	});
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export class ProjectServiceManager {
	private readonly entries = new Map<string, Entry>();
	private readonly history = new Set<Entry>(); // insertion order is exit order
	private readonly removals = new Map<string, Promise<void>>();
	private closed = false;
	private shutdownTask?: Promise<void>;

	constructor(private readonly changed: (projectId: string) => void) {}

	async start(projectId: string, cwd: string, command: string, source: ProjectService["source"]): Promise<ProjectService> {
		if (this.closed || this.removals.has(projectId)) throw new Error("项目服务正在清理，不能启动新服务");
		if (!command.trim() || command.includes("\0") || command.length > 16_384) throw new Error("无效或过长的项目服务命令");
		const active = [...this.entries.values()].filter(({ info }) => info.status !== "exited");
		if (active.length >= ACTIVE_LIMIT || active.filter(({ info }) => info.projectId === projectId).length >= PROJECT_ACTIVE_LIMIT) {
			throw new Error("已达到项目服务并发上限，请先停止不再使用的服务");
		}

		const info: ProjectService = { id: randomUUID(), projectId, command, source, pid: 0, startedAt: Date.now(), status: "running", exitCode: null };
		const log = new LogTail();
		const control = launchProjectService(cwd, command, (chunk) => log.append(chunk));
		const entry: Entry = { info, log, control };
		this.entries.set(info.id, entry);
		void control.completed.then((exitCode) => {
			info.status = "exited";
			info.exitCode = exitCode;
			entry.control = undefined;
			if (entry.discard) this.entries.delete(info.id);
			else if (info.pid) this.finish(entry);
		}, (error: unknown) => {
			log.append(Buffer.from(`\n[FloWork] ${errorText(error)}\n`));
			info.status = "stopping"; // unconfirmed: keep ownership, do not claim exit
			if (info.pid) this.notify(projectId);
		});

		try {
			const pid = await deadline(control.ready, START_MS, "等待项目服务启动超时");
			if (entry.stopping || this.closed || this.removals.has(projectId)) throw new Error("项目服务启动已取消");
			info.pid = pid;
			if (info.status === "exited") this.finish(entry);
			else this.notify(projectId);
			return { ...info };
		} catch (error) {
			entry.discard = true;
			try {
				await this.stopEntry(entry);
			} catch (cleanupError) {
				throw new Error(`无法启动项目服务：${errorText(error)}；${errorText(cleanupError)}`, { cause: cleanupError });
			}
			this.entries.delete(info.id);
			const detail = log.text().trim().slice(-512);
			throw new Error(`无法启动项目服务：${errorText(error)}${detail ? `（${detail}）` : ""}`, { cause: error });
		}
	}

	list(projectId: string): ProjectService[] {
		return [...this.entries.values()].reverse().flatMap(({ info }) => info.pid && info.projectId === projectId ? [{ ...info }] : []);
	}

	log(projectId: string, id: string): string {
		const entry = this.find(projectId, id);
		if (!entry) throw new Error("项目服务不存在");
		return entry.log.text();
	}

	async stop(projectId: string, id: string): Promise<void> {
		const entry = this.find(projectId, id);
		if (entry) await this.stopEntry(entry);
	}

	removeProject(projectId: string): Promise<void> {
		const current = this.removals.get(projectId);
		if (current) return current;
		const removal = Promise.resolve().then(() => this.clean((entry) => entry.info.projectId === projectId))
			.finally(() => this.removals.delete(projectId));
		this.removals.set(projectId, removal);
		return removal;
	}

	shutdown(): Promise<void> {
		this.closed = true;
		return this.shutdownTask ??= Promise.resolve().then(() => this.clean(() => true))
			.finally(() => { this.shutdownTask = undefined; });
	}

	private find(projectId: string, id: string): Entry | undefined {
		const entry = this.entries.get(id);
		return entry?.info.pid && entry.info.projectId === projectId ? entry : undefined;
	}

	private stopEntry(entry: Entry): Promise<void> {
		if (!entry.control) return Promise.resolve();
		if (entry.stopping) return entry.stopping;
		const { info, control } = entry;
		control.requestStop();
		entry.stopping = deadline(control.completed, STOP_MS, "等待停止项目服务超时，尚未确认进程树已退出")
			.then(() => undefined).finally(() => { entry.stopping = undefined; });
		if (info.status === "running") {
			info.status = "stopping";
			if (info.pid) this.notify(info.projectId);
		}
		return entry.stopping;
	}

	private async clean(matches: (entry: Entry) => boolean): Promise<void> {
		const entries = [...this.entries.values()].filter(matches);
		const outcomes = await Promise.allSettled(entries.map((entry) => this.stopEntry(entry)));
		const failures: unknown[] = [];
		const changed = new Set<string>();
		for (const [index, outcome] of outcomes.entries()) {
			if (outcome.status === "rejected") { failures.push(outcome.reason); continue; }
			const entry = entries[index]!;
			this.history.delete(entry);
			if (this.entries.delete(entry.info.id) && entry.info.pid) changed.add(entry.info.projectId);
		}
		for (const projectId of changed) this.notify(projectId);
		if (failures.length) {
			throw new AggregateError(failures, `未能确认 ${failures.length} 个项目服务停止：${failures.map(errorText).join("；")}`);
		}
	}

	private finish(entry: Entry) {
		this.history.add(entry);
		const projectId = entry.info.projectId;
		const changed = new Set([projectId]);
		const projectHistory = [...this.history].filter(({ info }) => info.projectId === projectId);
		const excess = projectHistory.slice(0, Math.max(0, projectHistory.length - PROJECT_HISTORY_LIMIT));
		for (const old of excess) this.evict(old, changed);
		for (const old of this.history) {
			if (this.history.size <= HISTORY_LIMIT) break;
			this.evict(old, changed);
		}
		for (const id of changed) this.notify(id);
	}

	private evict(entry: Entry, changed: Set<string>) {
		this.history.delete(entry);
		this.entries.delete(entry.info.id);
		changed.add(entry.info.projectId);
	}

	private notify(projectId: string) {
		try { this.changed(projectId); }
		catch (error) { console.error("[project-services] change callback failed", error); }
	}
}
