/** 仅为会话页提供项目索引；全局入口由顶部导航负责。 */
import { useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api, errorText } from "../api/client";
import { useApp } from "../store";
import { Icon } from "./Icon";
import { askText } from "./PromptDialog";
import { Menu } from "./sidebar/Menu";
import { ProjectTree } from "./sidebar/ProjectTree";
import { ResizeHandle, usePersistentWidth } from "./ResizeHandle";

export function Sidebar({ floating = false }: { floating?: boolean }) {
	const dismiss = () => useApp.setState({ sidebarDrawerOpen: false });
	const closeButton = useRef<HTMLButtonElement>(null);
	useLayoutEffect(() => {
		if (!floating) return;
		closeButton.current?.focus({ preventScroll: true });
		return () => document.getElementById("fw-project-sidebar-toggle")?.focus({ preventScroll: true });
	}, [floating]);
	const hasProject = useApp((s) => s.activeProjectId !== null);
	const canNewSession = useApp((s) => s.handleId !== null && hasProject);
	const { importProjects, setView, setDiscoverOpen, pushNotice, newSession } = useApp.getState();
	const projectIds = useApp(useShallow((s) => s.projects.projects.map((p) => p.id)));
	const expandedCount = useApp((s) => projectIds.filter((id) => s.expanded[id]).length);
	const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
	const width = usePersistentWidth("flowork.sidebarWidth", 248, 200, 520);

	/** 一键折叠 / 展开所有项目的会话列表 */
	const setAllExpanded = (open: boolean) => {
		const { toggleExpanded, expanded } = useApp.getState();
		for (const id of projectIds) if (!!expanded[id] !== open) toggleExpanded(id, open);
	};

	return (
		<aside
			id="fw-project-sidebar"
			aria-label="项目与会话"
			onKeyDown={(e) => {
				if (floating && e.key === "Escape" && !e.defaultPrevented && !(e.target as Element).closest(".fw-float, input")) {
					e.preventDefault();
					e.stopPropagation();
					dismiss();
				}
			}}
			className="fw-context-sidebar relative flex shrink-0 flex-col"
			style={floating ? undefined : { width: width.width }}
		>
			{!floating && <ResizeHandle state={width} edge="right" label="调整项目栏宽度" />}
			<div className="fw-context-heading">
				<h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold">项目与会话</h2>
				<button
					type="button"
					disabled={!canNewSession}
					onClick={() => {
						setView("chat");
						void newSession();
					}}
					title="新会话 Ctrl+N"
					className="flex size-7 items-center justify-center rounded-full text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-40"
				>
					<Icon
						name="square-pen"
						className="size-4"
					/>
				</button>
				<button
					type="button"
					onClick={() => void importProjects()}
					title="导入文件夹（可多选）"
					className="flex size-7 items-center justify-center rounded-full text-muted hover:bg-panel-2 hover:text-fg"
				>
					<Icon
						name="folder-plus"
						className="size-4"
					/>
				</button>
				<button
					type="button"
					onClick={(e) => {
						const rect = e.currentTarget.getBoundingClientRect();
						setMenu({ x: Math.max(8, rect.right - 170), y: rect.bottom + 4 });
					}}
					title="更多"
					className="flex size-7 items-center justify-center rounded-full text-muted hover:bg-panel-2 hover:text-fg"
				>
					<Icon
						name="ellipsis"
						className="size-4"
					/>
				</button>
				{floating && <button ref={closeButton} type="button" onClick={dismiss} aria-label="关闭项目栏" title="关闭项目栏（Esc）" className="flex size-7 items-center justify-center rounded-full text-muted hover:bg-panel-2 hover:text-fg"><Icon name="x" className="size-4" /></button>}
			</div>

			<div className="min-h-0 flex-1 overflow-y-auto px-2 py-2.5">
				<nav aria-label="项目与会话">
					<ProjectTree />
				</nav>
			</div>

			{menu && (
				<Menu
					position={menu}
					onClose={() => setMenu(null)}
					items={[
						{ label: "导入文件夹…", onClick: () => void importProjects() },
						{ label: "添加远程项目（SSH）…", onClick: () => setView("remote") },
						{ label: "从已有会话发现项目…", onClick: () => setDiscoverOpen(true) },
						{ separator: true, label: "" },
						{
							label: "折叠全部会话",
							disabled: expandedCount === 0,
							onClick: () => setAllExpanded(false),
						},
						{
							label: "展开全部会话",
							disabled: projectIds.length === 0 || expandedCount >= projectIds.length,
							onClick: () => setAllExpanded(true),
						},
						{ separator: true, label: "" },
						{
							label: "新建分组…",
							onClick: async () => {
								const name = await askText({ title: "新建分组", placeholder: "分组名称" });
								if (name?.trim()) void api.projects.groupCreate(name.trim()).catch((e: unknown) => pushNotice("error", errorText(e)));
							},
						},
					]}
				/>
			)}
		</aside>
	);
}
