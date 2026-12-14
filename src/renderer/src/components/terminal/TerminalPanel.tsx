/** Tabs and split panes describe a workspace; PTYs only exist after a connection is initiated. */
import { isTerminalShell, TERMINAL_SHELL_LABELS, type TerminalShell } from "@shared/terminal-shell";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api } from "../../api/client";
import { isMac } from "../../lib/desktop";
import { normalizedPath, useApp } from "../../store";
import { Icon } from "../Icon";
import { Button, Field, Input, Modal, Select } from "../ui";
import { TerminalExtras } from "./TerminalExtras";
import { setTerminalDisposer } from "./terminal-disposer";
import {
	emptyTerminalLayout, MAX_TERMINAL_PANES, MAX_TERMINAL_TABS, readTerminalLayout, removeTerminalPane,
	serializeTerminalLayout, setTerminalPaneShell, splitTerminalPane, TERMINAL_LAYOUT_KEY, terminalPaneIds, terminalPaneShell,
	terminalSelectionQuote, validTerminalLocation, type SplitDirection, type TerminalLayout, type TerminalLayoutTab, type TerminalPaneNode, type TerminalSurface,
} from "./terminal-layout";
import {
	disposeTerminalEntry, mountTerminalEntry, startTerminalEntry, subscribeTerminalRuntime, terminalEntry,
	terminalRuntimeSnapshot, updateTerminalTheme, type TerminalEntry, type TerminalStatus,
} from "./terminal-runtime";

let layout: TerminalLayout | undefined;
const layoutListeners = new Set<() => void>();

function layoutSnapshot(): TerminalLayout {
	if (!layout) {
		try {
			layout = readTerminalLayout(localStorage.getItem(TERMINAL_LAYOUT_KEY));
		} catch {
			layout = emptyTerminalLayout();
		}
	}
	return layout;
}

function subscribeLayout(listener: () => void): () => void {
	layoutListeners.add(listener);
	return () => layoutListeners.delete(listener);
}

function commitLayout(next: TerminalLayout): void {
	layout = next;
	try {
		localStorage.setItem(TERMINAL_LAYOUT_KEY, serializeTerminalLayout(next));
	} catch {
		// 存储不可用时仍可使用内存中的布局。
	}
	for (const listener of layoutListeners) listener();
}

function sameLocation(tab: TerminalLayoutTab, cwd: string, hostId?: string): boolean {
	return tab.hostId === hostId && (hostId ? tab.cwd === cwd : normalizedPath(tab.cwd) === normalizedPath(cwd));
}

function matchingTab(cwd: string, hostId: string | undefined, surface: TerminalSurface): TerminalLayoutTab | undefined {
	const state = layoutSnapshot();
	const matches = state.tabs.filter((tab) => sameLocation(tab, cwd, hostId));
	return matches.find((tab) => tab.id === state.active[surface]) ?? matches[0];
}

function activateTab(surface: TerminalSurface, tabId: string, paneId?: string): void {
	const state = layoutSnapshot();
	const tab = state.tabs.find((item) => item.id === tabId);
	if (!tab) return;
	const selectedPaneId = paneId && tab.activePaneId !== paneId && terminalPaneIds(tab.root).includes(paneId) ? paneId : undefined;
	if (!selectedPaneId && state.active[surface] === tabId) return;
	commitLayout({
		...state,
		active: { ...state.active, [surface]: tabId },
		tabs: selectedPaneId ? state.tabs.map((item) => item === tab ? { ...tab, activePaneId: selectedPaneId } : item) : state.tabs,
	});
}

