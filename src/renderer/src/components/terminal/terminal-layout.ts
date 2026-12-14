/** 终端布局只保存位置、界面标识和 Shell 选项。PTY id、连接状态、输入与输出均不进入此模块。 */
import { isTerminalShell, type TerminalShell } from "@shared/terminal-shell";

export const TERMINAL_LAYOUT_KEY = "fw-terminal-layout";
export const MAX_TERMINAL_TABS = 24;
export const MAX_TERMINAL_PANES = 8;

export type SplitDirection = "columns" | "rows";
export type TerminalSurface = "panel" | "remote";
export type TerminalPaneLeaf = { paneId: string; shell?: TerminalShell };
export type TerminalPaneNode = TerminalPaneLeaf | {
	direction: SplitDirection;
	first: TerminalPaneNode;
	second: TerminalPaneNode;
};

export interface TerminalLayoutTab {
	id: string;
	cwd: string;
	hostId?: string;
	root: TerminalPaneNode;
	activePaneId: string;
	/** Only project-created default panes may reattach to the reusable cwd PTY. */
	defaultPaneId?: string;
}

export interface TerminalLayout {
	version: 1;
	tabs: TerminalLayoutTab[];
	active: Record<TerminalSurface, string | null>;
}

export function emptyTerminalLayout(): TerminalLayout {
	return { version: 1, tabs: [], active: { panel: null, remote: null } };
}

export function terminalPaneIds(node: TerminalPaneNode): string[] {
	return "paneId" in node ? [node.paneId] : [...terminalPaneIds(node.first), ...terminalPaneIds(node.second)];
}

export function terminalPaneShell(tab: TerminalLayoutTab, paneId: string): TerminalShell | undefined {
	if (tab.hostId) return undefined;
	const find = (node: TerminalPaneNode): TerminalShell | undefined => "paneId" in node
		? node.paneId === paneId ? node.shell : undefined
		: find(node.first) ?? find(node.second);
	return find(tab.root);
}

function mapTerminalPane(node: TerminalPaneNode, paneId: string, update: (leaf: TerminalPaneLeaf) => TerminalPaneNode): TerminalPaneNode {
	if ("paneId" in node) return node.paneId === paneId ? update(node) : node;
	const first = mapTerminalPane(node.first, paneId, update);
	const second = mapTerminalPane(node.second, paneId, update);
	return first === node.first && second === node.second ? node : { ...node, first, second };
}

export function setTerminalPaneShell(tab: TerminalLayoutTab, paneId: string, choice: TerminalShell): TerminalLayoutTab {
	if (tab.hostId) return tab;
	const shell = choice === "default" ? undefined : choice;
	const root = mapTerminalPane(tab.root, paneId, (leaf) => leaf.shell === shell ? leaf : { paneId, ...(shell ? { shell } : {}) });
	return root === tab.root ? tab : { ...tab, root };
}

export function splitTerminalPane(tab: TerminalLayoutTab, paneId: string, newPaneId: string, direction: SplitDirection): TerminalLayoutTab {
	const ids = terminalPaneIds(tab.root);
	if (ids.length >= MAX_TERMINAL_PANES || !ids.includes(paneId) || ids.includes(newPaneId)) return tab;
	const root = mapTerminalPane(tab.root, paneId, (leaf) => ({ direction, first: leaf,
		second: { paneId: newPaneId, ...(!tab.hostId && leaf.shell ? { shell: leaf.shell } : {}) } }));
	return { ...tab, root, activePaneId: newPaneId };
}

