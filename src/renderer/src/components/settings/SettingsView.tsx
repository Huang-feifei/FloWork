/**
 * 设置页：顶部为分区索引，下方为独立配置工作面。
 *
 * 导航按「模型接入 / 能力 / 本机与系统」分三组：自定义端点是模型接入的主入口，
 * pi 内置供应商折叠在自定义端点页里（多数用户只接自己的中转，不需要那 17 个内置项）。
 */
import { useState } from "react";
import { type SettingsTab, useApp } from "../../store";
import { Icon, type IconName } from "../Icon";
import { PageHeading } from "../PageHeading";
import { Button, Input } from "../ui";
import { AppearanceTab } from "./AppearanceTab";
import { CustomProvidersTab } from "./CustomProvidersTab";
import { PreferencesTab } from "./PreferencesTab";
import { SubagentTab } from "./SubagentTab";
import { McpTab } from "./McpTab";
import { KernelTab } from "./KernelTab";
import { RawConfigTab } from "./RawConfigTab";
import { ResourcesTab } from "./ResourcesTab";

type Tab = { id: SettingsTab; label: string; icon: IconName; desc: string };

const GROUPS: Array<{ title: string; tabs: Tab[] }> = [
	{
		title: "模型接入",
		tabs: [
			{
				id: "custom",
				label: "自定义端点",
				icon: "git-fork",
				desc: "接入任意 OpenAI / Anthropic 兼容接口、本地模型或中转服务；写入 models.json。",
			},
		],
	},
	{
		title: "能力",
		tabs: [
			{ id: "resources", label: "技能与扩展", icon: "files", desc: "当前项目可用的技能、扩展、提示模板与 pi 包；导入、启用 / 禁用、删除。" },
			{ id: "mcp", label: "MCP 服务", icon: "server", desc: "接入 Model Context Protocol 服务器，扩展本地与网络工具；写入 mcp.json。" },
			{ id: "subagent", label: "子代理", icon: "git-fork", desc: "子代理总开关、并行任务上限、并发数与默认模型；写入 settings.json。" },
		],
	},
	{
		title: "本机与系统",
		tabs: [
			{ id: "preferences", label: "偏好设置", icon: "settings", desc: "默认模型、工具、Shell、代理等 pi 设置，写入 settings.json。" },
			{ id: "appearance", label: "外观", icon: "palette", desc: "主题、强调色、字体与窗口背景；只保存在本机，不改变会话与模型行为。" },
			{ id: "raw", label: "配置文件", icon: "file-json", desc: "直接编辑 settings.json 与 models.json。" },
			{ id: "kernel", label: "内核更新", icon: "cpu", desc: "通过 GitHub Releases 独立更新 Pi 内核，无需重新安装 FloWork。" },
		],
	},
];

const ALL_TABS = GROUPS.flatMap((g) => g.tabs);

export function SettingsView() {
	const tab = useApp((s) => s.settingsTab);
	const info = useApp((s) => s.info);
	const [query, setQuery] = useState("");
	const { setView } = useApp.getState();
	const current = ALL_TABS.find((t) => t.id === tab) ?? ALL_TABS[0];

	const search = query.trim().toLocaleLowerCase();
	const visibleGroups = GROUPS.map((group) => ({ ...group, tabs: group.tabs.filter((item) => `${group.title} ${item.label} ${item.desc}`.toLocaleLowerCase().includes(search)) })).filter((group) => group.tabs.length);

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<PageHeading title="设置" icon="settings" detail="配置模型、工具与本机工作环境。"
				actions={<Button size="sm" onClick={() => setView("settings", "raw")}><Icon name="file-json" className="size-3.5" />打开配置文件</Button>} />
			<nav aria-label="设置分类" className="fw-settings-index">
				<div className="fw-settings-groups">
					{visibleGroups.map((group) => <div key={group.title} className="fw-settings-group">
						<h2>{group.title}</h2>
						<div className="fw-settings-links">
							{group.tabs.map((item) => <button key={item.id} type="button" aria-current={item.id === tab ? "page" : undefined}
								className="fw-side-row" onClick={() => setView("settings", item.id)}>
								<Icon name={item.icon} className="size-3.5" /><span>{item.label}</span>
							</button>)}
						</div>
					</div>)}
					{!visibleGroups.length && <p className="self-center text-sm text-muted">没有匹配的设置。</p>}
				</div>
				<div className="relative w-40 shrink-0 self-center">
					<Icon name="search" className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted" />
					<Input aria-label="查找设置" placeholder="查找设置" type="search" value={query} onChange={(event) => setQuery(event.target.value)} className="h-8 pl-8! text-xs!" />
				</div>
			</nav>
			<div className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-bg px-[var(--fw-page-pad)] py-5">
				<article className="fw-settings-sheet">
					<h2 className="text-[22px] font-semibold tracking-tight">{current?.label}</h2>
					<p className="mt-1.5 mb-6 text-[13px] leading-relaxed text-muted">{current?.desc}</p>
					{tab === "custom" && <CustomProvidersTab />}
					{tab === "resources" && <ResourcesTab />}
					{tab === "mcp" && <McpTab />}
					{tab === "subagent" && <SubagentTab />}
					{tab === "preferences" && <PreferencesTab />}
					{tab === "appearance" && <AppearanceTab />}
					{tab === "raw" && <RawConfigTab />}
					{tab === "kernel" && <KernelTab />}
					{info?.agentDir && <p className="mt-7 truncate border-t border-border pt-3 text-[11px] text-muted" title={info.agentDir}>配置目录 <span className="font-mono">{info.agentDir}</span></p>}
				</article>
			</div>
		</div>
	);
}
