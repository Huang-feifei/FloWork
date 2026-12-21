import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { projectSidebarVisible, useApp } from "./store";
import { useBrowserOcclusion } from "./lib/browser";
import { Notices } from "./components/Notices";
import { NoticeCenterDialog } from "./components/NoticeCenter";
import { AuthDialog } from "./components/settings/AuthDialog";
import { Button } from "./components/ui";
import { ActivityBar } from "./components/ActivityBar";
import { CommandPalette } from "./components/palette/CommandPalette";
import { PromptDialog } from "./components/PromptDialog";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { Sidebar } from "./components/Sidebar";
import { usePersistentWidth } from "./components/ResizeHandle";
import { UpdateDialog } from "./components/UpdateDialog";
import { DiscoverDialog } from "./components/sidebar/DiscoverDialog";
import { HostKeyDialog } from "./components/sidebar/HostKeyDialog";
import { StatusBar } from "./components/StatusBar";
import { SessionHeader, TerminalView } from "./components/terminal/TerminalView";
import { TitleBar } from "./components/TitleBar";
import { StartupIntro } from "./components/StartupIntro";
import { WelcomeView } from "./components/welcome/WelcomeView";
import { RightPanel } from "./components/panels/RightPanel";
import { WorkbenchEmpty } from "./components/PageHeading";

// 独立工作区按需加载，避免把非首屏依赖带进启动 chunk。
const SettingsView = lazy(() => import("./components/settings/SettingsView").then((m) => ({ default: m.SettingsView })));
const DatabaseView = lazy(() => import("./components/database/DatabaseView").then((m) => ({ default: m.DatabaseView })));
const ImageStudio = lazy(() => import("./components/imagegen/ImageStudio").then((m) => ({ default: m.ImageStudio })));
const ImageLibrary = lazy(() => import("./components/imagegen/ImageLibrary").then((m) => ({ default: m.ImageLibrary })));
const DesignView = lazy(() => import("./components/design/DesignView").then((m) => ({ default: m.DesignView })));
const ReviewView = lazy(() => import("./components/review/ReviewView").then((m) => ({ default: m.ReviewView })));
const GitView = lazy(() => import("./components/git/GitView").then((m) => ({ default: m.GitView })));
const KnowledgeView = lazy(() => import("./components/knowledge/KnowledgeView").then((m) => ({ default: m.KnowledgeView })));
const AgentCenterView = lazy(() => import("./components/agents/AgentCenterView").then((m) => ({ default: m.AgentCenterView })));
const TeamCenterView = lazy(() => import("./components/agents/TeamCenterView").then((m) => ({ default: m.TeamCenterView })));
const GithubView = lazy(() => import("./components/github/GithubView").then((m) => ({ default: m.GithubView })));
const ReleaseView = lazy(() => import("./components/release/ReleaseView").then((m) => ({ default: m.ReleaseView })));
const AutomationView = lazy(() => import("./components/automation/AutomationView").then((m) => ({ default: m.AutomationView })));
const BottomPanel = lazy(() => import("./components/terminal/BottomPanel").then((m) => ({ default: m.BottomPanel })));
const RemoteWorkspace = lazy(() => import("./components/terminal/RemoteWorkspace").then((m) => ({ default: m.RemoteWorkspace })));

function ViewFallback() {
	return <div className="flex min-h-0 flex-1 items-center justify-center bg-bg text-[13px] text-faint">加载中…</div>;
}

function BottomPanelSlot({ open }: { open: boolean }) {
	if (!open) return null;
	return (
		<Suspense fallback={<div className="flex h-[280px] shrink-0 items-center justify-center border-t border-border bg-bg text-[13px] text-faint">加载中…</div>}>
			<BottomPanel />
		</Suspense>
	);
}

function EmptyState() {
	const { importProjects, setView, setDiscoverOpen } = useApp.getState();
	const hasProjects = useApp((s) => s.projects.projects.length > 0);
	return (
		<WorkbenchEmpty
			icon="folder-open"
			title={hasProjects ? "从一个项目开始" : "导入你的第一个项目"}
			detail={hasProjects ? "从项目栏打开已有项目，或导入新的工作目录。" : "选择一个本地文件夹，把代码、会话和修改记录放进同一个工作台。"}
			actions={<>
				<Button variant="primary" onClick={() => void importProjects()}>导入文件夹</Button>
				<Button onClick={() => setView("remote")}>添加远程项目</Button>
				<Button variant="ghost" onClick={() => setDiscoverOpen(true)}>发现已有项目</Button>
				<Button variant="ghost" onClick={() => setView("settings", "custom")}>配置模型</Button>
			</>}
		/>
	);
}

