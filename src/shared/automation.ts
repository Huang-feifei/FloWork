/** 本地定时任务与批量任务：持久化在本机，使用真实 worker 会话执行。 */
export type ScheduleSpec =
	| { type: "once"; at: number }
	| { type: "interval"; minutes: number; startAt?: number }
	| { type: "daily"; time: string }
	| { type: "weekly"; weekday: number; time: string }
	| { type: "cron"; expression: string };

export interface ScheduledTask {
	id: string;
	name: string;
	projectId: string;
	prompt: string;
	schedule: ScheduleSpec;
	/** 每次新建会话，或接着上次会话继续 */
	continueSession: boolean;
	enabled: boolean;
	nextRunAt: number | null;
	lastSessionFile?: string;
	createdAt: number;
	updatedAt: number;
}

export type ScheduleSpecInput = ScheduleSpec;

export interface ScheduledTaskInput {
	name: string;
	projectId: string;
	prompt: string;
	schedule: ScheduleSpecInput;
	continueSession: boolean;
	enabled: boolean;
}

export type ScheduleRunStatus = "running" | "ok" | "error" | "blocked" | "timeout" | "cancelled";

export interface ScheduledRun {
	id: string;
	taskId: string;
	taskName: string;
	projectId: string;
	startedAt: number;
	endedAt?: number;
	status: ScheduleRunStatus;
	output: string;
	error?: string;
}

export interface BatchTask {
	id: string;
	name: string;
	prompt: string;
	projectIds: string[];
	concurrency: number;
	timeoutMinutes: number;
	createdAt: number;
	updatedAt: number;
}

export interface BatchTaskInput {
	name: string;
	prompt: string;
	projectIds: string[];
	concurrency: number;
	timeoutMinutes: number;
}

export type BatchItemStatus = ScheduleRunStatus | "queued";

export interface BatchRunItem {
	projectId: string;
	projectName: string;
	status: BatchItemStatus;
	startedAt?: number;
	endedAt?: number;
	output: string;
	error?: string;
}

export interface BatchRun {
	id: string;
	batchId: string;
	batchName: string;
	prompt: string;
	startedAt: number;
	endedAt?: number;
	status: "running" | "cancelled" | "done";
	items: BatchRunItem[];
}

export interface AutomationState {
	schedules: ScheduledTask[];
	scheduleRuns: ScheduledRun[];
	batches: BatchTask[];
	batchRuns: BatchRun[];
}

export interface AutomationMethods {
	"automation.state": { params: undefined; result: AutomationState };
	"automation.saveSchedule": { params: { id?: string; input: ScheduledTaskInput }; result: AutomationState };
	"automation.removeSchedule": { params: { id: string }; result: AutomationState };
	"automation.runSchedule": { params: { id: string }; result: AutomationState };
	"automation.saveBatch": { params: { id?: string; input: BatchTaskInput }; result: AutomationState };
	"automation.removeBatch": { params: { id: string }; result: AutomationState };
	"automation.startBatch": { params: { id: string }; result: AutomationState };
	"automation.cancelBatchRun": { params: { runId: string }; result: AutomationState };
	"automation.clearRuns": { params: { kind: "schedule" | "batch" }; result: AutomationState };
}