export function removeTerminalPane(tab: TerminalLayoutTab, paneId: string): TerminalLayoutTab | null {
	if (!terminalPaneIds(tab.root).includes(paneId)) return tab;
	const remove = (node: TerminalPaneNode): TerminalPaneNode | null => {
		if ("paneId" in node) return node.paneId === paneId ? null : node;
		const first = remove(node.first);
		const second = remove(node.second);
		return first && second ? { ...node, first, second } : first ?? second;
	};
	const root = remove(tab.root);
	if (!root) return null;
	const { defaultPaneId, ...rest } = tab;
	return { ...rest, root, activePaneId: tab.activePaneId === paneId ? terminalPaneIds(root)[0]! : tab.activePaneId,
		...(defaultPaneId && defaultPaneId !== paneId ? { defaultPaneId } : {}) };
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function layoutString(value: unknown, max: number): value is string {
	return typeof value === "string" && !!value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
}

export function validTerminalLocation(cwd: unknown, hostId: unknown): boolean {
	if (!layoutString(cwd, 4096) || (hostId !== undefined && !layoutString(hostId, 128))) return false;
	return hostId ? cwd.startsWith("/") : /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(cwd);
}

function sanitizeLayout(value: unknown): TerminalLayout {
	const result = emptyTerminalLayout();
	const source = record(value);
	if (source?.version !== 1 || !Array.isArray(source.tabs)) return result;
	const tabIds = new Set<string>();
	const seenPaneIds = new Set<string>();
	for (const item of source.tabs.slice(0, MAX_TERMINAL_TABS)) {
		const tab = record(item);
		if (!tab || !layoutString(tab.id, 128) || tabIds.has(tab.id) || !layoutString(tab.cwd, 4096)) continue;
		const { hostId, cwd } = tab;
		if (hostId !== undefined && !layoutString(hostId, 128)) continue;
		if (!validTerminalLocation(cwd, hostId)) continue;
		const paneIds = new Set<string>();
		const parseNode = (value: unknown, depth = 0): TerminalPaneNode | undefined => {
			const node = record(value);
			if (!node || depth >= MAX_TERMINAL_PANES || paneIds.size >= MAX_TERMINAL_PANES) return undefined;
			if ("paneId" in node) {
				if (!layoutString(node.paneId, 128) || paneIds.has(node.paneId) || seenPaneIds.has(node.paneId)) return undefined;
				paneIds.add(node.paneId);
				const shell = !hostId && isTerminalShell(node.shell) && node.shell !== "default" ? node.shell : undefined;
				return { paneId: node.paneId, ...(shell ? { shell } : {}) };
			}
			if (node.direction !== "columns" && node.direction !== "rows") return undefined;
			const first = parseNode(node.first, depth + 1);
			const second = parseNode(node.second, depth + 1);
			return first && second ? { direction: node.direction, first, second } : undefined;
		};
		const root = parseNode(tab.root);
		if (!root) continue;
		const activePaneId = typeof tab.activePaneId === "string" && paneIds.has(tab.activePaneId) ? tab.activePaneId : terminalPaneIds(root)[0]!;
		const defaultPaneId = typeof tab.defaultPaneId === "string" && paneIds.has(tab.defaultPaneId) ? tab.defaultPaneId : undefined;
		result.tabs.push({ id: tab.id, cwd, ...(hostId ? { hostId } : {}), root, activePaneId, ...(defaultPaneId ? { defaultPaneId } : {}) });
		tabIds.add(tab.id);
		for (const paneId of paneIds) seenPaneIds.add(paneId);
	}
	const active = record(source.active);
	result.active.panel = result.tabs.find((tab) => tab.id === active?.panel)?.id ?? null;
	result.active.remote = result.tabs.find((tab) => tab.hostId && tab.id === active?.remote)?.id ?? null;
	return result;
}

export function readTerminalLayout(raw: string | null): TerminalLayout {
	if (!raw || raw.length > 512 * 1024) return emptyTerminalLayout();
	try {
		return sanitizeLayout(JSON.parse(raw));
	} catch {
		return emptyTerminalLayout();
	}
}

/** 显式字段白名单，避免未来给布局对象加运行态字段后被意外保存。 */
export function serializeTerminalLayout(layout: TerminalLayout): string {
	return JSON.stringify(sanitizeLayout(layout));
}

export function terminalSelectionQuote(text: string, source?: string): string | null {
	const limit = 12_000;
	const plain = text.slice(0, limit).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
	if (!plain.trim()) return null;
	const longestFence = (char: "`" | "~") => Math.max(2, ...(plain.match(char === "`" ? /`+/g : /~+/g) ?? []).map((run) => run.length));
	const backticks = longestFence("`");
	const tildes = longestFence("~");
	const fence = (backticks <= tildes ? "`" : "~").repeat(Math.min(backticks, tildes) + 1);
	const label = source?.slice(0, 512).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ").trim();
	return `\n\n终端选区（仅供参考${label ? `，来源：${label}` : ""}）：\n${fence}text\n${plain}\n${fence}${text.length > limit ? "\n（选区已截断）" : ""}\n`;
}