export function App() {
	const view = useApp((s) => s.view);
	const activeProjectId = useApp((s) => s.activeProjectId);
	const sidebarOpen = useApp(projectSidebarVisible);
	const sidebarCompact = useApp((s) => s.sidebarCompact);
	const rightPanel = useApp((s) => s.rightPanel);
	const terminalPanelOpen = useApp((s) => s.terminalPanel);
	const [databaseOpened, setDatabaseOpened] = useState(view === "database");
	const [studioOpened, setStudioOpened] = useState(view === "imagegen");
	const hasWorkspaceSidebar = view === "chat";
	const hasInspector = rightPanel !== null;
	const frame = useRef<HTMLDivElement>(null);
	const drawer = hasWorkspaceSidebar && sidebarCompact && sidebarOpen;
	const docked = hasWorkspaceSidebar && !sidebarCompact && sidebarOpen;
	const sidebarWidth = usePersistentWidth("flowork.sidebarWidth", 232, 200, 520);
	useBrowserOcclusion(drawer);
	useLayoutEffect(() => {
		// 检视器打开时提前切换；断点不依赖抽屉自身的宽度，避免开合触发反复切换。
		const element = frame.current;
		if (!element) return;
		const sync = () => {
			const compact = hasWorkspaceSidebar && element.clientWidth <= (hasInspector ? 1320 : 1080);
			if (useApp.getState().sidebarCompact !== compact) useApp.setState({ sidebarCompact: compact, sidebarDrawerOpen: false });
		};
		sync();
		const observer = new ResizeObserver(sync);
		observer.observe(element);
		return () => observer.disconnect();
	}, [hasInspector, hasWorkspaceSidebar]);
	useEffect(() => {
		if (view === "database") setDatabaseOpened(true);
		if (view === "imagegen") setStudioOpened(true);
	}, [view]);

	useEffect(() => {
		void useApp.getState().init();
	}, []);

	return (
		<div className="relative h-full overflow-hidden font-sans text-[13px] text-fg antialiased">
			{/* 窗口背景，与系统材质和截图保持一致 */}
			<div className="fw-wallpaper absolute inset-0" />

			<div className="fw-shell fw-workbench relative flex h-full flex-col">
				<StartupIntro />
				<TitleBar sidebarWidth={docked ? sidebarWidth.width : undefined}>
					{hasWorkspaceSidebar && activeProjectId && <SessionHeader />}
				</TitleBar>

				<div ref={frame} className="fw-workspace-frame relative flex min-h-0 flex-1" data-module={view}>
					<ActivityBar dock={docked ? sidebarWidth : undefined} />
					{drawer && <>
						<div aria-hidden="true" className="fw-project-scrim" onClick={() => useApp.setState({ sidebarDrawerOpen: false })} />
						<div className="fw-project-drawer"><Sidebar floating /></div>
					</>}
					<div inert={drawer} className="fw-workspace-body flex min-w-0 flex-1 flex-col">
						<main className="relative flex min-h-0 flex-1 flex-col" data-view={view}>
							{(databaseOpened || view === "database") && (
								<div className={view === "database" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
									<Suspense fallback={<ViewFallback />}>
										<DatabaseView />
									</Suspense>
								</div>
							)}
							{(studioOpened || view === "imagegen") && (
								<div className={view === "imagegen" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
									<Suspense fallback={<ViewFallback />}>
										<ImageStudio active={view === "imagegen"} />
									</Suspense>
								</div>
							)}
							{view === "welcome" ? <WelcomeView /> : view === "remote" || view === "settings" ? (
								<Suspense fallback={<ViewFallback />}>
									{view === "remote" ? <RemoteWorkspace /> : <SettingsView />}
								</Suspense>
							) : view === "database" || view === "imagegen" ? (
								null
							) : view === "gallery" ? (
								<Suspense fallback={<ViewFallback />}>
									<ImageLibrary />
								</Suspense>
							) : view === "design" ? (
								<Suspense fallback={<ViewFallback />}>
									<DesignView />
								</Suspense>
							) : view === "review" ? (
								<Suspense fallback={<ViewFallback />}>
									<ReviewView />
								</Suspense>
							) : view === "git" ? (
								<Suspense fallback={<ViewFallback />}>
									<GitView />
								</Suspense>
							) : view === "knowledge" ? (
								<Suspense fallback={<ViewFallback />}>
									<KnowledgeView />
								</Suspense>
							) : view === "agents" ? (
								<Suspense fallback={<ViewFallback />}>
									<AgentCenterView />
								</Suspense>
							) : view === "teams" ? (
								<Suspense fallback={<ViewFallback />}>
									<TeamCenterView />
								</Suspense>
							) : view === "github" ? (
								<Suspense fallback={<ViewFallback />}>
									<GithubView />
								</Suspense>
							) : view === "release" ? (
								<Suspense fallback={<ViewFallback />}>
									<ReleaseView />
								</Suspense>
							) : view === "automation" ? (
								<Suspense fallback={<ViewFallback />}>
									<AutomationView />
								</Suspense>
							) : activeProjectId ? (
								// 远程项目同样是对话区：AI 的工具通过 SSH 在服务器上执行（运维会话）
								<TerminalView />
							) : (
								<div className="flex min-h-0 flex-1">
									<div className="flex min-w-0 flex-1"><EmptyState /></div>
									{rightPanel === "browser" && <RightPanel />}
								</div>
							)}
						</main>
						<BottomPanelSlot open={terminalPanelOpen && view !== "remote" && view !== "welcome" && view !== "git"} />
						<StatusBar />
					</div>
				</div>

				<Notices />
				<NoticeCenterDialog />
				<DiscoverDialog />
				<HostKeyDialog />
				<AuthDialog />
				<PromptDialog />
				<UpdateDialog />
				<ConfirmDialog />
				<CommandPalette />
			</div>
		</div>
	);
}
