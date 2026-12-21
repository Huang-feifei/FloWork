import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AutomationState, BatchRun, BatchTask, ScheduledRun, ScheduleSpec, ScheduledTask } from "@shared/automation";
import { api, errorText } from "../../api/client";
import { projectName, useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Icon } from "../Icon";
import { PageHeading, WorkbenchEmpty } from "../PageHeading";
import { Button, Input, Segmented } from "../ui";
import "./automation.css";

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const RUN_STATUS: Record<string, string> = {
	queued: "排队中", running: "运行中", ok: "成功", error: "失败", blocked: "需要确认", timeout: "超时", cancelled: "已取消", done: "已完成",
};

function formatTime(value: number | null | undefined, withSeconds = false): string {
	if (!value || !Number.isFinite(value)) return "未安排";
	const date = new Date(value);
	return date.toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", ...(withSeconds ? { second: "2-digit" } : {}) });
}

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

function localDateTimeInput(time: number): string {
	const date = new Date(time);
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function describeSpec(spec: ScheduleSpec): string {
	if (spec.type === "once") return `单次 · ${formatTime(spec.at)}`;
	if (spec.type === "interval") return `每 ${spec.minutes} 分钟`;
	if (spec.type === "daily") return `每天 ${spec.time}`;
	if (spec.type === "weekly") return `每${WEEKDAYS[spec.weekday] ?? "周"} ${spec.time}`;
	return `Cron · ${spec.expression}`;
}

interface ScheduleDraft {
	id?: string;
	name: string;
	projectId: string;
	prompt: string;
	type: ScheduleSpec["type"];
	onceAt: string;
	minutes: number;
	time: string;
	weekday: number;
	cron: string;
	continueSession: boolean;
	enabled: boolean;
}

function scheduleDraft(task?: ScheduledTask, projects: Array<{ id: string }> = []): ScheduleDraft {
	const fallback = projects[0]?.id ?? "";
	if (!task) return { name: "", projectId: fallback, prompt: "", type: "daily", onceAt: localDateTimeInput(Date.now() + 60 * 60_000), minutes: 60, time: "09:00", weekday: 1, cron: "0 9 * * 1-5", continueSession: false, enabled: true };
	const spec = task.schedule;
	return {
		id: task.id, name: task.name, projectId: task.projectId, prompt: task.prompt,
		type: spec.type,
		onceAt: spec.type === "once" ? localDateTimeInput(spec.at) : localDateTimeInput(Date.now() + 60 * 60_000),
		minutes: spec.type === "interval" ? spec.minutes : 60,
		time: spec.type === "daily" || spec.type === "weekly" ? spec.time : "09:00",
		weekday: spec.type === "weekly" ? spec.weekday : 1,
		cron: spec.type === "cron" ? spec.expression : "0 9 * * 1-5",
		continueSession: task.continueSession, enabled: task.enabled,
	};
}

function toScheduleSpec(draft: ScheduleDraft): ScheduleSpec {
	if (draft.type === "once") return { type: "once", at: new Date(draft.onceAt).getTime() };
	if (draft.type === "interval") return { type: "interval", minutes: Number(draft.minutes) };
	if (draft.type === "daily") return { type: "daily", time: draft.time };
	if (draft.type === "weekly") return { type: "weekly", weekday: draft.weekday, time: draft.time };
	return { type: "cron", expression: draft.cron };
}

interface BatchDraft {
	id?: string;
	name: string;
	prompt: string;
	projectIds: string[];
	concurrency: number;
	timeoutMinutes: number;
}

function batchDraft(task?: BatchTask): BatchDraft {
	if (!task) return { name: "", prompt: "", projectIds: [], concurrency: 2, timeoutMinutes: 10 };
	return { id: task.id, name: task.name, prompt: task.prompt, projectIds: [...task.projectIds], concurrency: task.concurrency, timeoutMinutes: task.timeoutMinutes };
}

function RunStatus({ status }: { status: string }) {
	return <span className={`fw-auto-status fw-auto-status-${status}`}>{RUN_STATUS[status] ?? status}</span>;
}

function BatchRunView({ run, onCancel }: { run: BatchRun; onCancel: (runId: string) => void }) {
	const ok = run.items.filter((item) => item.status === "ok").length;
	const finished = run.items.filter((item) => !["queued", "running"].includes(item.status)).length;
	return (
		<div className="fw-auto-run-card">
			<header>
				<div className="min-w-0"><strong>{run.batchName}</strong><small>{formatTime(run.startedAt, true)}{run.endedAt ? ` → ${formatTime(run.endedAt, true)}` : ""} · {ok}/{run.items.length} 成功 · {finished}/{run.items.length} 已结束</small></div>
				<div className="flex shrink-0 items-center gap-2"><RunStatus status={run.status === "running" ? "running" : run.status === "cancelled" ? "cancelled" : "done"} />{run.status === "running" && <Button size="sm" variant="ghost" onClick={() => onCancel(run.id)}>取消</Button>}</div>
			</header>
			<div className="fw-auto-progress"><span style={{ width: `${run.items.length ? Math.round((finished / run.items.length) * 100) : 0}%` }} /></div>
			<ul className="fw-auto-batch-items">
				{run.items.map((item) => <li key={item.projectId}>
					<div className="fw-auto-batch-item-head"><span className="truncate">{item.projectName}</span><RunStatus status={item.status} /></div>
					{item.error && <p className="fw-auto-error-text">{item.error}</p>}
					{item.output && <pre>{item.output.length > 1600 ? `${item.output.slice(0, 1600)}…` : item.output}</pre>}
				</li>)}
			</ul>
		</div>
	);
}

export function AutomationView() {
	const allProjects = useApp((s) => s.projects.projects);
	const localProjects = useMemo(() => allProjects.filter((project) => !project.hostId && !project.missing), [allProjects]);
	const version = useApp((s) => s.automationVersion);
	const pushNotice = useApp((s) => s.pushNotice);
	const [tab, setTab] = useState<"schedule" | "batch">("schedule");
	const [state, setState] = useState<AutomationState | null>(null);
	const [schedule, setSchedule] = useState<ScheduleDraft | null>(null);
	const [batch, setBatch] = useState<BatchDraft | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState("");
	const seq = useRef(0);

	const load = useCallback(async () => {
		const order = ++seq.current;
		try {
			const next = await api.automation.state();
			if (order !== seq.current) return;
			setState(next);
			setSchedule((current) => {
				if (!current) return next.schedules[0] ? scheduleDraft(next.schedules[0], localProjects) : scheduleDraft(undefined, localProjects);
				if (!current.id) return current;
				const found = next.schedules.find((item) => item.id === current.id);
				return found ? current : next.schedules[0] ? scheduleDraft(next.schedules[0], localProjects) : scheduleDraft(undefined, localProjects);
			});
			setBatch((current) => {
				if (!current) return next.batches[0] ? batchDraft(next.batches[0]) : batchDraft();
				if (!current.id) return current;
				const found = next.batches.find((item) => item.id === current.id);
				return found ? current : next.batches[0] ? batchDraft(next.batches[0]) : batchDraft();
			});
			setError("");
		} catch (cause) { if (order === seq.current) setError(errorText(cause)); }
	}, [localProjects]);

	useEffect(() => { void load(); }, [load, version]);
	useEffect(() => {
		// 项目列表异步加载后，新建草稿自动选第一个项目。
		setSchedule((current) => current && !current.id && !current.projectId && localProjects[0] ? { ...current, projectId: localProjects[0].id } : current);
	}, [localProjects]);

	const runAction = async (label: string, action: () => Promise<AutomationState | void>) => {
		if (busy) return;
		setBusy(label);
		setError("");
		try {
			const next = await action();
			if (next) setState(next);
			return next;
		} catch (cause) { setError(errorText(cause)); return undefined; }
		finally { setBusy(null); }
	};

	const selectSchedule = (task: ScheduledTask) => { setSchedule(scheduleDraft(task, localProjects)); setError(""); };
	const newSchedule = () => { setSchedule(scheduleDraft(undefined, localProjects)); setError(""); };
	const saveSchedule = async () => {
		if (!schedule || busy) return;
		const previousIds = new Set(state?.schedules.map((item) => item.id));
		const input = { name: schedule.name, projectId: schedule.projectId, prompt: schedule.prompt, schedule: toScheduleSpec(schedule), continueSession: schedule.continueSession, enabled: schedule.enabled };
		const next = await runAction("save-schedule", () => api.automation.saveSchedule(schedule.id, input));
		if (!next) return;
		const saved = schedule.id ? next.schedules.find((item) => item.id === schedule.id) : next.schedules.find((item) => !previousIds.has(item.id));
		if (saved) setSchedule(scheduleDraft(saved, localProjects));
		pushNotice("info", `已保存定时任务「${schedule.name.trim() || "未命名"}」。`);
	};
	const removeSchedule = async (id: string) => {
		if (!(await askConfirm({ title: "删除定时任务？", message: "将删除任务配置和后续调度，不会删除历史执行记录。", confirmLabel: "删除任务", danger: true }))) return;
		const next = await runAction("remove-schedule", () => api.automation.removeSchedule(id));
		if (next) { const first = next.schedules[0]; setSchedule(first ? scheduleDraft(first, localProjects) : scheduleDraft(undefined, localProjects)); pushNotice("info", "定时任务已删除。"); }
	};
	const runScheduleNow = (id: string) => void runAction("run-schedule", () => api.automation.runSchedule(id)).then((next) => { if (next) pushNotice("info", "定时任务已开始执行，结果会显示在下方记录与消息中心。"); });
	const toggleScheduleEnabled = async (task: ScheduledTask) => {
		const next = await runAction("toggle", () => api.automation.saveSchedule(task.id, { name: task.name, projectId: task.projectId, prompt: task.prompt, schedule: task.schedule, continueSession: task.continueSession, enabled: !task.enabled }));
		if (next) { const updated = next.schedules.find((item) => item.id === task.id); setSchedule((current) => current?.id === task.id && updated ? scheduleDraft(updated, localProjects) : current); }
	};

	const selectBatch = (task: BatchTask) => { setBatch(batchDraft(task)); setError(""); };
	const newBatch = () => { setBatch(batchDraft()); setError(""); };
	const saveBatch = async (start = false) => {
		if (!batch || busy) return;
		const previousIds = new Set(state?.batches.map((item) => item.id));
		const input = { name: batch.name, prompt: batch.prompt, projectIds: batch.projectIds, concurrency: Number(batch.concurrency), timeoutMinutes: Number(batch.timeoutMinutes) };
		let savedId = batch.id;
		const next = await runAction("save-batch", async () => {
			let updated = await api.automation.saveBatch(batch.id, input);
			// 新任务需要拿到 id 后才能启动。
			if (!savedId) savedId = updated.batches.find((item) => !previousIds.has(item.id))?.id;
			if (start && savedId) updated = await api.automation.startBatch(savedId);
			return updated;
		});
		if (!next) return;
		const saved = savedId ? next.batches.find((item) => item.id === savedId) : undefined;
		if (saved) setBatch(batchDraft(saved));
		pushNotice("info", start ? "批量任务已开始执行。" : `已保存批量任务「${batch.name.trim() || "未命名"}」。`);
	};
	const removeBatch = async (id: string) => {
		if (!(await askConfirm({ title: "删除批量任务？", message: "将删除批量任务配置，不删除历史执行记录；运行中的任务需要先取消。", confirmLabel: "删除任务", danger: true }))) return;
		const next = await runAction("remove-batch", () => api.automation.removeBatch(id));
		if (next) { const first = next.batches[0]; setBatch(first ? batchDraft(first) : batchDraft()); pushNotice("info", "批量任务已删除。"); }
	};
	const startBatch = (id: string) => void runAction("start-batch", () => api.automation.startBatch(id)).then((next) => { if (next) pushNotice("info", "批量任务已开始执行。"); });
	const cancelBatchRun = (runId: string) => void runAction("cancel-batch", () => api.automation.cancelBatchRun(runId));
	const clearRuns = async (kind: "schedule" | "batch") => {
		if (!(await askConfirm({ title: "清空执行记录？", message: "只清空本机保存的历史执行记录，不会删除任务配置；运行中的记录会保留。", confirmLabel: "清空记录", danger: true }))) return;
		await runAction("clear-runs", () => api.automation.clearRuns(kind));
	};

	const scheduleRuns = useMemo(() => (state?.scheduleRuns ?? []).filter((run) => !schedule?.id || run.taskId === schedule.id), [schedule?.id, state?.scheduleRuns]);
	const batchRuns = useMemo(() => (state?.batchRuns ?? []).filter((run) => !batch?.id || run.batchId === batch.id), [batch?.id, state?.batchRuns]);

	if (!localProjects.length) return <WorkbenchEmpty icon="clock" title="定时与批量任务需要本地项目" detail="先导入一个本地项目，再为它安排定时提示词或一次分发多个项目。SSH 远程项目暂不支持自动化任务。" />;
	if (!state || !schedule || !batch) return <div className="fw-auto-loading"><Icon name="clock" className="size-5" />正在读取自动化任务…</div>;

	const selectedProjectName = (id: string) => localProjects.find((project) => project.id === id)?.name ?? "已移除项目";

	return (
		<div className="fw-auto-view flex min-h-0 flex-1 flex-col">
			<PageHeading icon="clock" title="自动化" detail={<p>定时运行提示词，或把同一任务批量分发到多个本地项目；执行使用真实会话，不会自动批准工具。</p>}
				actions={<Segmented items={[{ id: "schedule", label: "定时任务" }, { id: "batch", label: "批量任务" }]} active={tab} onChange={(next) => { setTab(next as "schedule" | "batch"); setError(""); }} />} />
			{error && <div role="alert" className="fw-auto-error">{error}</div>}
			<div className="fw-auto-body">
				<aside className="fw-auto-sidebar">
					<header className="fw-auto-sidebar-head"><div><strong>{tab === "schedule" ? "定时任务" : "批量任务"}</strong><small>{tab === "schedule" ? `${state.schedules.length} 个任务` : `${state.batches.length} 个任务`}</small></div><Button size="sm" variant="ghost" onClick={tab === "schedule" ? newSchedule : newBatch}><Icon name="plus" className="size-4" /></Button></header>
					<div className="fw-auto-list">
						{tab === "schedule" ? state.schedules.map((task) => (
							<div key={task.id} className={`fw-auto-list-item ${schedule.id === task.id ? "is-active" : ""}`}>
								<button type="button" onClick={() => selectSchedule(task)} title={task.name}>
									<span className="min-w-0 flex-1"><strong>{task.name}</strong><small>{selectedProjectName(task.projectId)} · {describeSpec(task.schedule)}</small><em>{task.enabled ? `下次 ${formatTime(task.nextRunAt)}` : "已暂停"}</em></span>
								</button>
								<button type="button" className="fw-auto-toggle" title={task.enabled ? "暂停任务" : "启用任务"} aria-label={task.enabled ? `暂停 ${task.name}` : `启用 ${task.name}`} disabled={!!busy} onClick={() => void toggleScheduleEnabled(task)}><Icon name={task.enabled ? "pause" : "play"} className="size-3.5" /></button>
							</div>
						)) : state.batches.map((task) => (
							<div key={task.id} className={`fw-auto-list-item ${batch.id === task.id ? "is-active" : ""}`}>
								<button type="button" onClick={() => selectBatch(task)} title={task.name}>
									<span className="min-w-0 flex-1"><strong>{task.name}</strong><small>{task.projectIds.length} 个项目 · 并发 {task.concurrency} · 超时 {task.timeoutMinutes} 分钟</small><em>{task.projectIds.map(selectedProjectName).slice(0, 3).join("、")}{task.projectIds.length > 3 ? "…" : ""}</em></span>
								</button>
							</div>
						))}
						{(tab === "schedule" ? state.schedules.length === 0 : state.batches.length === 0) && <p className="fw-auto-empty-note">{tab === "schedule" ? "还没有定时任务。创建一个单次、间隔、每天、每周或 Cron 任务，在应用运行时按计划执行。" : "还没有批量任务。把同一个提示词分发到多个本地项目目录，每个项目使用独立会话与并发控制。"}</p>}
					</div>
				</aside>

				<main className="fw-auto-main">
					{tab === "schedule" ? <>
						<section className="fw-auto-editor">
							<header className="fw-auto-editor-head"><div><h2>{schedule.id ? "编辑定时任务" : "新建定时任务"}</h2><p>任务在 FloWork 运行时调度；需要写入、命令审批或额外提问时会停止并标记「需要确认」，不会自动批准。</p></div>{schedule.id && <div className="flex gap-2"><Button size="sm" disabled={!!busy} onClick={() => schedule.id && runScheduleNow(schedule.id)}><Icon name="play" className="size-3.5" />立即运行</Button><Button size="sm" variant="ghost" disabled={!!busy} onClick={() => schedule.id && void removeSchedule(schedule.id)}><Icon name="trash-2" className="size-3.5" />删除</Button></div>}</header>
							<div className="fw-auto-form">
								<div className="fw-auto-row">
									<label><span>任务名称</span><Input aria-label="定时任务名称" value={schedule.name} onChange={(event) => setSchedule({ ...schedule, name: event.target.value })} placeholder="例如：每日代码质量检查" /></label>
									<label><span>项目</span><select aria-label="定时任务项目" className="fw-auto-select" value={schedule.projectId} onChange={(event) => setSchedule({ ...schedule, projectId: event.target.value })}>{localProjects.map((project) => <option key={project.id} value={project.id}>{projectName(project)}</option>)}</select></label>
								</div>
								<label><span>提示词</span><textarea aria-label="定时任务提示词" rows={5} value={schedule.prompt} onChange={(event) => setSchedule({ ...schedule, prompt: event.target.value })} placeholder="每次执行时发送给新会话（或继续会话）的任务内容…" /></label>
								<div className="fw-auto-row">
									<label><span>执行方式</span><select aria-label="定时方式" className="fw-auto-select" value={schedule.type} onChange={(event) => setSchedule({ ...schedule, type: event.target.value as ScheduleDraft["type"] })}>
										<option value="once">单次执行</option><option value="interval">每隔 N 分钟</option><option value="daily">每天</option><option value="weekly">每周</option><option value="cron">Cron 表达式</option>
									</select></label>
									{schedule.type === "once" && <label><span>执行时间</span><Input aria-label="单次执行时间" type="datetime-local" value={schedule.onceAt} onChange={(event) => setSchedule({ ...schedule, onceAt: event.target.value })} /></label>}
									{schedule.type === "interval" && <label><span>间隔（分钟）</span><Input aria-label="间隔分钟" type="number" min={1} value={schedule.minutes} onChange={(event) => setSchedule({ ...schedule, minutes: Number(event.target.value) })} /></label>}
									{(schedule.type === "daily" || schedule.type === "weekly") && <label><span>时间（24 小时）</span><Input aria-label="每日执行时间" type="time" value={schedule.time} onChange={(event) => setSchedule({ ...schedule, time: event.target.value })} /></label>}
									{schedule.type === "weekly" && <label><span>星期</span><select aria-label="星期" className="fw-auto-select" value={schedule.weekday} onChange={(event) => setSchedule({ ...schedule, weekday: Number(event.target.value) })}>{WEEKDAYS.map((label, index) => <option key={index} value={index}>{label}</option>)}</select></label>}
									{schedule.type === "cron" && <label className="fw-auto-wide"><span>Cron（分 时 日 月 周）</span><Input aria-label="Cron 表达式" value={schedule.cron} onChange={(event) => setSchedule({ ...schedule, cron: event.target.value })} placeholder="0 9 * * 1-5" /></label>}
								</div>
								<div className="fw-auto-checks">
									<label className="fw-auto-check"><input type="checkbox" checked={schedule.enabled} onChange={(event) => setSchedule({ ...schedule, enabled: event.target.checked })} /><span>启用自动调度（Cron 使用本机时区）</span></label>
									<label className="fw-auto-check"><input type="checkbox" checked={schedule.continueSession} onChange={(event) => setSchedule({ ...schedule, continueSession: event.target.checked })} /><span>接着上次会话继续（关闭时每次新建会话）</span></label>
								</div>
							</div>
							<footer className="fw-auto-editor-foot"><span>{schedule.id ? `下次执行：${formatTime(state.schedules.find((item) => item.id === schedule.id)?.nextRunAt)}` : "保存后按计划执行；也可随时点击「立即运行」验证"}</span><Button size="sm" variant="primary" disabled={!!busy} onClick={() => void saveSchedule()}><Icon name="check" className="size-3.5" />{busy === "save-schedule" ? "保存中…" : "保存任务"}</Button></footer>
						</section>
						<section className="fw-auto-runs">
							<header className="fw-auto-runs-head"><div><h2>执行记录</h2><span>{schedule.id ? "当前任务的最近运行" : "最近运行"}</span></div><Button size="sm" variant="ghost" disabled={!scheduleRuns.length} onClick={() => void clearRuns("schedule")}>清空记录</Button></header>
							{scheduleRuns.length === 0 ? <p className="fw-auto-empty-note">还没有运行记录。</p> : scheduleRuns.map((run: ScheduledRun) => <div key={run.id} className="fw-auto-run-card">
								<header><div className="min-w-0"><strong>{run.taskName}</strong><small>{formatTime(run.startedAt, true)}{run.endedAt ? ` → ${formatTime(run.endedAt, true)}` : ""}</small></div><RunStatus status={run.status} /></header>
								{run.error && <p className="fw-auto-error-text">{run.error}</p>}
								{run.output && <pre>{run.output.length > 2400 ? `${run.output.slice(0, 2400)}…` : run.output}</pre>}
							</div>)}
						</section>
					</> : <>
						<section className="fw-auto-editor">
							<header className="fw-auto-editor-head"><div><h2>{batch.id ? "编辑批量任务" : "新建批量任务"}</h2><p>每个项目创建独立会话；并发受全局 worker 和本任务并发数限制，遇到审批会停止该项并继续其他项目。</p></div>{batch.id && <div className="flex gap-2"><Button size="sm" variant="primary" disabled={!!busy} onClick={() => startBatch(batch.id!)}><Icon name="play" className="size-3.5" />开始执行</Button><Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void removeBatch(batch.id!)}><Icon name="trash-2" className="size-3.5" />删除</Button></div>}</header>
							<div className="fw-auto-form">
								<div className="fw-auto-row">
									<label><span>任务名称</span><Input aria-label="批量任务名称" value={batch.name} onChange={(event) => setBatch({ ...batch, name: event.target.value })} placeholder="例如：检查过期依赖" /></label>
									<label><span>并发数（1–4）</span><Input aria-label="批量并发数" type="number" min={1} max={4} value={batch.concurrency} onChange={(event) => setBatch({ ...batch, concurrency: Number(event.target.value) })} /></label>
									<label><span>单项目超时（分钟）</span><Input aria-label="批量超时" type="number" min={1} max={120} value={batch.timeoutMinutes} onChange={(event) => setBatch({ ...batch, timeoutMinutes: Number(event.target.value) })} /></label>
								</div>
								<label><span>提示词</span><textarea aria-label="批量任务提示词" rows={5} value={batch.prompt} onChange={(event) => setBatch({ ...batch, prompt: event.target.value })} placeholder="发送给每个项目独立会话的提示词…" /></label>
								<div className="fw-auto-projects">
									<div className="fw-auto-projects-head"><span>选择项目（{batch.projectIds.length}/{localProjects.length}）</span><div><Button size="sm" variant="ghost" onClick={() => setBatch({ ...batch, projectIds: localProjects.map((project) => project.id) })}>全选</Button><Button size="sm" variant="ghost" onClick={() => setBatch({ ...batch, projectIds: [] })}>清空</Button></div></div>
									<div className="fw-auto-project-grid">{localProjects.map((project) => <label key={project.id} className={`fw-auto-project ${batch.projectIds.includes(project.id) ? "is-selected" : ""}`}><input type="checkbox" checked={batch.projectIds.includes(project.id)} onChange={(event) => setBatch({ ...batch, projectIds: event.target.checked ? [...new Set([...batch.projectIds, project.id])] : batch.projectIds.filter((id) => id !== project.id) })} /><span className="min-w-0 flex-1 truncate" title={project.path}>{projectName(project)}</span></label>)}</div>
								</div>
							</div>
							<footer className="fw-auto-editor-foot"><span>每个项目生成一个独立会话，不共享上下文；运行前请确认提示词与项目范围。</span><div className="flex gap-2"><Button size="sm" disabled={!!busy} onClick={() => void saveBatch(false)}><Icon name="check" className="size-3.5" />{busy === "save-batch" ? "保存中…" : "保存任务"}</Button><Button size="sm" variant="primary" disabled={!!busy} onClick={() => void saveBatch(true)}><Icon name="play" className="size-3.5" />保存并开始</Button></div></footer>
						</section>
						<section className="fw-auto-runs">
							<header className="fw-auto-runs-head"><div><h2>执行记录</h2><span>{batch.id ? "当前任务的最近运行" : "最近运行"}</span></div><Button size="sm" variant="ghost" disabled={!batchRuns.length} onClick={() => void clearRuns("batch")}>清空记录</Button></header>
							{batchRuns.length === 0 ? <p className="fw-auto-empty-note">还没有批量执行记录。</p> : batchRuns.map((run) => <BatchRunView key={run.id} run={run} onCancel={(id) => cancelBatchRun(id)} />)}
						</section>
					</>}
				</main>
			</div>
		</div>
	);
}
