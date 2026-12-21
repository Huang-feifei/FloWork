import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState } from "react";
import { collectSessionFiles } from "../../lib/session-files";
import { useApp } from "../../store";
import { BrowserPanel } from "../browser/BrowserPanel";
import { Icon } from "../Icon";
import { ExecutionTreePanel } from "./ExecutionTreePanel";
import { PanelChooser, type PanelTab } from "./PanelChooser";
import { ProjectFiles } from "./ProjectFiles";
import { ProjectMemory } from "./ProjectMemory";
import { ServerFiles } from "./ServerFiles";
import { ServerStatus } from "./ServerStatus";
import { SessionFiles } from "./SessionFiles";
import { CheckpointsPanel } from "./CheckpointsPanel";
import "./checkpoints.css";
import "./conversation-inspector.css";

const DesignView = lazy(() => import("../design/DesignView").then(m => ({ default: m.DesignView })));

const PANEL_TABS: readonly PanelTab[] = [
	{ id: "files", label: "项目文件", hint: "浏览、搜索与引用项目文件", icon: "files" },
	{ id: "execution", label: "执行树", hint: "查看任务步骤和工具输出", icon: "list-tree" },
	{ id: "session", label: "会话文件", hint: "本会话读写过的文件", icon: "file-code" },
	{ id: "checkpoints", label: "检查点", hint: "查看每轮 AI 修改前的文件备份并恢复", icon: "undo" },
	{ id: "browser", label: "内置浏览器", hint: "在会话旁浏览网页或预览 HTML", icon: "globe" },
	{ id: "design", label: "设计画布", hint: "在会话旁查看和实时预览设计", icon: "palette" },
	{ id: "memory", label: "项目记忆", hint: "查看和管理跨会话共享的项目约定与决策", icon: "file-code" },
	{ id: "server", label: "服务器目录", hint: "浏览远端文件、上传和下载", icon: "folder-open", remoteOnly: true },
	{ id: "services", label: "服务状态", hint: "查看远端负载、服务与端口", icon: "server", remoteOnly: true },
];


export function useChangedCount(): number {
	const messages = useApp((s) => s.messages);
	const cwd = useApp((s) => s.cwd);
	return useMemo(
		() => collectSessionFiles(messages, cwd).filter((f) => f.changes.some((c) => !c.isError)).length,
		[messages, cwd],
	);
}

const WIDTH_KEY = "flowork.browserRatio";
const storedRatio = Number(localStorage.getItem(WIDTH_KEY));
const initialRatio = Number.isFinite(storedRatio) && storedRatio >= 0.25 && storedRatio <= 0.65 ? storedRatio : 0.48;

function browserWidth(available: number, ratio: number): number {
	const max = Math.min(available * 0.65, Math.max(0, available - 380));
	const min = Math.min(360, available * 0.45, max);
	return Math.round(Math.max(min, Math.min(max, available * ratio)));
}

export function RightPanel() {
	const panel = useApp((s) => s.rightPanel);
	const setRightPanel = useApp((s) => s.setRightPanel);
	const hasProject = useApp((s) => s.activeProjectId !== null);
	const isRemote = useApp((s) => !!s.projects.projects.find((p) => p.id === s.activeProjectId)?.hostId);
	const tabs = PANEL_TABS.filter((tab) => hasProject ? ((tab.id !== "memory" && tab.id !== "design") || !isRemote) && (!tab.remoteOnly || isRemote) : tab.id === "browser");
	// 项目切换后保存的工具页签可能不可用。
	const active = panel && tabs.some(tab => tab.id === panel) ? panel : tabs[0]?.id ?? null;
	const ref = useRef<HTMLElement>(null);
	const [available, setAvailable] = useState(0);
	const [ratio, setRatio] = useState(initialRatio);
	const drag = useRef<{ x: number; width: number; available: number } | null>(null);
	const width = browserWidth(available, ratio);

	useLayoutEffect(() => {
		const parent = ref.current?.parentElement;
		if (!parent) return;
		const measure = () => setAvailable(parent.getBoundingClientRect().width);
		const observer = new ResizeObserver(measure);
		observer.observe(parent);
		measure();
		return () => observer.disconnect();
	}, [panel]);

	if (!panel) return null;
	const isBrowser = active === "browser";
	const resizable = isBrowser || active === "design";

	return (
		<aside ref={ref} id="conversation-tools" aria-label="右侧工具面板" className="fw-inspector fw-conversation-inspector relative flex min-h-0 min-w-0 shrink-0 flex-col overflow-hidden border-l border-border"
			style={{ width: resizable ? (available ? width : "48%") : active === "memory" ? 380 : active === "session" ? 286 : active === "checkpoints" ? 330 : 300 }}>
			{resizable && <div role="separator" aria-label={isBrowser ? "调整浏览器宽度" : "调整设计面板宽度"} aria-orientation="vertical" tabIndex={0}
				aria-valuemin={Math.round(Math.min(360, available * 0.45))} aria-valuemax={Math.round(Math.max(0, available - 380))} aria-valuenow={width}
				className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize touch-none hover:bg-primary/40 focus:bg-primary/40 focus:outline-none"
				onPointerDown={(event) => {
					drag.current = { x: event.clientX, width, available };
					event.currentTarget.setPointerCapture(event.pointerId);
					event.preventDefault();
				}}
				onPointerMove={(event) => {
					const start = drag.current;
					if (!start || !start.available) return;
					setRatio(Math.max(0.25, Math.min(0.65, (start.width + start.x - event.clientX) / start.available)));
				}}
				onPointerUp={(event) => {
					drag.current = null;
					event.currentTarget.releasePointerCapture(event.pointerId);
					localStorage.setItem(WIDTH_KEY, String(ratio));
				}}
				onPointerCancel={() => { drag.current = null; }}
				onKeyDown={(event) => {
					if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
					event.preventDefault();
					const next = Math.max(0.25, Math.min(0.65, ratio + (event.key === "ArrowLeft" ? 0.02 : -0.02)));
					setRatio(next);
					localStorage.setItem(WIDTH_KEY, String(next));
				}} />}
			<div className="fw-inspector-header">
				<div className="min-w-0 flex-1">
					<div className="fw-inspector-kicker" aria-hidden="true">检视器</div>
					<PanelChooser tabs={tabs} active={active} onSelect={setRightPanel} />
				</div>
				<button
					type="button"
					onClick={() => setRightPanel(null)}
					title="收起工具面板"
					aria-label="收起工具面板"
					className="fw-inspector-dismiss flex size-7 shrink-0 items-center justify-center rounded-md text-muted hover:bg-panel-2 hover:text-fg focus-visible:outline-2 focus-visible:outline-primary"
				>
					<Icon name="x" className="size-3.5" />
				</button>
			</div>
			{active === "files" && <ProjectFiles />}
			{active === "memory" && <ProjectMemory />}
			{active === "execution" && <ExecutionTreePanel />}
			{active === "server" && isRemote && <ServerFiles />}
			{active === "services" && isRemote && <ServerStatus />}
			{active === "session" && <SessionFiles />}
			{active === "checkpoints" && <CheckpointsPanel />}
			{isBrowser && <BrowserPanel />}
			{active === "design" && <Suspense fallback={<p className="p-3 text-muted">正在加载设计…</p>}><DesignView compact /></Suspense>}
		</aside>
	);
}
