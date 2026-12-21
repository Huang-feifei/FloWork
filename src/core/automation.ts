import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
	AutomationState, BatchRun, BatchRunItem, BatchTask, BatchTaskInput, ScheduleSpec, ScheduledRun, ScheduledTask, ScheduledTaskInput,
} from "@shared/automation";
import type { SessionEvent, SessionState } from "@shared/protocol";
import { getFloworkDataDir } from "./paths";
import type { WorkerManager } from "./worker-manager";

export interface AutomationProject { id: string; name: string; path: string; hostId?: string; missing?: boolean }
type ProjectLookup = (id: string) => Promise<AutomationProject | undefined>;
type NoticeLevel = "info" | "warning" | "error";
interface Host {
	lookupProject: ProjectLookup;
	workers: WorkerManager;
	changed: () => void;
	notice: (level: NoticeLevel, text: string) => void;
}

interface StoredState extends AutomationState { version: 1 }
const EMPTY_STATE: AutomationState = { schedules: [], scheduleRuns: [], batches: [], batchRuns: [] };
const RUN_LIMIT = 200;
const BATCH_RUN_LIMIT = 50;
const MAX_PROMPT = 20_000;
const MAX_CONCURRENCY = 4;
const MAX_BATCH_PROJECTS = 30;
const SCHEDULE_MIN_INTERVAL = 1;
const SCHEDULE_MAX_INTERVAL = 525_600;
const TASK_TIMEOUT_MS = 10 * 60_000;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function clone<T>(value: T): T {
	return structuredClone(value);
}

function parseTime(value: string): { hour: number; minute: number } | null {
	const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
	return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null;
}

function parseCronField(raw: string, min: number, max: number): Set<number> {
	if (!/^[\d*,\-/]+$/.test(raw) || !raw) throw new Error(`无效的 Cron 字段：${raw}`);
	const out = new Set<number>();
	for (const part of raw.split(",")) {
		const [range, stepText] = part.split("/");
		const step = stepText === undefined ? 1 : Number(stepText);
		if (!Number.isInteger(step) || step < 1 || step > max - min + 1 || !range) throw new Error(`无效的 Cron 步长：${raw}`);
		let start = min;
		let end = max;
		if (range !== "*") {
			const bounds = range.split("-");
			if (bounds.length === 1) { start = Number(bounds[0]); end = start; }
			else if (bounds.length === 2) { start = Number(bounds[0]); end = Number(bounds[1]); }
			else throw new Error(`无效的 Cron 范围：${raw}`);
		}
		if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) throw new Error(`Cron 超出范围：${raw}`);
		for (let n = start; n <= end; n += step) out.add(n);
	}
	return out;
}

function parseCron(expression: string): { minutes: Set<number>; hours: Set<number>; days: Set<number>; months: Set<number>; weekdays: Set<number>; domAny: boolean; dowAny: boolean } {
	const fields = expression.trim().split(/\s+/);
	if (fields.length !== 5) throw new Error("Cron 表达式需要 5 个字段：分 时 日 月 周。");
	const [minute, hour, day, month, weekday] = fields;
	if (minute === undefined || hour === undefined || day === undefined || month === undefined || weekday === undefined) throw new Error("无效的 Cron 表达式。");
	const weekdaysRaw = parseCronField(weekday, 0, 7);
	const weekdays = new Set([...weekdaysRaw].map((value) => value === 7 ? 0 : value));
	return {
		minutes: parseCronField(minute, 0, 59), hours: parseCronField(hour, 0, 23), days: parseCronField(day, 1, 31),
		months: parseCronField(month, 1, 12), weekdays, domAny: day === "*", dowAny: weekday === "*",
	};
}

