/** 子代理实时任务树与用户停止控制；历史记录不提供可操作的停止按钮。 */
import { memo, useState } from "react";
import type { SubagentDetails, SubagentResult, SubagentTaskStatus } from "@shared/protocol";
import { api, errorText } from "../../api/client";
import { useApp } from "../../store";
import { Icon, type IconName } from "../Icon";
import { Spinner } from "./Spinner";
import { formatMs } from "./ExecutionTree";

type DisplayStatus = SubagentTaskStatus | "unconfirmed";
export const SUBAGENT_STATUS: Record<DisplayStatus, { label: string; tone: string }> = {
	queued: { label: "排队中", tone: "text-muted" },
	running: { label: "运行中", tone: "text-warn" },
	stopping: { label: "正在停止", tone: "text-warn" },
	stopped: { label: "已停止", tone: "text-muted" },
	done: { label: "完成", tone: "text-ok" },
	error: { label: "失败", tone: "text-err" },
	unconfirmed: { label: "状态未确认", tone: "text-muted" },
};

export function getSubagentDetails(value: unknown): SubagentDetails | undefined {
	return value && typeof value === "object" && "results" in value && Array.isArray(value.results)
		? value as SubagentDetails : undefined;
}

export function getSubagentStatus(result: SubagentResult, live: boolean): DisplayStatus {
	const status = result.status ?? (result.aborted ? "stopped" : result.error ? "error" : "done");
	// 父工具已结束但只有进度快照时，不能声称底层工具已退出，也不能用旧卡片控制新任务。
	return !live && (status === "running" || status === "queued" || status === "stopping") ? "unconfirmed" : status;
}

function subtoolIcon(name: string): IconName {
	switch (name) {
		case "grep": case "find": return "search";
		case "read": return "file-code";
		case "edit": case "write": return "pencil";
		case "bash": case "powershell": return "terminal";
		default: return "settings";
	}
}

const SubagentCard = memo(function SubagentCard({ result, index, total, live, onStop }: {
	result: SubagentResult;
	index: number;
	total: number;
	live: boolean;
	onStop?: (taskId: string) => Promise<boolean>;
}) {
	const [expanded, setExpanded] = useState(true);
	const [requested, setRequested] = useState(false);
	const [copied, setCopied] = useState(false);
	const actualStatus = getSubagentStatus(result, live);
	const status = requested && (actualStatus === "running" || actualStatus === "queued") ? "stopping" : actualStatus;
	const busy = status === "running" || status === "stopping";
	const stoppable = live && onStop && result.taskId && (status === "queued" || status === "running" || status === "stopping");

	async function stop() {
		if (!result.taskId || !onStop || requested) return;
		setRequested(true);
		if (!await onStop(result.taskId)) setRequested(false);
	}

	async function copy() {
		try {
			await navigator.clipboard.writeText(result.output);
			setCopied(true);
			setTimeout(() => setCopied(false), 1500);
		} catch { useApp.getState().pushNotice("warning", "复制子任务输出失败"); }
	}

	return <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-panel-2/30 text-[12px]">
		<div className="flex flex-wrap items-center gap-1 bg-panel-2/50 p-2">
			<button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)} className="flex min-w-0 flex-1 items-center gap-2 rounded px-1 py-0.5 text-left hover:bg-panel-2">
				{busy ? <Spinner className="size-3.5 shrink-0 text-warn" /> : <Icon name="bot" className="size-3.5 shrink-0 text-accent" />}
				<span className="min-w-0 flex-1 truncate font-mono font-semibold text-fg" title={result.agent}>{result.step ? `#${result.step} ` : total > 1 ? `#${index + 1} ` : ""}{result.agent}</span>
				<span className={`shrink-0 text-[10.5px] ${SUBAGENT_STATUS[status].tone}`}>{SUBAGENT_STATUS[status].label}</span>
				<span className="text-muted">{expanded ? "▴" : "▾"}</span>
			</button>
			{stoppable && <button type="button" disabled={status === "stopping"} onClick={() => void stop()} aria-label={`停止子任务 ${index + 1} ${result.agent}`}
				className="shrink-0 rounded border border-border px-2 py-1 text-[10.5px] text-muted hover:bg-err-soft hover:text-err disabled:cursor-wait disabled:opacity-60">
				{status === "stopping" ? "正在停止…" : "停止此任务"}
			</button>}
		</div>
		{expanded && <div className="space-y-2.5 border-t border-border p-2.5">
			<p className="break-words text-[11.5px] leading-5 text-muted">{result.task}</p>
			{status === "unconfirmed" && <p className="text-[11px] leading-5 text-faint">这是父任务结束前的进度快照，未收到该子任务的最终退出状态。</p>}
			{result.model && <p className="break-all font-mono text-[10px] text-faint">{result.model}</p>}
			{result.toolCalls && result.toolCalls.length > 0 && <div>
				<div className="mb-1 text-[11px] text-muted">内部工具执行流 · {result.toolCalls.length} 步</div>
				<div className="space-y-1 border-l border-border pl-2">
					{result.toolCalls.map((tool, i) => <div key={i} className="flex min-w-0 items-center gap-1.5 py-0.5 text-[11px]">
						{tool.status === "running" && busy ? <Spinner className="size-3 shrink-0 text-warn" /> : <Icon name={tool.status === "stopped" || (tool.status === "running" && status === "stopped") ? "stop" : subtoolIcon(tool.name)} className={`size-3 shrink-0 ${tool.status === "error" ? "text-err" : "text-muted"}`} />}
						<span className="shrink-0 font-mono text-fg">{tool.name}</span>
						<span className="min-w-0 flex-1 truncate font-mono text-muted" title={tool.argsSummary}>{tool.argsSummary}</span>
						{tool.durationMs !== undefined && tool.durationMs > 20 && <span className="shrink-0 text-[10px] text-faint">{formatMs(tool.durationMs)}</span>}
					</div>)}
				</div>
			</div>}
			{result.error && <p className={`break-words rounded-md p-2 text-[11px] leading-5 ${status === "stopped" ? "bg-panel-2 text-muted" : "bg-err-soft text-err"}`}>{result.error}</p>}
			{result.output && <div>
				<div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted">
					<span>{busy ? "当前输出" : "执行结果"}</span>
					<button type="button" onClick={() => void copy()} className="rounded px-1.5 py-0.5 hover:bg-panel-2 hover:text-fg">{copied ? "已复制" : "复制输出"}</button>
				</div>
				<pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md bg-pre-bg/70 p-2 font-mono text-[11px] leading-5 text-fg">{result.output}</pre>
			</div>}
		</div>}
	</div>;
});

