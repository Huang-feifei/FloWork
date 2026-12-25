/** 底部状态行：项目、会话数、待确认项与用量。 */
import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorText } from "../api/client";
import { useBrowserOcclusion } from "../lib/browser";
import { formatTokens } from "../lib/format";
import { sessionUsage } from "../lib/usage";
import { projectName, useApp, waitingCount } from "../store";
import { Icon } from "./Icon";
import { UsageCard } from "./usage/UsageCard";

/** 与会话运行数区分：面板收起后也能发现本项目仍在运行的服务。 */
function ProjectServiceStatus({ projectId }: { projectId: string }) {
	const [count, setCount] = useState<number | null>(null);
	useEffect(() => {
		let revision = 0;
		const refresh = async () => {
			const request = ++revision;
			try {
				const list = await api.services.list(projectId);
				if (request === revision) setCount(list.filter((item) => item.status !== "exited").length);
			} catch { if (request === revision) setCount(null); }
		};
		const unsubscribe = api.onPush((push) => {
			if (push.type === "project_services_changed" && push.projectId === projectId) void refresh();
		});
		void refresh();
		return () => { revision++; unsubscribe(); };
	}, [projectId]);
	return <button type="button" title="查看本项目的托管进程、日志和停止操作" className="shrink-0 rounded px-2 hover:bg-panel-2 hover:text-fg" onClick={() => {
		const app = useApp.getState();
		app.setPanelTab("project-processes");
		app.setTerminalPanel(true);
	}}>项目进程{count !== null && ` · ${count}`}</button>;
}

function Usage({ project }: { project: string }) {
	const state = useApp((s) => s.state);
	const handleId = useApp((s) => s.handleId);
	const messages = useApp((s) => s.messages);
	const pushNotice = useApp((s) => s.pushNotice);
	const [open, setOpen] = useState(false);
	const [compacting, setCompacting] = useState(false);
	const root = useRef<HTMLDivElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const usage = useMemo(
		() => sessionUsage(messages, state?.model, state?.contextUsage),
		[messages, state?.model, state?.contextUsage],
	);
	const compact = async () => {
		if (!handleId || compacting) return;
		setCompacting(true);
		try {
			await api.session(handleId, { type: "compact" });
		} catch (error) {
			pushNotice("error", errorText(error));
		} finally {
			setCompacting(false);
		}
	};
	const totals = usage.totals;
	const contextPct = usage.percent === null ? null : Math.min(100, Math.max(0, Math.round(usage.percent)));
	const hasUsage = totals.requests > 0 || usage.latest !== null;
	useBrowserOcclusion(open);

	const close = () => {
		setOpen(false);
		trigger.current?.focus({ preventScroll: true });
	};

	useEffect(() => {
		if (!open) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			event.preventDefault();
			setOpen(false);
			trigger.current?.focus({ preventScroll: true });
		};
		const outside = (event: PointerEvent) => {
			if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
		};
		window.addEventListener("keydown", onKey);
		window.addEventListener("pointerdown", outside);
		return () => {
			window.removeEventListener("keydown", onKey);
			window.removeEventListener("pointerdown", outside);
		};
	}, [open]);

	return (
		<div ref={root} className="fw-usage-anchor">
			<button
				ref={trigger}
				type="button"
				className="fw-usage-trigger"
				aria-label="会话用量"
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-controls={open ? "fw-usage-popover" : undefined}
				title="查看当前会话上下文、缓存和累计用量"
				onClick={() => setOpen((value) => !value)}
			>
				{hasUsage ? (
					<span className="tabular-nums">
						↑{formatTokens(totals.input)} ↓{formatTokens(totals.output)}
						{totals.cost > 0 ? ` $${totals.cost.toFixed(3)}` : ""}
					</span>
				) : <span>用量</span>}
				{contextPct !== null && (
					<span className="flex items-center gap-1" title="最近一次请求占用的上下文窗口">
						ctx
						<span className="h-1.5 w-10 overflow-hidden rounded-full bg-panel-2">
							<span
								className={`block h-full rounded-full ${contextPct >= 80 ? "bg-warn" : "bg-primary"}`}
								style={{ width: `${contextPct}%` }}
							/>
						</span>
						<span className="tabular-nums">{contextPct}%</span>
					</span>
				)}
				<Icon name={open ? "chevron-down" : "chevron-up"} className="size-3" />
			</button>
			{open && (
				<div id="fw-usage-popover" className="fw-usage-popover" role="dialog" aria-label="会话用量">
					<UsageCard
						key={state?.sessionId ?? "draft"}
						usage={usage}
						project={project}
						session={state?.sessionName ?? ""}
						compactionPolicy={state?.compactionPolicy}
						onCompact={handleId ? () => void compact() : undefined}
						compacting={compacting}
						onClose={close}
					/>
				</div>
			)}
		</div>
	);
}

export function StatusBar() {
	const info = useApp((s) => s.info);
	const connection = useApp((s) => s.connection);
	const activeOpen = useApp((s) => s.handleId !== null);
	const view = useApp((s) => s.view);
	const background = useApp((s) => s.background);
	const pending = useApp((s) => waitingCount(s));
	const extStatus = useApp((s) => s.extStatus);
	const project = useApp((s) => s.projects.projects.find((p) => p.id === s.activeProjectId) ?? null);
	const node = info?.versions.node;

	const backgroundRunning = Object.values(background).filter((s) => s.isRunning).length;
	const backgroundWaiting = Object.values(background).reduce((n, s) => n + waitingCount(s), 0);
	const workers = backgroundRunning + (activeOpen ? 1 : 0);
	const waiting = pending + backgroundWaiting;

	return (
		<footer className="fw-statusbar flex h-7 shrink-0 items-center gap-0.5 px-3 text-[11.5px] text-muted select-none">
			<span className="fw-runtime-meta flex items-center gap-1.5 px-2.5">
				<span className="tabular-nums">{connection === "open" ? `v${info?.version ?? "…"}` : connection === "error" ? "初始化失败" : "启动中"}</span>
			</span>
			{project && (
				<span
					className="flex items-center gap-1.5 px-2.5"
					title={project.path}
				>
					<Icon
						name="folder"
						className="size-3.5"
					/>
					{projectName(project)}
				</span>
			)}
			<span
				className="flex items-center gap-1.5 px-2.5"
				title="已打开会话的项目数"
			>
				<span className={`size-1.5 rounded-full ${connection === "open" ? "bg-ok" : "bg-warn"}`} />
				{workers} 个运行实例
			</span>
			{view === "chat" && project && !project.hostId && <ProjectServiceStatus key={project.id} projectId={project.id} />}
			{waiting > 0 && (
				<span className="flex items-center gap-1.5 rounded-full bg-warn-soft px-2.5 py-0.5 font-medium text-warn">
					<Icon
						name="shield-alert"
						className="size-3.5"
					/>
					{waiting} 待确认
				</span>
			)}
			<div className="flex-1" />
			{view === "chat" &&
				Object.entries(extStatus).map(([key, text]) => (
					<span
						key={key}
						className="max-w-64 truncate px-2.5 text-faint"
						title={`扩展状态 · ${key}：${text}`}
					>
						{text}
					</span>
				))}
			{view === "chat" && <Usage project={project ? projectName(project) : ""} />}
			{node && <span className="fw-runtime-meta px-2.5 text-faint">node {node}</span>}
		</footer>
	);
}