/** 计算下一次执行时间；返回 null 表示一次任务已过期或 Cron 在搜索范围内无匹配。 */
export function nextRunTime(spec: ScheduleSpec, after: number): number | null {
	if (!Number.isFinite(after)) throw new Error("无效的当前时间。");
	if (spec.type === "once") {
		if (!Number.isFinite(spec.at) || spec.at <= 0) throw new Error("无效的单次执行时间。");
		return spec.at > after ? spec.at : null;
	}
	if (spec.type === "interval") {
		if (!Number.isFinite(spec.minutes) || !Number.isInteger(spec.minutes) || spec.minutes < SCHEDULE_MIN_INTERVAL || spec.minutes > SCHEDULE_MAX_INTERVAL) throw new Error("间隔分钟数需为 1–525600 的整数。");
		const interval = spec.minutes * 60_000;
		const start = spec.startAt !== undefined && Number.isFinite(spec.startAt) ? spec.startAt : after;
		if (start > after) return Math.floor(start);
		return Math.floor(start + Math.ceil((after - start + 1) / interval) * interval);
	}
	if (spec.type === "daily") {
		const time = parseTime(spec.time);
		if (!time) throw new Error("时间格式需为 HH:MM。");
		const start = new Date(after);
		for (let offset = 0; offset <= 2; offset++) {
			const candidate = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset, time.hour, time.minute, 0, 0);
			if (candidate.getTime() > after) return candidate.getTime();
		}
		return null;
	}
	if (spec.type === "weekly") {
		if (!Number.isInteger(spec.weekday) || spec.weekday < 0 || spec.weekday > 6) throw new Error("星期需为 0–6（0 为周日）。");
		const time = parseTime(spec.time);
		if (!time) throw new Error("时间格式需为 HH:MM。");
		const start = new Date(after);
		for (let offset = 0; offset <= 8; offset++) {
			const candidate = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset, time.hour, time.minute, 0, 0);
			if (candidate.getTime() > after && candidate.getDay() === spec.weekday) return candidate.getTime();
		}
		return null;
	}
	if (spec.type === "cron") {
		if (typeof spec.expression !== "string" || spec.expression.length > 120) throw new Error("无效的 Cron 表达式。");
		const cron = parseCron(spec.expression);
		const cursor = new Date(Math.floor(after / 60_000) * 60_000 + 60_000);
		const limit = after + 370 * 24 * 60 * 60_000;
		while (cursor.getTime() <= limit) {
			if (cron.months.has(cursor.getMonth() + 1) && cron.hours.has(cursor.getHours()) && cron.minutes.has(cursor.getMinutes())) {
				const domMatch = cron.days.has(cursor.getDate());
				const dowMatch = cron.weekdays.has(cursor.getDay());
				const dayMatch = cron.domAny && cron.dowAny ? true : cron.domAny ? dowMatch : cron.dowAny ? domMatch : domMatch || dowMatch;
				if (dayMatch) return cursor.getTime();
			}
			cursor.setMinutes(cursor.getMinutes() + 1);
		}
		throw new Error("Cron 表达式在一年内没有可执行时间。");
	}
	throw new Error("不支持的定时方式。");
}

function validateSchedule(spec: unknown): ScheduleSpec {
	if (!spec || typeof spec !== "object" || !("type" in spec)) throw new Error("无效的定时配置。");
	const value = spec as ScheduleSpec;
	if (value.type === "once") {
		if (!Number.isFinite(value.at) || value.at <= Date.now()) throw new Error("单次执行时间必须晚于当前时间。");
		return { type: "once", at: Math.floor(value.at) };
	}
	if (value.type === "interval") {
		const minutes = Number(value.minutes);
		if (!Number.isInteger(minutes) || minutes < SCHEDULE_MIN_INTERVAL || minutes > SCHEDULE_MAX_INTERVAL) throw new Error("间隔分钟数需为 1–525600 的整数。");
		if (value.startAt !== undefined && !Number.isFinite(value.startAt)) throw new Error("无效的开始时间。");
		return { type: "interval", minutes, ...(value.startAt !== undefined ? { startAt: Math.floor(value.startAt) } : {}) };
	}
	if (value.type === "daily") {
		if (!parseTime(value.time)) throw new Error("时间格式需为 HH:MM。");
		return { type: "daily", time: value.time };
	}
	if (value.type === "weekly") {
		if (!Number.isInteger(value.weekday) || value.weekday < 0 || value.weekday > 6) throw new Error("星期需为 0–6。");
		if (!parseTime(value.time)) throw new Error("时间格式需为 HH:MM。");
		return { type: "weekly", weekday: value.weekday, time: value.time };
	}
	if (value.type === "cron") {
		if (typeof value.expression !== "string") throw new Error("无效的 Cron 表达式。");
		const normalized = value.expression.trim().replace(/\s+/g, " ");
		nextRunTime({ type: "cron", expression: normalized }, Date.now());
		return { type: "cron", expression: normalized };
	}
	throw new Error("不支持的定时方式。");
}