export const SubagentNestedTree = memo(function SubagentNestedTree({ details, live = false, taskIndex }: {
	details: SubagentDetails;
	live?: boolean;
	taskIndex?: number;
}) {
	const handleId = useApp((s) => s.handleId);
	const [stoppingAll, setStoppingAll] = useState(false);
	const results = details.results ?? [];
	if (results.length === 0) return null;
	const statuses = results.map((result) => getSubagentStatus(result, live));
	const active = statuses.some((status) => status === "queued" || status === "running" || status === "stopping");
	const canStop = live && !!handleId && !!details.runId && active;
	const allStopping = active && !statuses.some((status) => status === "queued" || status === "running");
	const ended = statuses.filter((status) => status === "done" || status === "error" || status === "stopped").length;
	const mode = details.mode === "parallel" ? "并行" : details.mode === "chain" ? "链式串行" : "单任务";

	async function requestStop(taskId?: string): Promise<boolean> {
		if (!handleId || !details.runId || !live || useApp.getState().handleId !== handleId) return false;
		try {
			const response = await api.session(handleId, { type: "stop_subagent", runId: details.runId, taskId });
			if (!response.accepted) useApp.getState().pushNotice("info", "该子代理任务已结束或停止，不需要重复操作");
			return response.accepted;
		} catch (error) {
			useApp.getState().pushNotice("warning", `停止请求失败：${errorText(error)}`);
			return false;
		}
	}

	async function stopAll() {
		setStoppingAll(true);
		if (!await requestStop()) setStoppingAll(false);
	}

	return <div className="my-1 space-y-2" aria-label="子代理任务">
		<div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
			<span className="flex items-center gap-1.5 font-medium text-accent"><Icon name="bot" className="size-3.5" />{mode} · {live ? `${ended}/${results.length} 已结束` : `${results.length} 个任务`}</span>
			{canStop && <button type="button" disabled={stoppingAll || allStopping} onClick={() => void stopAll()} title="停止本次调用的全部子代理，包括排队任务"
				className="rounded border border-border px-2 py-1 text-muted hover:bg-err-soft hover:text-err disabled:cursor-wait disabled:opacity-60">
				{stoppingAll || allStopping ? "正在停止…" : "停止全部子代理"}
			</button>}
		</div>
		{canStop && (stoppingAll || allStopping) && <p role="status" className="text-[11px] leading-5 text-muted">已发出停止请求，正在等待执行中的工具退出。已完成的操作不会回滚。</p>}
		<div className="space-y-2">{results.map((result, index) => (taskIndex === undefined || index === taskIndex)
			&& <SubagentCard key={result.taskId ?? `${result.agent}-${index}`} result={result} index={index} total={results.length} live={live} onStop={canStop ? requestStop : undefined} />)}</div>
	</div>;
});
