/** 用户发起的协作式取消。运行 ID 与任务 ID 随每次调用重新生成，不复用历史卡片。 */
import { randomUUID } from "node:crypto";
import type { AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import type { SubagentDetails, SubagentResult } from "@shared/protocol";

const unfinished = (result: SubagentResult) => result.status === "queued" || result.status === "running" || result.status === "stopping";

export class SubagentBatch {
	readonly runId = randomUUID();
	private readonly controllers: AbortController[];
	private results: SubagentResult[];
	private manualStop = false;
	private closed = false;
	private readonly onParentAbort = () => this.stop(undefined, false);

	constructor(
		results: SubagentResult[],
		private readonly makeDetails: (results: SubagentResult[]) => SubagentDetails,
		private readonly onUpdate: AgentToolUpdateCallback<SubagentDetails> | undefined,
		private readonly parentSignal: AbortSignal | undefined,
	) {
		this.results = results.map((result) => ({ ...result, taskId: randomUUID(), status: "queued" }));
		this.controllers = results.map(() => new AbortController());
		if (parentSignal?.aborted) this.onParentAbort();
		else parentSignal?.addEventListener("abort", this.onParentAbort, { once: true });
	}

	get manuallyStopped(): boolean { return this.manualStop; }

	details(): SubagentDetails {
		return {
			...this.makeDetails(this.results.map((result) => ({
				...result, usage: { ...result.usage }, toolCalls: result.toolCalls?.map((tool) => ({ ...tool })),
			}))),
			runId: this.runId,
		};
	}

	publish(): void {
		if (this.closed) return;
		const details = this.details();
		const done = details.results.filter((result) => !unfinished(result)).length;
		this.onUpdate?.({
			content: [{ type: "text", text: `子代理进度：${done}/${details.results.length} 已结束${this.manualStop ? "（用户已请求停止）" : ""}` }],
			details,
		});
	}

	start(index: number, task: string): AbortSignal | undefined {
		const result = this.results[index];
		if (!result || result.status !== "queued" || this.closed) return undefined;
		result.task = task;
		result.status = "running";
		this.publish();
		return this.controllers[index]!.signal;
	}

	update(index: number, partial: SubagentResult): void {
		const result = this.results[index];
		if (!result || (result.status !== "running" && result.status !== "stopping") || this.closed) return;
		this.results[index] = { ...partial, taskId: result.taskId, status: result.status };
		this.publish();
	}

	result(index: number): SubagentResult {
		const result = this.results[index];
		if (!result) throw new Error("子代理任务索引无效");
		return { ...result };
	}

	finish(index: number, final: SubagentResult): SubagentResult {
		const current = this.result(index);
		const stopped = this.controllers[index]!.signal.aborted || final.aborted;
		this.results[index] = {
			...final, taskId: current.taskId,
			status: stopped ? "stopped" : final.error ? "error" : "done",
			...(stopped ? {
				aborted: true, error: final.error ?? "子代理已停止",
				toolCalls: final.toolCalls?.map((tool) => tool.status === "running" ? { ...tool, status: "stopped" as const } : tool),
			} : {}),
		};
		this.publish();
		return this.result(index);
	}

	/** taskId 省略时停止整个批次；正在运行的任务直到真正结束前保持 stopping。 */
	stop(taskId?: string, manual = true): boolean {
		if (this.closed) return false;
		let accepted = false;
		this.results.forEach((result, index) => {
			if ((taskId !== undefined && result.taskId !== taskId) || !unfinished(result)) return;
			accepted = true;
			if (manual) this.manualStop = true;
			if (result.status === "queued") {
				result.status = "stopped";
				result.aborted = true;
				result.error = "任务已取消，未启动";
			} else {
				result.status = "stopping";
			}
			this.controllers[index]!.abort();
		});
		if (accepted) this.publish();
		return accepted;
	}

	complete(): void {
		// 链式任务失败/中断后，余下任务不会被调度；明确标记未执行，不伪装成完成。
		this.results = this.results.map((result) => result.status === "queued" ? {
			...result, status: "stopped", aborted: true, error: "未执行：前序步骤已结束或停止",
		} : result);
		this.publish();
	}

	dispose(): void {
		this.stop(undefined, false);
		this.closed = true;
		this.parentSignal?.removeEventListener("abort", this.onParentAbort);
	}
}

/** 每个父会话宿主独立拥有；只对仍在运行的批次接受停止命令。 */
export class SubagentControls {
	private readonly batches = new Map<string, SubagentBatch>();
	add(batch: SubagentBatch): void { this.batches.set(batch.runId, batch); }
	remove(batch: SubagentBatch): void { this.batches.delete(batch.runId); batch.dispose(); }
	stop(runId: string, taskId?: string): boolean { return this.batches.get(runId)?.stop(taskId) ?? false; }
	cancelAll(): void { for (const batch of this.batches.values()) batch.stop(undefined, false); }
}