function validatePrompt(value: unknown): string {
	if (typeof value !== "string") throw new Error("任务提示词必须是文本。");
	const prompt = value.trim();
	if (!prompt) throw new Error("任务提示词不能为空。");
	if (prompt.length > MAX_PROMPT) throw new Error(`任务提示词不能超过 ${MAX_PROMPT} 个字符。`);
	return prompt;
}

function validateName(value: unknown): string {
	if (typeof value !== "string") throw new Error("名称必须是文本。");
	const name = value.trim();
	if (!name || name.length > 80) throw new Error("名称长度需为 1–80 个字符。");
	return name;
}

function normalizeState(raw: unknown): AutomationState {
	const input = (raw && typeof raw === "object" ? raw : {}) as Partial<StoredState>;
	const arrays = <T>(value: unknown): T[] => Array.isArray(value) ? value as T[] : [];
	const schedules = arrays<ScheduledTask>(input.schedules).filter((task) => task && typeof task.id === "string" && task.schedule && typeof task.prompt === "string" && typeof task.projectId === "string").slice(0, 100);
	const scheduleRuns = arrays<ScheduledRun>(input.scheduleRuns)
		.filter((run) => run && typeof run.id === "string")
		.map((run) => run.status === "running" ? { ...run, status: "error" as const, endedAt: Date.now(), error: "应用关闭前任务未完成" } : run)
		.slice(0, RUN_LIMIT);
	const batches = arrays<BatchTask>(input.batches).filter((task) => task && typeof task.id === "string" && Array.isArray(task.projectIds) && typeof task.prompt === "string").slice(0, 100);
	const batchRuns = arrays<BatchRun>(input.batchRuns)
		.filter((run) => run && typeof run.id === "string" && Array.isArray(run.items))
		.map((run) => {
			if (run.status !== "running") return run;
			const items = run.items.map((item) => item.status === "running" ? { ...item, status: "error" as const, endedAt: Date.now(), error: "应用关闭前任务未完成" } : item.status === "queued" ? { ...item, status: "cancelled" as const, endedAt: Date.now(), error: "应用关闭前未执行" } : item);
			return { ...run, status: "cancelled" as const, endedAt: Date.now(), items };
		}).slice(0, BATCH_RUN_LIMIT);
	return { schedules, scheduleRuns, batches, batchRuns };
}

export class AutomationManager {
	readonly ready: Promise<void>;
	private state: AutomationState = clone(EMPTY_STATE);
	private readonly file = join(getFloworkDataDir(), "automation.json");
	private readonly runningSchedules = new Set<string>();
	private readonly activeBatches = new Map<string, AbortController>();
	private timer: ReturnType<typeof setInterval> | undefined;
	private saveChain: Promise<void> = Promise.resolve();
	private ticking = false;
	private disposed = false;

	constructor(private readonly host: Host) {
		this.ready = this.load();
		this.timer = setInterval(() => void this.tick(), 15_000);
		this.timer.unref?.();
		void this.ready.then(() => this.tick()).catch(() => undefined);
	}

	private async load(): Promise<void> {
		try {
			const raw = JSON.parse(await readFile(this.file, "utf8")) as unknown;
			this.state = normalizeState(raw);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("[flowork] 定时/批量任务记录读取失败，使用空记录", errorText(error));
			this.state = clone(EMPTY_STATE);
		}
	}

