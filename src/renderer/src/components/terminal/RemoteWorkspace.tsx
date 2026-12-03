import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { SshHost } from "@shared/protocol";
import { api, errorText, hostKeyErrorHost } from "../../api/client";
import { relativeTime } from "../../lib/format";
import { type RemoteSection, useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Icon, type IconName } from "../Icon";
import { PageHeading, WorkbenchEmpty } from "../PageHeading";
import { Button, Select } from "../ui";
import { Menu } from "../sidebar/Menu";
import { RemoteHostDialog, RemoteProjectDialog } from "../sidebar/RemoteProjectDialog";
import type { RemoteTerminalRequest } from "./TerminalPanel";
import "./remote-workspace.css";

const RemoteTerminal = lazy(() => import("./TerminalPanel").then((m) => ({ default: m.TerminalTab })));
const PortForwardPanel = lazy(() => import("./PortForwardPanel").then((m) => ({ default: m.PortForwardPanel })));
const RemoteMonitorPanel = lazy(() => import("./RemoteMonitorPanel").then((m) => ({ default: m.RemoteMonitorPanel })));
const RemoteFiles = lazy(() => import("../panels/ServerFiles").then((m) => ({ default: m.ServerFiles })));
const NAV: { id: RemoteSection; icon: IconName; label: string }[] = [
	{ id: "hosts", icon: "server", label: "全部主机" },
	{ id: "recent", icon: "refresh", label: "最近连接" },
	{ id: "terminal", icon: "square-terminal", label: "远程终端" },
	{ id: "files", icon: "folder-open", label: "服务器文件" },
	{ id: "forwards", icon: "arrow-right", label: "端口转发" },
	{ id: "monitor", icon: "server", label: "主机监控" },
];

function address(host: SshHost): string {
	const endpoint = host.port && host.host.includes(":") && !host.host.startsWith("[") ? `[${host.host}]` : host.host;
	return `${host.user ? `${host.user}@` : ""}${endpoint}${host.port ? `:${host.port}` : ""}`;
}

function HostCard({ host, time, busy, connecting, expanded, onConnect, onMenu }: {
	host: SshHost;
	time?: number;
	busy: boolean;
	connecting: boolean;
	expanded: boolean;
	onConnect: () => void;
	onMenu: (button: HTMLButtonElement) => void;
}) {
	const label = host.name || address(host);
	return (
		<article className="fw-remote-card">
			<button type="button" className="fw-remote-card-main" aria-label={`连接终端：${label}`} title={`连接终端 · ${address(host)}`}
				disabled={busy} onClick={onConnect}>
				<span className="fw-remote-host-icon"><Icon name={connecting ? "loader-circle" : "server"} className={`size-5 ${connecting ? "animate-spin" : ""}`} /></span>
				<strong className="fw-remote-host-name truncate">{label}</strong>
				<span className="fw-remote-address truncate" title={address(host)}>{address(host)}</span>
				{time !== undefined && <time className="fw-remote-meta truncate" dateTime={new Date(time).toISOString()}>{relativeTime(time)}</time>}
				<span className="fw-remote-row-action"><Icon name="square-terminal" className="size-3.5" />{connecting ? "连接中" : "连接"}</span>
			</button>
			<button type="button" className="fw-remote-icon-button fw-remote-card-menu" title="主机操作" aria-label={`主机操作：${label}`}
				aria-expanded={expanded} onClick={(event) => onMenu(event.currentTarget)}>
				<Icon name="ellipsis" className="size-4" />
			</button>
		</article>
	);
}