function createTab(surface: TerminalSurface, cwd: string, hostId?: string, projectDefault = false, shell?: TerminalShell): TerminalLayoutTab | undefined {
	const state = layoutSnapshot();
	if (!validTerminalLocation(cwd, hostId)) {
		useApp.getState().pushNotice("warning", "终端需要有效的绝对工作目录。");
		return undefined;
	}
	if (state.tabs.length >= MAX_TERMINAL_TABS) {
		useApp.getState().pushNotice("warning", `最多保留 ${MAX_TERMINAL_TABS} 个终端标签页，请先关闭不使用的标签页。`);
		return undefined;
	}
	const paneId = crypto.randomUUID();
	const root = { paneId, ...(!hostId && shell && shell !== "default" ? { shell } : {}) };
	const tab: TerminalLayoutTab = { id: crypto.randomUUID(), cwd, hostId, root, activePaneId: paneId, ...(projectDefault ? { defaultPaneId: paneId } : {}) };
	commitLayout({ ...state, tabs: [...state.tabs, tab], active: { ...state.active, [surface]: tab.id } });
	return tab;
}

function connectPane(tab: TerminalLayoutTab, paneId = tab.activePaneId): void {
	startTerminalEntry(paneId, tab.cwd, tab.hostId, paneId !== tab.defaultPaneId, terminalPaneShell(tab, paneId));
}

function updatePaneShell(tabId: string, paneId: string, shell: TerminalShell): void {
	const state = layoutSnapshot();
	const tab = state.tabs.find((item) => item.id === tabId);
	const entry = terminalEntry(paneId);
	if (!tab || (entry && entry.status !== "error" && entry.status !== "exited")) return;
	const next = setTerminalPaneShell(tab, paneId, shell);
	if (next !== tab) commitLayout({ ...state, tabs: state.tabs.map((item) => item === tab ? next : item) });
}

function dropTabs(predicate: (tab: TerminalLayoutTab) => boolean): void {
	const state = layoutSnapshot();
	const removed = state.tabs.filter(predicate);
	if (!removed.length) return;
	const tabs = state.tabs.filter((tab) => !removed.includes(tab));
	const active = {
		panel: tabs.find((tab) => tab.id === state.active.panel)?.id ?? null,
		remote: tabs.find((tab) => tab.id === state.active.remote)?.id ?? null,
	};
	commitLayout({ ...state, tabs, active });
	for (const tab of removed) for (const paneId of terminalPaneIds(tab.root)) disposeTerminalEntry(paneId);
}

function closePane(tabId: string, paneId: string): void {
	const state = layoutSnapshot();
	const tab = state.tabs.find((item) => item.id === tabId);
	if (!tab) return;
	const next = removeTerminalPane(tab, paneId);
	if (next === tab) return;
	if (!next) {
		dropTabs((item) => item === tab);
		return;
	}
	commitLayout({ ...state, tabs: state.tabs.map((item) => item === tab ? next : item) });
	disposeTerminalEntry(paneId);
}

function splitPane(surface: TerminalSurface, tabId: string, direction: SplitDirection): void {
	const state = layoutSnapshot();
	const tab = state.tabs.find((item) => item.id === tabId);
	if (!tab) return;
	const newPaneId = crypto.randomUUID();
	const next = splitTerminalPane(tab, tab.activePaneId, newPaneId, direction);
	if (tab === next) return;
	commitLayout({ ...state, active: { ...state.active, [surface]: tabId }, tabs: state.tabs.map((item) => item === tab ? next : item) });
	// 离线窗格也能调整布局；只有从已连接的终端分屏才启动另一个独立连接。
	if (terminalEntry(tab.activePaneId)?.status === "running") connectPane(next, newPaneId);
}

export function disposeTerminal(cwd: string, hostId?: string): void {
	dropTabs((tab) => sameLocation(tab, cwd, hostId));
}

setTerminalDisposer(disposeTerminal);
api.onPush((push) => {
	if (push.type === "terminal_host_reset") {
		for (const tab of layoutSnapshot().tabs) if (tab.hostId === push.hostId) {
			for (const paneId of terminalPaneIds(tab.root)) disposeTerminalEntry(paneId);
		}
		return;
	}
	if (push.type !== "hosts_changed") return;
	const ids = new Set(push.hosts.map((host) => host.id));
	dropTabs((tab) => !!tab.hostId && !ids.has(tab.hostId));
});

