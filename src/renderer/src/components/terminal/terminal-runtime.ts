/** Live xterm/PTY state; this module never reads or writes layout storage. */
import type { TerminalShell } from "@shared/terminal-shell";
import { FitAddon } from "@xterm/addon-fit";
import { type ITheme, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { api, errorText, hostKeyErrorHost } from "../../api/client";
import { useApp } from "../../store";

/** xterm 只认具体色值，这里给出深 / 浅两套，与 styles.css 的 token 对应 */
const DARK_THEME: ITheme = {
	background: "#11141a", foreground: "#dfe3ea", cursor: "#f0883e", cursorAccent: "#11141a",
	selectionBackground: "#f0883e55", selectionInactiveBackground: "#f0883e33",
	scrollbarSliderBackground: "#ffffff29", scrollbarSliderHoverBackground: "#ffffff47", scrollbarSliderActiveBackground: "#ffffff59",
	black: "#2f343c", red: "#f85149", green: "#56d364", yellow: "#e3b341", blue: "#6cb6ff", magenta: "#d2a8ff", cyan: "#56d4dd", white: "#c9d1d9",
	brightBlack: "#66707c", brightRed: "#ff7b72", brightGreen: "#7ee787", brightYellow: "#ffd76a", brightBlue: "#a5d6ff", brightMagenta: "#e2c5ff", brightCyan: "#9fe8f0", brightWhite: "#f0f3f6",
};
const LIGHT_THEME: ITheme = {
	background: "#ffffff", foreground: "#1b2027", cursor: "#d9701f", cursorAccent: "#ffffff",
	selectionBackground: "#d9701f40", selectionInactiveBackground: "#d9701f26",
	scrollbarSliderBackground: "#0f172a29", scrollbarSliderHoverBackground: "#0f172a47", scrollbarSliderActiveBackground: "#0f172a59",
	black: "#24292f", red: "#cf222e", green: "#1a7f37", yellow: "#9a6700", blue: "#0969da", magenta: "#8250df", cyan: "#1b7c83", white: "#6e7781",
	brightBlack: "#57606a", brightRed: "#a40e26", brightGreen: "#116329", brightYellow: "#7d4e00", brightBlue: "#0550ae", brightMagenta: "#6639ba", brightCyan: "#3192aa", brightWhite: "#24292f",
};
const FONT_FAMILY = '"Cascadia Mono", "JetBrains Mono", "Sarasa Mono SC", Consolas, "Microsoft YaHei UI", monospace';
const FIT_DEBOUNCE_MS = 150;

export type TerminalStatus = "disconnected" | "idle" | "opening" | "running" | "exited" | "error";
export interface TerminalEntry {
	cwd: string;
	hostId?: string;
	isolated: boolean;
	hostKeyWarned: boolean;
	term: Terminal;
	fit: FitAddon;
	container: HTMLDivElement;
	status: TerminalStatus;
	shellChoice?: TerminalShell;
	shell: string | null;
	exitCode: number | null;
	error: string | null;
	terminalId: string | null;
	hasSelection: boolean;
	opened: boolean;
	disposed: boolean;
	focusOnMount: boolean;
}

// Pane id (stable renderer id) → live entry (PTY id is runtime-only).
const entries = new Map<string, TerminalEntry>();
const listeners = new Set<() => void>();
let version = 0;
let pendingOpens = 0;
const earlyPushes = new Map<string, { chunks: string[]; length: number; exit?: number }>();

function notify(): void {
	version += 1;
	for (const listener of listeners) listener();
}

export function subscribeTerminalRuntime(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function terminalRuntimeSnapshot(): number {
	return version;
}

export function terminalEntry(paneId: string): TerminalEntry | undefined {
	return entries.get(paneId);
}

function byTerminalId(terminalId: string): TerminalEntry | undefined {
	for (const entry of entries.values()) if (entry.terminalId === terminalId) return entry;
	return undefined;
}

export function startTerminalEntry(paneId: string, cwd: string, hostId?: string, isolated = true, shell?: TerminalShell): void {
	const shellChoice = hostId ? undefined : shell;
	const existing = entries.get(paneId);
	if (existing) {
		if (existing.status === "error" || existing.status === "exited") {
			if (existing.shellChoice !== shellChoice) existing.shell = null;
			existing.shellChoice = shellChoice;
			existing.term.reset();
			void openEntry(existing);
		} else if (existing.status === "running" && existing.container.isConnected) existing.term.focus();
		return;
	}
	const container = document.createElement("div");
	container.style.cssText = "width:100%;height:100%;overflow:hidden";
	const term = new Terminal({
		theme: useApp.getState().resolvedTheme === "dark" ? DARK_THEME : LIGHT_THEME,
		fontFamily: FONT_FAMILY, fontSize: 12.5, lineHeight: 1.3, scrollback: 5000,
		cursorBlink: true, macOptionIsMeta: true,
	});
	const fit = new FitAddon();
	term.loadAddon(fit);
	// Ctrl+` 交给应用的全局面板快捷键，其余输入留给终端。
	term.attachCustomKeyEventHandler((event) => !(event.type === "keydown" && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key === "`"));
	const entry: TerminalEntry = {
		cwd, hostId, isolated, shellChoice, term, fit, container, status: "idle", terminalId: null, shell: null,
		exitCode: null, error: null, hostKeyWarned: false, hasSelection: false, opened: false, disposed: false, focusOnMount: true,
	};
	term.onData((data) => {
		if (entry.terminalId) void api.terminal.write(entry.terminalId, data).catch(() => undefined);
	});
	term.onResize(({ cols, rows }) => {
		if (entry.terminalId) void api.terminal.resize(entry.terminalId, cols, rows).catch(() => undefined);
	});
	term.onSelectionChange(() => {
		const hasSelection = term.hasSelection();
		if (entry.hasSelection === hasSelection) return;
		entry.hasSelection = hasSelection;
		notify();
	});
	entries.set(paneId, entry);
	notify();
}

export function disposeTerminalEntry(paneId: string): void {
	const entry = entries.get(paneId);
	if (!entry) return;
	entries.delete(paneId);
	entry.disposed = true;
	const terminalId = entry.terminalId;
	entry.terminalId = null;
	entry.term.dispose();
	entry.container.remove();
	if (terminalId) void api.terminal.close(terminalId).catch(() => undefined);
	notify();
}

export function updateTerminalTheme(dark: boolean): void {
	for (const entry of entries.values()) entry.term.options.theme = dark ? DARK_THEME : LIGHT_THEME;
}

function applyFit(entry: TerminalEntry): void {
	if (entry.disposed || !entry.container.isConnected) return;
	try {
		entry.fit.fit();
	} catch {
		// 容器暂时不可测量时等待下次 ResizeObserver。
	}
}

/** Each visible pane has its own fit observer; switching tabs only detaches the DOM. */
export function mountTerminalEntry(entry: TerminalEntry, host: HTMLDivElement): () => void {
	if (entry.disposed) return () => undefined;
	host.appendChild(entry.container);
	if (!entry.opened) {
		entry.term.open(entry.container);
		entry.opened = true;
	}
	applyFit(entry);
	entry.term.refresh(0, entry.term.rows - 1);
	if (entry.status === "idle") void openEntry(entry);
	if (entry.focusOnMount) {
		entry.focusOnMount = false;
		entry.term.focus();
	}
	let timer: number | undefined;
	const observer = new ResizeObserver(() => {
		clearTimeout(timer);
		timer = window.setTimeout(() => applyFit(entry), FIT_DEBOUNCE_MS);
	});
	observer.observe(host);
	return () => {
		observer.disconnect();
		clearTimeout(timer);
		if (entry.container.parentElement === host) entry.container.remove();
	};
}

function renderData(entry: TerminalEntry, data: string): void {
	entry.term.write(data);
	if (entry.hostId && !entry.hostKeyWarned && /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/.test(data)) {
		entry.hostKeyWarned = true;
		useApp.getState().setHostKeyPrompt(entry.hostId);
	}
}

function markExited(entry: TerminalEntry, code: number): void {
	entry.terminalId = null;
	entry.status = "exited";
	entry.exitCode = code;
	entry.term.write(`\r\n\x1b[2m[终端已退出，退出码 ${code}]\x1b[0m\r\n`);
	notify();
}

async function openEntry(entry: TerminalEntry): Promise<void> {
	if (entry.disposed || entry.terminalId || entry.status === "opening") return;
	Object.assign(entry, { status: "opening", error: null, exitCode: null, hostKeyWarned: false });
	const { cols, rows } = entry.term;
	pendingOpens += 1;
	notify();
	try {
		const result = await api.terminal.open(entry.cwd, cols, rows, entry.hostId, entry.isolated, entry.shellChoice);
		const early = earlyPushes.get(result.terminalId);
		earlyPushes.delete(result.terminalId);
		if (entry.disposed) {
			void api.terminal.close(result.terminalId).catch(() => undefined);
			return;
		}
		entry.terminalId = result.terminalId;
		entry.shell = result.shell;
		for (const chunk of early?.chunks ?? []) renderData(entry, chunk);
		if (early?.exit !== undefined) {
			markExited(entry, early.exit);
			return;
		}
		if (entry.term.cols !== cols || entry.term.rows !== rows) {
			void api.terminal.resize(result.terminalId, entry.term.cols, entry.term.rows).catch(() => undefined);
		}
		entry.status = "running";
		notify();
		if (entry.hostId) useApp.getState().rememberRemoteHost(entry.hostId);
	} catch (error) {
		if (entry.disposed) return;
		const hostId = hostKeyErrorHost(error);
		entry.status = "error";
		entry.error = errorText(error);
		if (hostId) useApp.getState().setHostKeyPrompt(hostId, () => void openEntry(entry));
		notify();
	} finally {
		pendingOpens -= 1;
		if (!pendingOpens) earlyPushes.clear();
	}
}

// Buffer only while open responses are outstanding; a process can emit or exit before its id is known.
api.onPush((push) => {
	if (push.type !== "terminal_data" && push.type !== "terminal_exit") return;
	const entry = byTerminalId(push.terminalId);
	if (entry) {
		if (push.type === "terminal_data") renderData(entry, push.data);
		else markExited(entry, push.code);
		return;
	}
	if (!pendingOpens) return;
	let early = earlyPushes.get(push.terminalId);
	if (!early) {
		if (earlyPushes.size >= 32) return;
		earlyPushes.set(push.terminalId, early = { chunks: [], length: 0 });
	}
	if (push.type === "terminal_exit") early.exit = push.code;
	else if (push.data && early.length < 64 * 1024 && early.chunks.length < 256) {
		const data = push.data.slice(0, 64 * 1024 - early.length);
		early.chunks.push(data);
		early.length += data.length;
	}
});