	private persist(): Promise<void> {
		const data = `${JSON.stringify({ version: 1, ...this.state }, null, "\t")}\n`;
		const file = this.file;
		const run = async () => {
			await mkdir(dirname(file), { recursive: true, mode: 0o700 });
			const temp = `${file}.tmp`;
			await writeFile(temp, data, { encoding: "utf8", mode: 0o600 });
			await rename(temp, file);
		};
		const next = this.saveChain.then(run, run);
		this.saveChain = next.catch(() => undefined);
		return next;
	}

	private changed(): void { this.host.changed(); }

	private snapshot(): AutomationState { return clone(this.state); }

	async stateSnapshot(): Promise<AutomationState> {
		await this.ready;
		return this.snapshot();
	}

	async saveSchedule(id: string | undefined, input: ScheduledTaskInput): Promise<AutomationState> {
		await this.ready;
		if (!input || typeof input !== "object") throw new Error("无效的定时任务配置。");
		const name = validateName(input.name);
		const prompt = validatePrompt(input.prompt);
		const project = await this.project(input.projectId);
		const schedule = validateSchedule(input.schedule);
		const existing = id ? this.state.schedules.find((task) => task.id === id) : undefined;
		if (id && !existing) throw new Error("定时任务不存在。");
		const now = Date.now();
		const nextRunAt = input.enabled ? nextRunTime(schedule, now) : null;
		if (input.enabled && nextRunAt === null) throw new Error("单次执行时间已过期，或无法计算下一次执行时间。");
		const base: ScheduledTask = existing ?? { id: randomUUID(), createdAt: now, lastSessionFile: undefined } as ScheduledTask;
		const task: ScheduledTask = {
			...base, name, projectId: project.id, prompt, schedule, continueSession: !!input.continueSession, enabled: !!input.enabled,
			nextRunAt, updatedAt: now,
			...(existing && existing.projectId === project.id ? {} : { lastSessionFile: undefined }),
		};
		if (existing) Object.assign(this.state.schedules, this.state.schedules.map((item) => item.id === existing.id ? task : item));
		else this.state.schedules.unshift(task);
		await this.persist();
		this.changed();
		return this.snapshot();
	}

	private async project(projectId: unknown): Promise<AutomationProject> {
		if (typeof projectId !== "string" || !projectId) throw new Error("请选择项目。");
		const project = await this.host.lookupProject(projectId);
		if (!project) throw new Error("未找到项目。");
		if (project.hostId) throw new Error("定时与批量任务仅支持本地项目。");
		if (project.missing) throw new Error("项目目录不存在。");
		return project;
	}

	async removeSchedule(id: string): Promise<AutomationState> {
		await this.ready;
		if (this.runningSchedules.has(id)) throw new Error("定时任务正在运行，请等待完成后再删除。");
		this.state.schedules = this.state.schedules.filter((task) => task.id !== id);
		await this.persist();
		this.changed();
		return this.snapshot();
	}

	async runSchedule(id: string): Promise<AutomationState> {
		await this.ready;
		const task = this.state.schedules.find((item) => item.id === id);
		if (!task) throw new Error("定时任务不存在。");
		if (this.runningSchedules.has(id)) throw new Error("定时任务正在运行。");
		this.startScheduleRun(clone(task), true);
		await this.persist();
		this.changed();
		return this.snapshot();
	}

	private startScheduleRun(task: ScheduledTask, _manual: boolean): void {
		if (this.runningSchedules.has(task.id)) return;
		this.runningSchedules.add(task.id);
		const run: ScheduledRun = {
			id: randomUUID(), taskId: task.id, taskName: task.name, projectId: task.projectId,
			startedAt: Date.now(), status: "running", output: "",
		};
		this.state.scheduleRuns.unshift(run);
		this.state.scheduleRuns = this.state.scheduleRuns.slice(0, RUN_LIMIT);
		void this.executeSchedule(task, run);
	}