function statusText(entry?: TerminalEntry): string {
	switch (entry?.status) {
		case "running": return "运行中";
		case "exited": return `已退出（退出码 ${entry.exitCode ?? "?"}）`;
		case "error": return "启动失败";
		case "idle":
		case "opening": return "连接中…";
		default: return "未连接";
	}
}

function statusDot(status?: TerminalStatus): string {
	if (status === "running") return "bg-ok";
	if (status === "error") return "bg-err";
	if (status === "opening" || status === "idle") return "bg-warn";
	return "bg-faint";
}

const CONTROL = "shrink-0 rounded px-1.5 py-0.5 text-muted hover:bg-panel-2 hover:text-fg disabled:pointer-events-none disabled:opacity-45";

function ShellOptions({ available, selected }: { available: TerminalShell[]; selected: TerminalShell }) {
	return <>
		<option value="default">默认</option>
		{available.filter((shell) => shell !== "default").map((shell) => <option key={shell} value={shell}>{TERMINAL_SHELL_LABELS[shell]}</option>)}
		{selected !== "default" && !available.includes(selected) && <option value={selected} disabled>{TERMINAL_SHELL_LABELS[selected]}（不可用）</option>}
	</>;
}

function TerminalPane({ tab, paneId, index, surface, shells }: { tab: TerminalLayoutTab; paneId: string; index: number; surface: TerminalSurface; shells: TerminalShell[] }) {
	const entry = terminalEntry(paneId);
	const selected = tab.activePaneId === paneId;
	const shell = terminalPaneShell(tab, paneId) ?? "default";
	const canReconnect = entry?.status === "error" || entry?.status === "exited";
	const hostRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (entry && hostRef.current) return mountTerminalEntry(entry, hostRef.current);
	}, [entry]);

	const select = () => activateTab(surface, tab.id, paneId);
	const connect = () => {
		select();
		connectPane(tab, paneId);
	};
	const shellPicker = !tab.hostId && (!entry || canReconnect) && (shells.length > 1 || shell !== "default") && (
		<select aria-label={`窗格 ${index} 的 Shell`} title="选择连接时使用的 Shell" value={shell}
			className={`${CONTROL} max-w-36 cursor-pointer bg-panel-2`} onChange={(event) => {
				if (isTerminalShell(event.target.value)) updatePaneShell(tab.id, paneId, event.target.value);
			}}>
			<ShellOptions available={shells} selected={shell} />
		</select>
	);
	return (
		<section aria-label={`终端窗格 ${index}`} className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-term ${selected ? "ring-1 ring-inset ring-primary/50" : ""}`}>
			<div className={`flex h-6 shrink-0 items-center gap-1 border-b border-border px-1.5 text-[11px] ${selected ? "bg-panel-2" : "bg-term-bar"}`}>
				<button type="button" onClick={select} aria-pressed={selected} className={CONTROL} title={`选中窗格 ${index}`}>
					窗格 {index}
				</button>
				<span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${statusDot(entry?.status)}`} />
				<span role="status" className={`min-w-0 truncate ${entry?.error ? "text-err" : "text-faint"}`} title={entry?.error ?? entry?.shell ?? undefined}>
					{entry?.error ?? statusText(entry)}{!entry?.error && entry?.shell ? ` · ${entry.shell}` : ""}
				</span>
				<div className="flex-1" />
				{canReconnect && <>{shellPicker}<button type="button" onClick={connect} className={CONTROL}>重新连接</button></>}
				<button type="button" aria-label={`关闭窗格 ${index}`} title={`关闭窗格 ${index}`} onClick={() => closePane(tab.id, paneId)} className={`${CONTROL} hover:text-err`}>✕</button>
			</div>
			{entry ? (
				<div ref={hostRef} onPointerDown={select} onFocus={select} className="min-h-0 flex-1 overflow-hidden px-2 py-1" />
			) : (
				<div className="grid min-h-0 flex-1 content-center justify-items-center gap-1 overflow-auto px-2 text-[12px] text-muted">
					<span>此窗格尚未连接</span>
					{shellPicker}
					<Button size="sm" onClick={connect}>连接</Button>
				</div>
			)}
		</section>
	);
}

