/** 底部状态行：项目、会话数、待确认项与用量。 */
import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import { formatTokens } from "../lib/format";
import { summarizeUsage } from "../lib/usage";
import { projectName, useApp, waitingCount } from "../store";
import { Icon } from "./Icon";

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

function Usage() {
	const state = useApp((s) => s.state);
	const messages = useApp((s) => s.messages);

	const totals = useMemo(() => summarizeUsage(messages), [messages]);

	const contextWindow = state?.model?.contextWindow;
	const contextPct = contextWindow && totals.lastContext ? Math.min(100, Math.round((totals.lastContext / contextWindow) * 100)) : null;

	return (
		<>
			{totals.input + totals.output > 0 && (
				<span
					className="shrink-0 px-2.5 tabular-nums"
					title={`累计输入 ${totals.input.toLocaleString()}（含缓存读 ${totals.cacheRead.toLocaleString()} / 写 ${totals.cacheWrite.toLocaleString()}）/ 输出 ${totals.output.toLocaleString()} token 与费用`}
				>
					↑{formatTokens(totals.input)} ↓{formatTokens(totals.output)}
					{totals.cost > 0 ? ` $${totals.cost.toFixed(3)}` : ""}
				</span>
			)}
			{contextPct !== null && (
				<span
					className="flex shrink-0 items-center gap-1.5 px-2.5"
					title="最近一次请求占用的上下文窗口"
				>
					ctx
					<span className="h-1.5 w-14 overflow-hidden rounded-full bg-panel-2">
						<span
							className={`block h-full rounded-full ${contextPct >= 80 ? "bg-warn" : "bg-primary"}`}
							style={{ width: `${contextPct}%` }}
						/>
					</span>
					<span className="tabular-nums">{contextPct}%</span>
				</span>
			)}
		</>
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
			<span className="flex items-center gap-1.5 px-2.5 font-medium text-fg">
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
			{view === "chat" && <Usage />}
			{node && <span className="px-2.5 text-faint">node {node}</span>}
			<span className="px-2.5 text-faint">桌面版</span>
		</footer>
	);
}