	private async executeSchedule(task: ScheduledTask, run: ScheduledRun): Promise<void> {
		try {
			const project = await this.project(task.projectId);
			const result = await this.runPrompt(project, task.prompt, {
				timeoutMs: TASK_TIMEOUT_MS,
				sessionPath: task.continueSession && task.lastSessionFile && existsSync(task.lastSessionFile) ? task.lastSessionFile : undefined,
			});
			run.endedAt = Date.now();
			run.status = result.status;
			run.output = result.output;
			run.error = result.error;
			const current = this.state.schedules.find((item) => item.id === task.id);
			if (current && task.continueSession && result.sessionPath) current.lastSessionFile = result.sessionPath;
			if (result.status === "ok") this.host.notice("info", `定时任务「${task.name}」执行完成${result.output ? `：${result.output.slice(0, 120)}` : ""}`);
			else this.host.notice(result.status === "blocked" ? "warning" : "error", `定时任务「${task.name}」${result.status}${result.error ? `：${result.error}` : ""}`);
		} catch (error) {
			run.endedAt = Date.now();
			run.status = "error";
			run.error = errorText(error);
			this.host.notice("error", `定时任务「${task.name}」失败：${run.error}`);
		} finally {
			this.runningSchedules.delete(task.id);
			await this.persist().catch(() => undefined);
			this.changed();
		}
	}

	private async tick(): Promise<void> {
		if (this.disposed || this.ticking) return;
		this.ticking = true;
		try {
			await this.ready;
			const now = Date.now();
			let changed = false;
			for (const task of this.state.schedules) {
				if (!task.enabled) continue;
				if (task.nextRunAt === null || !Number.isFinite(task.nextRunAt)) {
					try { task.nextRunAt = nextRunTime(task.schedule, now); }
					catch (error) { task.nextRunAt = null; task.enabled = false; this.host.notice("error", `定时任务「${task.name}」配置错误：${errorText(error)}`); }
					changed = true;
					continue;
				}
				if (task.nextRunAt > now || this.runningSchedules.has(task.id)) continue;
				try {
					const current = clone(task);
					if (task.schedule.type === "once") { task.enabled = false; task.nextRunAt = null; }
					else task.nextRunAt = nextRunTime(task.schedule, now);
					task.updatedAt = now;
					changed = true;
					this.startScheduleRun(current, false);
				} catch (error) {
					task.enabled = false; task.nextRunAt = null; changed = true;
					this.host.notice("error", `定时任务「${task.name}」无法调度：${errorText(error)}`);
				}
			}
			if (changed) { await this.persist(); this.changed(); }
		} catch (error) {
			console.error("[flowork] 定时任务调度异常", errorText(error));
		} finally { this.ticking = false; }
	}