export function RemoteWorkspace() {
	const hosts = useApp((s) => s.hosts);
	const { projects, groups } = useApp((s) => s.projects);
	const history = useApp((s) => s.recentRemoteHosts);
	const sshAvailable = useApp((s) => s.info?.ssh);
	const section = useApp((s) => s.remoteSection);
	const { setRemoteSection, addRemoteProject, setHostKeyPrompt, pushNotice } = useApp.getState();
	const [query, setQuery] = useState("");
	const [groupId, setGroupId] = useState<string | null>(null);
	const [request, setRequest] = useState<RemoteTerminalRequest | null>(null);
	const [fileHostId, setFileHostId] = useState("");
	const fileHost = hosts.find((host) => host.id === fileHostId);
	const [pendingHost, setPendingHost] = useState<string | null>(null);
	const [dialog, setDialog] = useState<{ type: "edit"; host: SshHost | null } | { type: "directory"; host: SshHost } | null>(null);
	const [menu, setMenu] = useState<{ id: string; area: string; x: number; y: number } | null>(null);
	const mounted = useRef(false);
	const connectionIntent = useRef(0);
	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; connectionIntent.current += 1; };
	}, []);

	const hostIds = new Set(hosts.map((host) => host.id));
	const groupedHosts = new Map<string, Set<string>>();
	for (const project of projects) {
		if (!project.groupId || !project.hostId || !hostIds.has(project.hostId)) continue;
		const groupHosts = groupedHosts.get(project.groupId) ?? new Set<string>();
		groupHosts.add(project.hostId);
		groupedHosts.set(project.groupId, groupHosts);
	}
	const remoteGroups = groups.filter((group) => groupedHosts.has(group.id));
	const activeGroup = section === "hosts" ? remoteGroups.find((group) => group.id === groupId) : undefined;
	const queryTerms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const matches = hosts.filter((host) => {
		const haystack = `${host.name ?? ""} ${address(host)}`.toLowerCase();
		return (!activeGroup || groupedHosts.get(activeGroup.id)?.has(host.id)) && queryTerms.every((word) => haystack.includes(word));
	});
	const recentTimes = new Map(Object.entries(history));
	for (const project of projects) {
		if (project.hostId && project.lastOpenedAt) {
			recentTimes.set(project.hostId, Math.max(project.lastOpenedAt, recentTimes.get(project.hostId) ?? 0));
		}
	}
	const recent = matches.filter((host) => recentTimes.has(host.id)).sort((a, b) => recentTimes.get(b.id)! - recentTimes.get(a.id)!);
	const shown = section === "recent" ? recent : matches;
	const quickHost = shown.length === 1 ? shown[0] : null;
	const menuHost = menu && hosts.find((host) => host.id === menu.id);
	const changeSection = useCallback((next: RemoteSection) => {
		connectionIntent.current += 1;
		setPendingHost(null);
		setMenu(null);
		setGroupId(null);
		setRemoteSection(next);
	}, [setRemoteSection]);
	const browseHosts = useCallback(() => changeSection("hosts"), [changeSection]);
	const clearRequest = useCallback(() => setRequest(null), []);

	const connect = async (host: SshHost, mode: "terminal" | "session") => {
		if (!mounted.current || useApp.getState().view !== "remote") return;
		const intent = ++connectionIntent.current;
		const sectionAtStart = useApp.getState().remoteSection;
		const isCurrent = () => {
			const state = useApp.getState();
			return mounted.current && connectionIntent.current === intent && state.view === "remote" && state.remoteSection === sectionAtStart;
		};
		setPendingHost(host.id);
		try {
			const cwd = host.defaultPath || (await api.hosts.listDirs(host.id)).home;
			if (!isCurrent() || !useApp.getState().hosts.some((item) => item.id === host.id && item.host === host.host && item.port === host.port && item.user === host.user && item.auth === host.auth && item.keyPath === host.keyPath && item.defaultPath === host.defaultPath)) return;
			if (mode === "session") await addRemoteProject(host.id, cwd, host.name || address(host));
			else {
				setRequest({ hostId: host.id, cwd });
				changeSection("terminal");
			}
		} catch (e) {
			if (!isCurrent()) return;
			const changedHost = hostKeyErrorHost(e);
			if (changedHost) setHostKeyPrompt(changedHost, () => { if (isCurrent()) void connect(host, mode); });
			else pushNotice("error", `连接「${host.name || address(host)}」失败：${errorText(e)}`);
		} finally {
			if (connectionIntent.current === intent && mounted.current) setPendingHost(null);
		}
	};

	const remove = async (host: SshHost) => {
		if (!(await askConfirm({ title: "删除主机", message: `从 FloWork 移除「${host.name || address(host)}」的连接配置？不会删除服务器上的文件。`, confirmLabel: "删除主机", danger: true }))) return;
		try {
			await api.hosts.remove(host.id);
		} catch (e) {
			pushNotice("error", `删除主机失败：${errorText(e)}`);
		}
	};

	const cards = (list: SshHost[], area: "all" | "recent") => (
		<div className="fw-remote-grid">
			<div className="fw-remote-ledger-header" aria-hidden="true"><span /><span>主机</span><span>SSH 地址</span><span>{area === "recent" ? "上次打开" : ""}</span><span>操作</span></div>
			{list.map((host) => <HostCard key={host.id} host={host} time={area === "recent" ? recentTimes.get(host.id) : undefined}
				busy={!!pendingHost || sshAvailable === null} connecting={pendingHost === host.id}
				expanded={menu?.id === host.id && menu.area === area}
				onConnect={() => void connect(host, "terminal")}
				onMenu={(button) => {
					const rect = button.getBoundingClientRect();
					setMenu({ id: host.id, area, x: rect.left, y: rect.bottom + 4 });
				}} />)}
		</div>
	);

	return (
		<div className="fw-remote-workspace">
			<div className="fw-remote-main">
				<PageHeading icon="server" title="远程主机" detail="管理 SSH 连接与远程终端。连接配置保存在本机。"
					actions={hosts.length > 0 ? <Button variant="primary" onClick={() => setDialog({ type: "edit", host: null })}><Icon name="plus" className="size-4" />新建主机</Button> : undefined} />
				<nav aria-label="远程工作台导航" className="fw-remote-nav">
					{NAV.map((item) => <button key={item.id} type="button" aria-current={section === item.id ? "page" : undefined} onClick={() => changeSection(item.id)}>
						<Icon name={item.icon} className="size-4" />{item.label}
						{item.id === "hosts" && <span className="fw-remote-count">{hosts.length}</span>}
					</button>)}
				</nav>
				{section === "files" ? (
					<div className="fw-remote-console flex-col">
						<label className="flex shrink-0 items-center gap-3 border-b border-border px-3 py-2 text-[12.5px]">
							<span>服务器</span>
							<Select value={fileHost?.id ?? ""} onChange={(event) => setFileHostId(event.target.value)} className="max-w-sm">
								<option value="">选择一台远程主机</option>
								{hosts.map((host) => <option key={host.id} value={host.id}>{host.name ? `${host.name} · ${address(host)}` : address(host)}</option>)}
							</Select>
						</label>
						{fileHost ? <Suspense fallback={<p className="p-4 text-muted" role="status">正在加载服务器文件…</p>}><RemoteFiles hostId={fileHost.id} dedicated /></Suspense> : (
							<div className="fw-remote-empty flex-1">{hosts.length ? "选择服务器后即可打开目录及传输队列。" : "先添加一台 SSH 主机，即可浏览文件。"}</div>
						)}
					</div>
				) : section === "monitor" || section === "forwards" ? (
					<div className="fw-remote-content">
						<Suspense fallback={<p className="p-4 text-muted" role="status">正在加载…</p>}>
							{section === "monitor" ? <RemoteMonitorPanel /> : <PortForwardPanel />}
						</Suspense>
					</div>
				) : section !== "terminal" ? (
					<>
						{hosts.length > 0 && <div className="fw-remote-toolbar">
							<form className="fw-remote-searchbar" onSubmit={(event) => {
								event.preventDefault();
								if (quickHost && !pendingHost && sshAvailable !== null) void connect(quickHost, "terminal");
							}}>
								<div className="fw-remote-search">
									<Icon name="search" className="size-4" />
									<input type="text" aria-label="查找主机" placeholder="查找主机名称、地址或用户名" value={query}
										onChange={(event) => { setMenu(null); setQuery(event.target.value); }} />
									{query && <button type="button" className="fw-remote-icon-button" aria-label="清空搜索" title="清空搜索" onClick={() => setQuery("")}><Icon name="x" className="size-3.5" /></button>}
								</div>
								<button type="submit" className="fw-remote-button" disabled={!quickHost || !!pendingHost || sshAvailable === null}
									title={quickHost ? `连接 ${quickHost.name || address(quickHost)}` : "搜索到唯一主机后，可在这里直接连接"}>连接</button>
							</form>
						</div>}
						<div className="fw-remote-content" onScroll={() => menu && setMenu(null)}>
							{sshAvailable === null && <p role="status" className="fw-remote-warning"><Icon name="shield-alert" className="size-4" />未找到 OpenSSH 客户端。安装后重启 FloWork，即可连接远程主机。</p>}
							<div className="fw-remote-directory" data-groups={section === "hosts" && remoteGroups.length > 0}>
								<div className="fw-remote-list">
									<section className="fw-remote-group" aria-label={activeGroup ? `分组：${activeGroup.name}` : queryTerms.length ? "搜索结果" : section === "recent" ? "连接记录" : "全部主机"}>
										<div className="fw-remote-group-title">
											<h2>{activeGroup?.name ?? (queryTerms.length ? "搜索结果" : section === "recent" ? "连接记录" : "全部主机")}</h2>
											{activeGroup ? <button type="button" className="fw-remote-link" onClick={() => setGroupId(null)}>返回全部主机 <Icon name="x" className="size-3.5" /></button> : <span>{shown.length} 台主机</span>}
										</div>
										{shown.length ? cards(shown, section === "recent" ? "recent" : "all") : !hosts.length && section === "hosts" ? (
											<WorkbenchEmpty icon="server" title="还没有远程主机" detail="保存第一台服务器的 SSH 配置，就能在这里打开终端。"
												actions={<Button variant="primary" onClick={() => setDialog({ type: "edit", host: null })}><Icon name="plus" className="size-4" />添加第一台主机</Button>} />
										) : (
											<div className="fw-remote-empty">
												<Icon name={queryTerms.length ? "search" : "refresh"} className="size-6" />
												<h3>{queryTerms.length ? "没有找到匹配的主机" : "暂无连接记录"}</h3>
												<p>{queryTerms.length ? "试试其他名称、地址或用户名。" : "打开远程终端或远程项目后，主机会显示在这里。"}</p>
											</div>
										)}
									</section>
									{section === "hosts" && !activeGroup && !queryTerms.length && recent.length > 0 && (
										<section className="fw-remote-group" aria-label="最近连接">
											<div className="fw-remote-group-title"><h2><Icon name="refresh" className="size-3.5" />最近连接</h2><button type="button" className="fw-remote-link" onClick={() => changeSection("recent")}>查看记录 <Icon name="chevron-right" className="size-3.5" /></button></div>
											{cards(recent.slice(0, 3), "recent")}
										</section>
									)}
								</div>
								{section === "hosts" && remoteGroups.length > 0 && (
									<section className="fw-remote-groups-pane" aria-label="项目分组">
										<div className="fw-remote-group-title"><h2>项目分组</h2><span>{remoteGroups.length} 个分组</span></div>
										<div className="fw-remote-groups">
											{remoteGroups.map((group) => <button key={group.id} type="button" className="fw-remote-card fw-side-row" aria-pressed={group.id === activeGroup?.id} onClick={() => { setMenu(null); setGroupId((selected) => selected === group.id ? null : group.id); }}>
												<Icon name="folder-open" className="size-4" />
												<span className="min-w-0 flex-1"><strong className="block truncate">{group.name}</strong><span className="fw-remote-meta">{groupedHosts.get(group.id)?.size} 台主机</span></span>
												<Icon name="chevron-right" className="size-3.5" />
											</button>)}
										</div>
									</section>
								)}
							</div>
						</div>
					</>
				) : (
					<div id="fw-remote-terminal" className="fw-remote-console">
						<Suspense fallback={<div className="fw-remote-empty flex-1" role="status">正在加载终端…</div>}>
							<RemoteTerminal remote={{ request, onRequestHandled: clearRequest, onBrowseHosts: browseHosts }} />
						</Suspense>
					</div>
				)}
			</div>

			{(section === "hosts" || section === "recent") && menu && menuHost && <Menu position={menu} onClose={() => setMenu(null)} items={[
				{ label: "打开运维会话", disabled: !!pendingHost || sshAvailable === null, onClick: () => void connect(menuHost, "session") },
				{ label: "浏览服务器文件", disabled: sshAvailable === null, onClick: () => { setFileHostId(menuHost.id); changeSection("files"); } },
				{ label: "添加远程目录为项目…", disabled: sshAvailable === null, onClick: () => setDialog({ type: "directory", host: menuHost }) },
				{ label: "编辑 / 测试连接…", onClick: () => setDialog({ type: "edit", host: menuHost }) },
				{ label: "", separator: true },
				{ label: "删除主机…", danger: true, onClick: () => void remove(menuHost) },
			]} />}
			{dialog?.type === "edit" && <RemoteHostDialog host={dialog.host} onClose={() => setDialog(null)} />}
			{dialog?.type === "directory" && <RemoteProjectDialog host={dialog.host} onClose={() => setDialog(null)} />}
		</div>
	);
}