function PaneTree({ tab, node, paneIds, surface, shells }: { tab: TerminalLayoutTab; node: TerminalPaneNode; paneIds: string[]; surface: TerminalSurface; shells: TerminalShell[] }) {
	if ("paneId" in node) return <TerminalPane tab={tab} paneId={node.paneId} index={paneIds.indexOf(node.paneId) + 1} surface={surface} shells={shells} />;
	return (
		<div className={`grid min-h-0 min-w-0 flex-1 gap-px overflow-hidden bg-border ${node.direction === "columns" ? "grid-cols-2 grid-rows-1" : "grid-cols-1 grid-rows-2"}`}>
			<PaneTree tab={tab} node={node.first} paneIds={paneIds} surface={surface} shells={shells} />
			<PaneTree tab={tab} node={node.second} paneIds={paneIds} surface={surface} shells={shells} />
		</div>
	);
}

function ConnectDialog({ onClose, onOpen, shells }: { onClose: () => void; onOpen: (cwd: string, hostId?: string, shell?: TerminalShell) => void; shells: TerminalShell[] }) {
	const hosts = useApp((s) => s.hosts);
	const projectCwd = useApp((s) => s.cwd);
	const projectHostId = useApp((s) => s.projects.projects.find((p) => p.id === s.activeProjectId)?.hostId);
	const localCwd = projectHostId ? "" : projectCwd ?? "";
	const [hostId, setHostId] = useState("");
	const [dir, setDir] = useState(localCwd);
	const [shell, setShell] = useState<TerminalShell>("default");
	return (
		<Modal title="新建终端连接" width="w-[460px]" onClose={onClose} footer={<>
			<Button onClick={onClose}>取消</Button>
			<Button variant="primary" disabled={!validTerminalLocation(dir.trim(), hostId || undefined)} onClick={() => onOpen(dir.trim(), hostId || undefined, hostId ? undefined : shell)}>打开终端</Button>
		</>}>
			<div className="space-y-3">
				<Field label="主机">
					<Select value={hostId} onChange={(event) => {
						const id = event.target.value;
						setHostId(id);
						// 选择主机只预填配置中的目录，提交前不发起 SSH。
						setDir(id ? hosts.find((host) => host.id === id)?.defaultPath ?? "" : localCwd);
					}}>
						<option value="">本地终端</option>
						{hosts.map((host) => <option key={host.id} value={host.id}>{host.name || `${host.user ? `${host.user}@` : ""}${host.host}`}</option>)}
					</Select>
				</Field>
				<Field label="起始目录" hint={hostId ? "服务器上的绝对路径" : "本机上的绝对路径"}>
					<Input value={dir} onChange={(event) => setDir(event.target.value)} placeholder={hostId ? "/root" : localCwd} />
				</Field>
				{!hostId && shells.length > 1 && <Field label="Shell" hint="仅用于此窗格，不影响 Agent 的 Shell 设置。">
					<Select value={shell} onChange={(event) => { if (isTerminalShell(event.target.value)) setShell(event.target.value); }}>
						<ShellOptions available={shells} selected={shell} />
					</Select>
				</Field>}
				{!hosts.length && <div className="text-[12px] text-muted">还没有远程主机。请先在「远程」工作台中新建主机。</div>}
			</div>
		</Modal>
	);
}