	async saveBatch(id: string | undefined, input: BatchTaskInput): Promise<AutomationState> {
		await this.ready;
		if (!input || typeof input !== "object") throw new Error("无效的批量任务配置。");
		const name = validateName(input.name);
		const prompt = validatePrompt(input.prompt);
		const ids = [...new Set(Array.isArray(input.projectIds) ? input.projectIds.filter((pid): pid is string => typeof pid === "string" && !!pid) : [])];
		if (!ids.length) throw new Error("请至少选择一个项目。");
		if (ids.length > MAX_BATCH_PROJECTS) throw new Error(`最多选择 ${MAX_BATCH_PROJECTS} 个项目。`);
		for (const pid of ids) await this.project(pid);
		const concurrency = Number(input.concurrency);
		if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) throw new Error(`并发数需为 1–${MAX_CONCURRENCY}。`);
		const timeoutMinutes = Number(input.timeoutMinutes);
		if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 120) throw new Error("超时分钟数需为 1–120。");
		const existing = id ? this.state.batches.find((task) => task.id === id) : undefined;
		if (id && !existing) throw new Error("批量任务不存在。");
		const now = Date.now();
		const task: BatchTask = { id: existing?.id ?? randomUUID(), name, prompt, projectIds: ids, concurrency, timeoutMinutes, createdAt: existing?.createdAt ?? now, updatedAt: now };
		if (existing) this.state.batches = this.state.batches.map((item) => item.id === existing.id ? task : item);
		else this.state.batches.unshift(task);
		await this.persist();
		this.changed();
		return this.snapshot();
	}

	async removeBatch(id: string): Promise<AutomationState> {
		await this.ready;
		if (this.state.batchRuns.some((run) => run.batchId === id && run.status === "running")) throw new Error("该批量任务正在运行，请先取消当前执行。");
		this.state.batches = this.state.batches.filter((task) => task.id !== id);
		await this.persist();
		this.changed();
		return this.snapshot();
	}

	async startBatch(id: string): Promise<AutomationState> {
		await this.ready;
		const batch = this.state.batches.find((task) => task.id === id);
		if (!batch) throw new Error("批量任务不存在。");
		if (this.state.batchRuns.some((run) => run.batchId === id && run.status === "running")) throw new Error("该批量任务已经在运行。");
		const items: BatchRunItem[] = [];
		for (const projectId of batch.projectIds) {
			const project = await this.host.lookupProject(projectId);
			items.push({ projectId, projectName: project?.name ?? projectId, status: "queued", output: "" });
		}
		const run: BatchRun = { id: randomUUID(), batchId: batch.id, batchName: batch.name, prompt: batch.prompt, startedAt: Date.now(), status: "running", items };
		this.state.batchRuns.unshift(run);
		this.state.batchRuns = this.state.batchRuns.slice(0, BATCH_RUN_LIMIT);
		const controller = new AbortController();
		this.activeBatches.set(run.id, controller);
		await this.persist();
		this.changed();
		void this.executeBatch(run, clone(batch), controller.signal);
		return this.snapshot();
	}

	private async executeBatch(run: BatchRun, batch: BatchTask, signal: AbortSignal): Promise<void> {
		let next = 0;
		const timeoutMs = batch.timeoutMinutes * 60_000;
		const worker = async () => {
			for (;;) {
				if (signal.aborted) return;
				const index = next++;
				const item = run.items[index];
				if (!item) return;
				if (signal.aborted) { item.status = "cancelled"; item.endedAt = Date.now(); item.error = "批量任务已取消"; continue; }
				item.status = "running";
				item.startedAt = Date.now();
				await this.persist().catch(() => undefined);
				this.changed();
				try {
					const project = await this.project(item.projectId);
					const result = await this.runPrompt(project, batch.prompt, { timeoutMs, signal });
					item.status = result.status;
					item.output = result.output;
					item.error = result.error;
				} catch (error) {
					item.status = signal.aborted ? "cancelled" : "error";
					item.error = signal.aborted ? "批量任务已取消" : errorText(error);
				} finally {
					item.endedAt = Date.now();
					await this.persist().catch(() => undefined);
					this.changed();
				}
			}
		};
		try {
			await Promise.all(Array.from({ length: Math.min(batch.concurrency, Math.max(1, run.items.length)) }, () => worker()));
		} finally {
			if (signal.aborted) {
				for (const item of run.items) if (item.status === "queued") { item.status = "cancelled"; item.endedAt = Date.now(); item.error = "批量任务已取消"; }
			}
			run.status = signal.aborted ? "cancelled" : "done";
			run.endedAt = Date.now();
			this.activeBatches.delete(run.id);
			const ok = run.items.filter((item) => item.status === "ok").length;
			const failed = run.items.filter((item) => !["ok", "cancelled"].includes(item.status)).length;
			this.host.notice(failed ? "warning" : "info", `批量任务「${batch.name}」${signal.aborted ? "已取消" : "已完成"}：成功 ${ok} 个${failed ? `，未成功 ${failed} 个` : ""}`);
			await this.persist().catch(() => undefined);
			this.changed();
		}
	}

	async cancelBatchRun(runId: string): Promise<AutomationState> {
		await this.ready;
		const run = this.state.batchRuns.find((item) => item.id === runId);
		if (!run) throw new Error("批量执行记录不存在。");
		const controller = this.activeBatches.get(runId);
		if (controller) controller.abort();
		else if (run.status === "running") { run.status = "cancelled"; run.endedAt = Date.now(); await this.persist(); this.changed(); }
		return this.snapshot();
	}

	async clearRuns(kind: "schedule" | "batch"): Promise<AutomationState> {
		await this.ready;
		if (kind === "schedule") this.state.scheduleRuns = this.state.scheduleRuns.filter((run) => run.status === "running");
		else this.state.batchRuns = this.state.batchRuns.filter((run) => run.status === "running");
		await this.persist();
		this.changed();
		return this.snapshot();
	}

	/** 自动化执行：永远不自动批准工具审批，遇到审批或扩展提问立即停止。 */
	private async runPrompt(project: AutomationProject, prompt: string, options: { timeoutMs: number; signal?: AbortSignal; sessionPath?: string }): Promise<{ status: "ok" | "error" | "blocked" | "timeout" | "cancelled"; output: string; error?: string; sessionPath?: string }> {
		if (options.signal?.aborted) return { status: "cancelled", output: "", error: "任务已取消" };
		let handleId = "";
		let resolveSettled: (() => void) | undefined;
		const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
		const outputParts: string[] = [];
		let blockedError: string | undefined;
		let sessionFile: string | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const stop = () => resolveSettled?.();
		try {
			const opened = await this.host.workers.openSession({ cwd: project.path, sessionPath: options.sessionPath, approvalMode: "ask_writes" }, {
				onEvent: (_id, event: SessionEvent) => {
					if (event.type === "message_end" && event.message.role === "assistant") {
						const text = event.message.content.map((block) => block.type === "text" ? block.text : "").join("").trim();
						if (text) outputParts.push(text);
					} else if (event.type === "approval_request") {
						blockedError = `需要人工确认工具「${event.toolName}」，自动化不会自动批准`;
						void this.host.workers.sendToSession(handleId, { type: "abort" }).catch(() => undefined);
						stop();
					} else if (event.type === "ext_ui_request") {
						blockedError = `需要用户回应「${event.request.title}」，自动化不会代为回答`;
						void this.host.workers.sendToSession(handleId, { type: "abort" }).catch(() => undefined);
						stop();
					} else if (event.type === "agent_settled") {
						stop();
					}
				},
				onExit: () => stop(),
			});
			handleId = opened.handleId;
			if (options.signal?.aborted) return { status: "cancelled", output: "", error: "任务已取消", sessionPath: opened.state.sessionFile };
			let abortListener: (() => void) | undefined;
			const cancelled = new Promise<"cancelled">((resolve) => {
				if (!options.signal) return;
				abortListener = () => resolve("cancelled");
				if (options.signal.aborted) resolve("cancelled");
				else options.signal.addEventListener("abort", abortListener, { once: true });
			});
			try {
				await this.host.workers.sendToSession(handleId, { type: "prompt", message: prompt });
				const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), options.timeoutMs); });
				const outcome = await Promise.race([settled.then(() => blockedError ? "blocked" : "settled"), timeout, cancelled]);
				if (outcome === "timeout") return { status: "timeout", output: outputParts.join("\n\n"), error: "任务执行超时", sessionPath: sessionFile ?? options.sessionPath };
				if (outcome === "cancelled") {
					await this.host.workers.sendToSession(handleId, { type: "abort" }).catch(() => undefined);
					return { status: "cancelled", output: outputParts.join("\n\n"), error: "任务已取消", sessionPath: sessionFile ?? options.sessionPath };
				}
				try {
					const state = await this.host.workers.sendToSession(handleId, { type: "get_state" }) as SessionState;
					sessionFile = state.sessionFile;
				} catch { /* 会话状态读取失败不改变执行结果 */ }
				if (blockedError) return { status: "blocked", output: outputParts.join("\n\n"), error: blockedError, sessionPath: sessionFile };
				return { status: "ok", output: outputParts.join("\n\n"), sessionPath: sessionFile };
			} finally {
				if (abortListener && options.signal) options.signal.removeEventListener("abort", abortListener);
				if (timer) clearTimeout(timer);
			}
		} catch (error) {
			return { status: options.signal?.aborted ? "cancelled" : "error", output: outputParts.join("\n\n"), error: errorText(error), sessionPath: sessionFile };
		} finally {
			if (handleId) await this.host.workers.closeSession(handleId).catch(() => undefined);
		}
	}

	dispose(): void {
		this.disposed = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		for (const controller of this.activeBatches.values()) controller.abort();
	}
}
