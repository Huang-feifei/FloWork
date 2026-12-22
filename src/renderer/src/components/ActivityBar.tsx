import { useState } from "react";
import { Icon, type IconName } from "./Icon";
import { AppUpdateNotice } from "./AppUpdateNotice";
import { type PersistentWidth, ResizeHandle } from "./ResizeHandle";
import { Sidebar } from "./Sidebar";
import { useApp } from "../store";

function ActivityItem({ icon, label, shortLabel, active, disabled, onClick }: {
	icon: IconName;
	label: string;
	shortLabel?: string;
	active?: boolean;
	disabled?: boolean;
	onClick: () => void;
}) {
	return (
		<button type="button" title={label} aria-label={label} aria-pressed={active} disabled={disabled} onClick={onClick} className="fw-rail-item">
			<Icon name={icon} className="size-[var(--activity-icon)] shrink-0" />
			<span>{shortLabel ?? label}</span>
		</button>
	);
}

/** 停靠时导航和项目共用一列；收起项目或进入独立工作区时保留图标栏。 */
export function ActivityBar({ dock }: { dock?: PersistentWidth }) {
	const view = useApp((s) => s.view);
	const rightPanel = useApp((s) => s.rightPanel);
	const localProject = useApp((s) => s.projects.projects.some((p) => p.id === s.activeProjectId && !p.hostId));
	const canStart = useApp((s) => s.handleId !== null && s.activeProjectId !== null);
	const { setView, setRightPanel, openRightPanel, newSession } = useApp.getState();
	const inChat = view === "chat";
	const [navCollapsed, setNavCollapsed] = useState(() => { try { return localStorage.getItem("flowork.sidebarNavCollapsed") === "1"; } catch { return false; } });
	const toggleNav = () => setNavCollapsed((value) => { const next = !value; try { localStorage.setItem("flowork.sidebarNavCollapsed", next ? "1" : "0"); } catch { /* ignore */ } return next; });
	return (
		<div className="fw-app-rail fw-deck" data-docked={!!dock} style={{ width: dock?.width }}>
			{dock && <ResizeHandle state={dock} edge="right" label="调整项目栏宽度" />}
			<nav className="fw-deck-links" aria-label="工作台导航" data-collapsed={navCollapsed ? "true" : undefined}>
				{dock && <div className="fw-deck-nav-heading"><span>工作区</span><button type="button" onClick={toggleNav} aria-expanded={!navCollapsed} aria-label={navCollapsed ? "展开工作区导航" : "收起工作区导航"} title={navCollapsed ? "展开工作区导航" : "收起工作区导航"}><Icon name="chevron-down" className={`size-3.5 transition-transform ${navCollapsed ? "-rotate-90" : ""}`} /></button></div>}
				{dock ? (
					<ActivityItem icon="square-pen" label="新会话" disabled={!canStart} onClick={() => void newSession()} />
				) : (
					<ActivityItem icon="messages" label="会话" active={inChat || view === "review"} onClick={() => setView("chat")} />
				)}
				{(!dock || !navCollapsed) && <>
				<ActivityItem icon="git-branch" label="Git 工作台" shortLabel="Git" active={view === "git"} onClick={() => setView("git")} />
				<ActivityItem icon="github" label="GitHub" active={view === "github"} onClick={() => setView("github")} />
				<ActivityItem icon="book-open" label="知识库" active={view === "knowledge"} onClick={() => setView("knowledge")} />
				<ActivityItem icon="bot" label="智能体" active={view === "agents"} onClick={() => setView("agents")} />
				<ActivityItem icon="git-fork" label="团队" active={view === "teams"} onClick={() => setView("teams")} />
				<ActivityItem icon="clock" label="自动化" active={view === "automation"} onClick={() => setView("automation")} />
				<ActivityItem icon="upload" label="发布" active={view === "release"} onClick={() => setView("release")} />
				<ActivityItem icon="file-code" label="项目记忆" shortLabel="记忆" active={localProject && inChat && rightPanel === "memory"} disabled={!localProject} onClick={() => inChat && rightPanel === "memory" ? setRightPanel(null) : openRightPanel("memory")} />
				<ActivityItem icon="palette" label="设计画布" shortLabel="设计" active={view === "design"} onClick={() => setView("design")} />
				<ActivityItem icon="server" label="远程主机（SSH）" shortLabel="远程" active={view === "remote"} onClick={() => setView("remote")} />
				<ActivityItem icon="database" label="数据库" active={view === "database"} onClick={() => setView("database")} />
				</>}
			</nav>
			{dock && <Sidebar />}
			<div className="fw-deck-system">
				<nav className="fw-deck-media" aria-label="图片工具">
					<ActivityItem icon="sparkles" label="图片生成" active={view === "imagegen"} onClick={() => setView("imagegen")} />
					<ActivityItem icon="image" label="图片库" active={view === "gallery"} onClick={() => setView("gallery")} />
				</nav>
				<div className="fw-deck-settings">
					<AppUpdateNotice />
					<ActivityItem icon="settings" label="设置" active={view === "settings"} onClick={() => setView("settings")} />
				</div>
			</div>
		</div>
	);
}