function quoteSelection(entry?: TerminalEntry): void {
	if (!entry) return;
	const app = useApp.getState();
	const host = app.hosts.find((item) => item.id === entry.hostId);
	const source = host ? `${host.user ? `${host.user}@` : ""}${host.host}${host.port ? `:${host.port}` : ""}` : entry.hostId ? "远程终端" : "本地终端";
	const quote = terminalSelectionQuote(entry.term.getSelection(), `${source} · 起始目录 ${entry.cwd}`);
	if (!quote) return;
	if (!app.handleId || !app.activeProjectId) {
		app.pushNotice("warning", "请先打开一个 Agent 会话，再引用终端选区。");
		return;
	}
	if (app.view !== "chat") app.setView("chat");
	app.insertIntoPrompt(quote);
	app.pushNotice("info", "已引用到 Agent 草稿，未发送。发送前请检查有无敏感内容。");
}

function fillCommand(command: string): void {
	void copyCommand(command);
}

async function copyCommand(command: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(command);
		useApp.getState().pushNotice("info", "已复制片段。请检查终端是否在提示符，再手动粘贴。");
	} catch {
		useApp.getState().pushNotice("error", "无法复制到剪贴板，请手动复制片段。");
	}
}

export type RemoteTerminalRequest = { cwd: string; hostId: string };

