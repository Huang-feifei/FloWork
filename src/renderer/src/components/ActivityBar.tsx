import { Icon, type IconName } from "./Icon";
import { AppUpdateNotice } from "./AppUpdateNotice";
import { useApp } from "../store";

type Section = "main" | "connections" | "media" | "settings";
type Item = {
	icon: IconName;
	shortLabel?: string;
	label: string;
	active?: boolean;
	disabled?: boolean;
	onClick: () => void;
};

function ActivityItem({ icon, label, shortLabel, active, disabled, onClick }: Item) {
	return (
		<button
			type="button"
			title={label}
			aria-label={label}
			aria-pressed={active}
			disabled={disabled}
			onClick={onClick}
			className="fw-rail-item"
		>
			<Icon name={icon} className="size-[var(--activity-icon)] shrink-0" />
			<span>{shortLabel ?? label}</span>
		</button>
	);
}

export function ActivityBar() {
	const view = useApp((s) => s.view);
	const hasProject = useApp((s) => s.activeProjectId !== null);
	const rightPanel = useApp((s) => s.rightPanel);
	const localProject = useApp((s) => s.projects.projects.some((p) => p.id === s.activeProjectId && !p.hostId));
	const { setView, setRightPanel, openRightPanel } = useApp.getState();
	const inChat = view === "chat";
	const items: Record<Section, Item[]> = {
		main: [
			{ icon: "folder-open", label: "开始使用", shortLabel: "开始", active: view === "welcome", onClick: () => setView("welcome") },
			{ icon: "messages", label: "会话", active: inChat || view === "review", onClick: () => setView("chat") },
			{ icon: "files", label: "项目文件", shortLabel: "文件", active: hasProject && inChat && rightPanel === "files", disabled: !hasProject, onClick: () => inChat && rightPanel === "files" ? setRightPanel(null) : openRightPanel("files") },
			{ icon: "file-code", label: "项目记忆", shortLabel: "记忆", active: localProject && inChat && rightPanel === "memory", disabled: !localProject, onClick: () => inChat && rightPanel === "memory" ? setRightPanel(null) : openRightPanel("memory") },
		],
		connections: [
			{ icon: "server", label: "远程主机（SSH）", shortLabel: "远程", active: view === "remote", onClick: () => setView("remote") },
			{ icon: "database", label: "数据库", active: view === "database", onClick: () => setView("database") },
		],
		media: [
			{ icon: "sparkles", label: "图片生成", shortLabel: "生成", active: view === "imagegen", onClick: () => setView("imagegen") },
			{ icon: "image", label: "图片库", active: view === "gallery", onClick: () => setView("gallery") },
		],
		settings: [{ icon: "settings", label: "设置", active: view === "settings", onClick: () => setView("settings") }],
	};
	const render = (group: Section) => items[group].map((item) => <ActivityItem key={item.label} {...item} />);
	return (
		<nav aria-label="工作台导航" className="fw-app-rail fw-deck">
			<div className="fw-deck-links">
				{render("main")}
				<span aria-hidden="true" className="fw-rail-separator" />
				{render("connections")}
				<span aria-hidden="true" className="fw-rail-separator" />
				{render("media")}
			</div>
			<div className="fw-deck-system">
				<AppUpdateNotice />
				{render("settings")}
			</div>
		</nav>
	);
}
