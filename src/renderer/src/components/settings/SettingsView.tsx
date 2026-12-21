/** 设置页：左侧分类与搜索，右侧独立滚动的配置工作面；不改变各页配置保存逻辑。 */
import { useState } from "react";
import { type SettingsTab, useApp } from "../../store";
import { Icon, type IconName } from "../Icon";
import { PageHeading } from "../PageHeading";
import { Button, Input } from "../ui";
import { AppearanceTab } from "./AppearanceTab";
import { CustomProvidersTab } from "./CustomProvidersTab";
import { PreferencesTab } from "./PreferencesTab";
import { SubagentTab } from "./SubagentTab";
import { BrowserUseTab } from "./BrowserUseTab";
import { RemoteAccessTab } from "./RemoteAccessTab";
import { McpTab } from "./McpTab";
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
			{ id: "browser-use", label: "浏览器操作", icon: "globe", desc: "通过 browser-use 技能让 AI 打开网页、操作表单、截图和验证本地页面。" },
			{ id: "subagent", label: "子代理", icon: "git-fork", desc: "子代理总开关、并行任务上限、并发数与默认模型；写入 settings.json。" },
		],
	},
	{
		title: "本机与系统",
		tabs: [
			{ id: "remote-access", label: "远程连接", icon: "globe", desc: "用手机浏览器在局域网查看和继续电脑上的会话；配对码一次性使用，后续扩展外网中继与桌面控制。" },
			{ id: "preferences", label: "偏好设置", icon: "settings", desc: "默认模型、工具、Shell、代理等 pi 设置，写入 settings.json。" },
			{ id: "appearance", label: "外观", icon: "palette", desc: "主题、强调色、字体与窗口背景；只保存在本机，不改变会话与模型行为。" },
			{ id: "raw", label: "配置文件", icon: "file-json", desc: "直接编辑 settings.json 与 models.json。" },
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
		<div className="fw-settings flex min-h-0 min-w-0 flex-1 flex-col">
			<PageHeading title="设置" icon="settings" detail="配置模型、工具与本机工作环境。"
				actions={<Button size="sm" onClick={() => setView("settings", "raw")}><Icon name="file-json" className="size-3.5" />打开配置文件</Button>} />
			<div className="fw-settings-layout">
				<nav aria-label="设置分类" className="fw-settings-index">
					<div className="fw-settings-search relative">
						<Icon name="search" className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted" />
						<Input aria-label="查找设置" placeholder="查找设置" type="search" value={query} onChange={(event) => setQuery(event.target.value)} className="h-8 pl-8! text-xs!" />
					</div>
					<div className="fw-settings-groups">
						{visibleGroups.map((group) => <div key={group.title} className="fw-settings-group">
							<h2>{group.title}</h2>
							<div className="fw-settings-links">
								{group.tabs.map((item) => <button key={item.id} type="button" aria-current={item.id === tab ? "page" : undefined}
									className="fw-side-row" title={item.desc} onClick={() => setView("settings", item.id)}>
									<Icon name={item.icon} className="size-3.5" /><span>{item.label}</span>
								</button>)}
							</div>
						</div>)}
						{!visibleGroups.length && <p role="status" className="px-2 text-xs leading-5 text-muted">没有匹配的设置，试试其他关键词。</p>}
					</div>
					<p className="fw-settings-local-note"><Icon name="settings" className="size-3.5 shrink-0" /><span>设置保存在本机</span></p>
				</nav>
				<div key={tab} className="fw-settings-content">
					<article className="fw-settings-sheet" aria-labelledby="settings-section-title">
						<header className="fw-settings-section-heading">
							<h2 id="settings-section-title">{current?.label}</h2>
							<p>{current?.desc}</p>
						</header>
						{tab === "custom" && <CustomProvidersTab />}
						{tab === "resources" && <ResourcesTab />}
						{tab === "mcp" && <McpTab />}
						{tab === "subagent" && <SubagentTab />}
						{tab === "browser-use" && <BrowserUseTab />}
						{tab === "remote-access" && <RemoteAccessTab />}
						{tab === "preferences" && <PreferencesTab />}
						{tab === "appearance" && <AppearanceTab />}
						{tab === "raw" && <RawConfigTab />}
						{info?.agentDir && <p className="fw-settings-config-path" title={info.agentDir}>配置目录 <span className="font-mono">{info.agentDir}</span></p>}
					</article>
				</div>
			</div>
		</div>
	);
}