export function TerminalTab({ remote }: { remote?: {
	request: RemoteTerminalRequest | null;
	onRequestHandled: () => void;
	onBrowseHosts: () => void;
} } = {}) {
	const cwd = useApp((s) => s.cwd);
	const hostId = useApp((s) => s.projects.projects.find((p) => p.id === s.activeProjectId)?.hostId);
	const hosts = useApp((s) => s.hosts);
	const resolvedTheme = useApp((s) => s.resolvedTheme);
	const surface: TerminalSurface = remote ? "remote" : "panel";
	const { request, onRequestHandled } = remote ?? {};
	const handledRequest = useRef<RemoteTerminalRequest | null>(null);
	const [connecting, setConnecting] = useState(false);
	const [shells, setShells] = useState<TerminalShell[]>([]);
	const state = useSyncExternalStore(subscribeLayout, layoutSnapshot);
	useSyncExternalStore(subscribeTerminalRuntime, terminalRuntimeSnapshot);

	useEffect(() => {
		if (surface !== "panel") return;
		let mounted = true;
		void api.terminal.shells().then((available) => { if (mounted) setShells(available); }).catch(() => undefined);
		return () => { mounted = false; };
	}, [surface]);

	useEffect(() => {
		if (surface !== "panel" || !cwd) return;
		const existing = matchingTab(cwd, hostId, surface);
		if (existing) {
			activateTab(surface, existing.id);
			return;
		}
		const tab = createTab(surface, cwd, hostId, true);
		// 仅首次打开的本地项目保留懒启动；恢复布局与进入远程项目面板都不连接。
		if (tab && !hostId) connectPane(tab);
	}, [cwd, hostId, surface]);

	useEffect(() => {
		if (!request) {
			handledRequest.current = null;
			return;
		}
		if (handledRequest.current === request) return;
		handledRequest.current = request;
		const tab = matchingTab(request.cwd, request.hostId, "remote") ?? createTab("remote", request.cwd, request.hostId);
		if (tab) {
			activateTab("remote", tab.id);
			connectPane(tab);
			if (terminalEntry(tab.activePaneId)?.status === "running") useApp.getState().rememberRemoteHost(request.hostId);
		}
		onRequestHandled?.();
	}, [request, onRequestHandled]);

	useEffect(() => updateTerminalTheme(resolvedTheme === "dark"), [resolvedTheme]);

	const tabs = state.tabs.filter((tab) => surface !== "remote" || tab.hostId);
	const active = tabs.find((tab) => tab.id === state.active[surface]) ?? tabs[0];
	const paneIds = active ? terminalPaneIds(active.root) : [];
	const activeEntry = active ? terminalEntry(active.activePaneId) : undefined;
	const add = (dir: string, host?: string, shell?: TerminalShell) => {
		const tab = createTab(surface, dir, host, false, shell);
		if (tab) connectPane(tab);
	};

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			<div className={`flex min-w-0 shrink-0 items-center gap-1 border-b border-border px-2 font-mono text-[11px] ${remote ? "h-10 bg-term-bar" : "h-7"}`}>
				<div className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none]" aria-label="终端标签页">
					{tabs.map((tab, index) => {
						const host = hosts.find((item) => item.id === tab.hostId);
						const label = host ? host.name || `${host.user ? `${host.user}@` : ""}${host.host}` : tab.hostId ? "远程主机" : "本地";
						const name = `${index + 1} · ${label} · ${tab.cwd}`;
						return (
							<div key={tab.id} className={`flex max-w-52 shrink-0 items-center gap-1 rounded px-1.5 py-0.5 ${tab === active ? "bg-panel-2 text-fg" : "text-muted hover:bg-panel-2"}`}>
								<button type="button" onClick={() => activateTab(surface, tab.id)} aria-pressed={tab === active} title={name} className="flex min-w-0 items-center gap-1.5">
									<span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${statusDot(terminalEntry(tab.activePaneId)?.status)}`} />
									<span className="text-faint">{index + 1}</span><span className="max-w-[12ch] shrink-0 truncate">{label}</span><span className="truncate text-faint">{tab.cwd}</span>
								</button>
								<button type="button" onClick={() => dropTabs((item) => item.id === tab.id)} title="关闭标签页及其窗格" aria-label={`关闭标签页 ${name}`} className="shrink-0 text-faint hover:text-err">✕</button>
							</div>
						);
					})}
				</div>
				<button type="button" onClick={remote?.onBrowseHosts ?? (() => setConnecting(true))} className={CONTROL}
					title={remote ? "选择主机连接" : "新建终端连接"} aria-label={remote ? "选择主机连接" : "新建终端连接"}>＋</button>
				<div className="flex-1" />
				<TerminalExtras terminalId={activeEntry?.terminalId ?? null} fillCommand={fillCommand} />
			</div>
			{active ? <>
				<div role="group" aria-label="终端布局操作" className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 border-b border-border px-2 py-0.5 text-[11px]">
					<button type="button" className={CONTROL} disabled={state.tabs.length >= MAX_TERMINAL_TABS} onClick={() => add(active.cwd, active.hostId, terminalPaneShell(active, active.activePaneId))} title="在同一主机和目录中打开独立连接">新建同目录终端</button>
					<button type="button" className={CONTROL} disabled={paneIds.length >= MAX_TERMINAL_PANES} onClick={() => splitPane(surface, active.id, "columns")}>向右分屏</button>
					<button type="button" className={CONTROL} disabled={paneIds.length >= MAX_TERMINAL_PANES} onClick={() => splitPane(surface, active.id, "rows")}>向下分屏</button>
					<button type="button" className={CONTROL} disabled={!activeEntry?.hasSelection} onMouseDown={(event) => event.preventDefault()} onClick={() => quoteSelection(activeEntry)} title="仅把当前窗格的选区追加到 Agent 草稿，不发送">引用到 Agent 草稿</button>
				</div>
				<div className="flex min-h-0 min-w-0 flex-1 overflow-hidden p-px" key={active.id}>
					<PaneTree tab={active} node={active.root} paneIds={paneIds} surface={surface} shells={shells} />
				</div>
			</> : remote ? (
				<div className="fw-remote-empty flex-1">
					<Icon name="square-terminal" className="size-6" />
					<h2>{request ? "正在准备终端…" : "没有打开的远程终端"}</h2>
					{!request && <Button onClick={remote.onBrowseHosts}>选择主机</Button>}
				</div>
			) : (
				<div className="term min-h-0 flex-1 overflow-y-auto px-4 pb-3 text-[12.5px] leading-[1.8]">
					<div className="text-muted">还没有终端连接：点上方「＋」新建一个（本地或远程主机）。</div>
					<div className="text-faint">按 {isMac ? "⌘`" : "Ctrl+`"} 收起本面板。</div>
				</div>
			)}
			{connecting && <ConnectDialog shells={shells} onClose={() => setConnecting(false)} onOpen={(dir, host, shell) => { setConnecting(false); add(dir, host, shell); }} />}
		</div>
	);
}
