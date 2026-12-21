/** 设置页：Vetta 风格窄侧栏 + 居中内容列；保留独立滚动与搜索。 */
import { useState } from "react";
import { type SettingsTab, useApp } from "../../store";
import { Icon, type IconName } from "../Icon";
import { Input } from "../ui";
import { AppearanceTab } from "./AppearanceTab";
import { CustomProvidersTab } from "./CustomProvidersTab";
import { PreferencesTab } from "./PreferencesTab";
import { SubagentTab } from "./SubagentTab";
import { BrowserUseTab } from "./BrowserUseTab";
import { RemoteAccessTab } from "./RemoteAccessTab";
import { McpTab } from "./McpTab";
import { RawConfigTab } from "./RawConfigTab";
import { ResourcesTab } from "./ResourcesTab";
import { MarketplaceTab } from "./MarketplaceTab";

type Tab = { id: SettingsTab; label: string; icon: IconName; desc: string; group: string };

const GROUP_DEFS: Array<{ title: string; tabs: Array<Omit<Tab, "group">> }> = [
	{
		title: "模型接入",
		tabs: [
			{ id: "custom", label: "自定义端点", icon: "git-fork", desc: "接入任意 OpenAI / Anthropic 兼容接口、本地模型或中转服务；写入 models.json。" },
		],
	},
	{
		title: "能力",
		tabs: [
			{ id: "resources", label: "技能与扩展", icon: "files", desc: "当前项目可用的技能、扩展、提示模板与 pi 包；导入、启用 / 禁用、删除。" },
			{ id: "market", label: "能力市场", icon: "star", desc: "浏览官方精选技能与提示模板，安装、更新或卸载到全局或当前项目。" },
			{ id: "mcp", label: "MCP 服务", icon: "server", desc: "接入 Model Context Protocol 服务器，扩展本地与网络工具；写入 mcp.json。" },
			{ id: "browser-use", label: "浏览器操作", icon: "globe", desc: "通过 browser-use 技能让 AI 打开网页、操作表单、截图和验证本地页面。" },
			{ id: "subagent", label: "子代理", icon: "git-fork", desc: "子代理总开关、并行任务上限、并发数与默认模型；写入 settings.json。" },
		],
	},
	{
		title: "本机与系统",
		tabs: [
			{ id: "remote-access", label: "远程连接", icon: "globe", desc: "用手机浏览器在局域网查看和继续电脑上的会话；配对码一次性使用，支持外网中继与桌面控制。" },
			{ id: "preferences", label: "偏好设置", icon: "settings", desc: "默认模型、工具、Shell、代理等 pi 设置，写入 settings.json。" },
			{ id: "appearance", label: "外观", icon: "palette", desc: "主题、强调色、字体与窗口背景；只保存在本机，不改变会话与模型行为。" },
			{ id: "raw", label: "配置文件", icon: "file-json", desc: "直接编辑 settings.json 与 models.json。" },
		],
	},
];

const ALL_TABS: Tab[] = GROUP_DEFS.flatMap((group) => group.tabs.map((tab) => ({ ...tab, group: group.title })));

export function SettingsView() {
	const tab = useApp((s) => s.settingsTab);
	const info = useApp((s) => s.info);
	const [query, setQuery] = useState("");
	const { setView } = useApp.getState();
	const current = ALL_TABS.find((item) => item.id === tab) ?? ALL_TABS[0];

	const search = query.trim().toLocaleLowerCase();
	const visibleTabs = ALL_TABS.filter((item) => `${item.group} ${item.label} ${item.desc}`.toLocaleLowerCase().includes(search));

	return (
		<div className="fw-settings flex min-h-0 min-w-0 flex-1 flex-col">
			<div className="fw-settings-layout">
				<nav aria-label="设置分类" className="fw-settings-index">
					<div className="fw-settings-sidebar-head">
						<h1>设置</h1>
						<button type="button" className="fw-settings-config-button" title="打开配置文件" aria-label="打开配置文件" onClick={() => setView("settings", "raw")}>
							<Icon name="file-json" className="size-4" />
						</button>
					</div>
					<div className="fw-settings-search relative">
						<Icon name="search" className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted" />
						<Input aria-label="查找设置" placeholder="查找设置" type="search" value={query} onChange={(event) => setQuery(event.target.value)} className="h-8 pl-8! text-xs!" />
					</div>
					<div className="fw-settings-groups">
						{visibleTabs.map((item) => (
							<button key={item.id} type="button" aria-current={item.id === tab ? "page" : undefined} className="fw-settings-nav-item" title={item.desc} onClick={() => setView("settings", item.id)}>
								<Icon name={item.icon} />
								<span>{item.label}</span>
							</button>
						))}
						{!visibleTabs.length && <p role="status" className="px-2 py-2 text-xs leading-5 text-muted">没有匹配的设置，试试其他关键词。</p>}
					</div>
					<p className="fw-settings-local-note"><Icon name="settings" className="size-3.5 shrink-0" /><span>设置保存在本机</span></p>
				</nav>
				<div key={tab} className="fw-settings-content">
					<article className="fw-settings-sheet">
						<header className="fw-settings-section-heading">
							<h2>{current?.label}</h2>
							<p>{current?.desc}</p>
						</header>
						{tab === "custom" && <CustomProvidersTab />}
						{tab === "resources" && <ResourcesTab />}
						{tab === "market" && <MarketplaceTab />}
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
