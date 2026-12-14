/**
 * 真终端（PTY）：按项目目录维护长期存活的 shell。
 *
 * 默认同 cwd 复用，isolated 则始终起独立 shell，不参与默认复用。
 * 两种终端均按 cwd 归属；项目被移除或后端关闭时一起结束。输出不回放。
 */
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve, win32 } from "node:path";
import { spawn as spawnPty, type IPty } from "node-pty";
import type { BackendMethods, BackendPush, SshHost } from "@shared/protocol";
import { isTerminalShell, TERMINAL_SHELL_LABELS, TERMINAL_SHELLS, type TerminalShell } from "@shared/terminal-shell";
import { isDirectory } from "./fs";
import { findGitBash, withGitBashOnPath } from "./git-bash";
import { getPiAgentDir } from "./paths";
import { samePath } from "./projects";
import { remoteIsDirectory } from "./remote-fs";
import { shQuote, sshEnv, sshTerminalArgs } from "./ssh";

export type TerminalOpenParams = BackendMethods["terminal.open"]["params"];
export type TerminalOpenResult = BackendMethods["terminal.open"]["result"];
export type TerminalWriteParams = BackendMethods["terminal.write"]["params"];
export type TerminalResizeParams = BackendMethods["terminal.resize"]["params"];
export type TerminalCloseParams = BackendMethods["terminal.close"]["params"];

/**
 * 尺寸收敛范围。越界不报错而是 clamp：界面布局或 fit 计算偶尔给出极端值，
 * 报错只会打断用户输入，而 clamp 到合理范围总是可用的。
 */
const MIN_COLS = 20;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 200;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

interface TerminalEntry {
	id: string;
	cwd: string;
	shell: string;
	/** 本地窗格请求的选项；不用于 SSH。 */
	shellChoice?: TerminalShell;
	/** 所属远程主机；本地终端为 undefined */
	hostId?: string;
	isolated: boolean;
	pty: IPty;
}

function clamp(value: number, min: number, max: number, fallback: number): number {
	if (!Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** settings.json 中的 shellPath；文件不存在或解析失败都按未设置处理（只读，不写回） */
function settingsShellPath(): string | undefined {
	try {
		const parsed = JSON.parse(readFileSync(join(getPiAgentDir(), "settings.json"), "utf8")) as { shellPath?: unknown };
		const value = parsed.shellPath;
		if (typeof value === "string" && value.trim()) return value.trim();
	} catch {
		// 未配置或不是合法 JSON
	}
	return undefined;
}

type WindowsTerminalShell = Exclude<TerminalShell, "default">;

function availableWindowsExe(path: string | null | undefined): path is string {
	if (!path || !win32.isAbsolute(path)) return false;
	try {
		return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
	} catch {
		return false;
	}
}

function windowsExeUnder(root: string | undefined, ...segments: string[]): string | undefined {
	return root && win32.isAbsolute(root) ? win32.join(root, ...segments) : undefined;
}

function findWindowsShell(shell: WindowsTerminalShell): string | undefined {
	const env = process.env;
	const systemRoot = env.SystemRoot || env.WINDIR;
	switch (shell) {
		case "git-bash": {
			const path = findGitBash();
			return availableWindowsExe(path) ? path : undefined;
		}
		case "windows-powershell":
			return ["Sysnative", "System32"].map((dir) => windowsExeUnder(systemRoot, dir, "WindowsPowerShell", "v1.0", "powershell.exe"))
				.find(availableWindowsExe);
		case "cmd":
			return [windowsExeUnder(systemRoot, "System32", "cmd.exe"),
				env.ComSpec && win32.basename(env.ComSpec).toLowerCase() === "cmd.exe" ? env.ComSpec : undefined].find(availableWindowsExe);
		case "powershell-7":
			return [
				...[env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]].map((root) => windowsExeUnder(root, "PowerShell", "7", "pwsh.exe")),
				windowsExeUnder(env.LOCALAPPDATA, "Programs", "PowerShell", "7", "pwsh.exe"),
				...(env.PATH ?? "").split(";").map((dir) => windowsExeUnder(dir.trim().replace(/^"(.*)"$/, "$1"), "pwsh.exe")),
			].find(availableWindowsExe);
	}
}

function resolveShell(choice: TerminalShell): { path: string; args: string[]; gitBash?: true } {
	if (process.platform === "win32") {
		// Windows 的交互终端独立于 Agent 的 Bash shellPath，未安装 Git 时仍可正常打开。
		for (const shell of choice === "default" ? TERMINAL_SHELLS : [choice]) {
			if (shell === "default") continue;
			const path = findWindowsShell(shell);
			if (path) return shell === "git-bash" ? { path, args: ["-i"], gitBash: true } : { path, args: [] };
		}
		throw new Error(choice === "default" ? "未找到可用的 Windows Shell" : `${TERMINAL_SHELL_LABELS[choice]} 不可用，请选择其他 Shell`);
	}
	if (choice !== "default") throw new Error("此 Shell 选项仅适用于 Windows 本地终端");
	// 非 Windows 沿用既有的 shellPath → $SHELL → /bin/bash。
	const envShell = process.env.SHELL;
	const path = settingsShellPath() || (envShell?.trim() ? envShell : "/bin/bash");
	const name = basename(path).toLowerCase();
	return { path, args: name === "bash" || name === "bash.exe" ? ["-i"] : [] };
}

export class TerminalManager {
	/** terminalId → 终端。按 cwd 复用需要线性查找，但同时存活的终端数量很小 */
	private readonly terminals = new Map<string, TerminalEntry>();

	constructor(
		private readonly emit: (push: BackendPush) => void,
		/** 解析远程主机；未注入或找不到时远程终端不可用 */
		private readonly resolveHost?: (id: string) => Promise<SshHost>,
		private readonly onEnded?: (id: string) => void,
	) {}

	private generation = 0;
	private closed = false;
	private readonly hostGenerations = new Map<string, number>();

	has(id: string): boolean {
		return this.terminals.has(id);
	}

	listShells(): TerminalShell[] {
		if (process.platform !== "win32") return ["default"];
		return TERMINAL_SHELLS.filter((shell) => shell === "default" || !!findWindowsShell(shell));
	}

	/** Isolated panes cannot reattach after a renderer reload; do not leave their PTYs running invisibly. */
	closeIsolated(): void {
		this.generation += 1;
		for (const entry of this.terminals.values()) if (entry.isolated) this.close({ terminalId: entry.id });
	}

	async open(params: TerminalOpenParams): Promise<TerminalOpenResult> {
		if (this.closed) throw new Error("终端服务已关闭");
		if (typeof params?.cwd !== "string" || !params.cwd.trim()) throw new Error("终端的工作目录不能为空");
		const generation = this.generation;
		const hostGeneration = params.hostId ? this.hostGenerations.get(params.hostId) : undefined;
		const assertAttached = () => {
			if (this.closed || (params.isolated === true && this.generation !== generation)) throw new Error("终端界面已重新加载，连接已取消");
			if (params.hostId && this.hostGenerations.get(params.hostId) !== hostGeneration) throw new Error("主机连接配置已变更，连接已取消");
		};
		const host = params.hostId ? await this.resolveHost?.(params.hostId) : undefined;
		assertAttached();
		if (params.hostId && !host) throw new Error("远程主机不存在，可能已被删除");

		if (host) {
			const cwd = params.cwd.trim();
			if (!cwd.startsWith("/")) throw new Error(`远程终端的工作目录必须是绝对路径：${cwd}`);
			if (!(await remoteIsDirectory(host, cwd))) throw new Error(`远程目录不存在或不是文件夹：${cwd}`);
			assertAttached();
			const existing = params.isolated === true ? undefined : [...this.terminals.values()].find(
				(entry) => !entry.isolated && entry.hostId === host.id && entry.cwd === cwd,
			);
			if (existing) return { terminalId: existing.id, shell: existing.shell, reused: true };
			return this.spawnRemote(host, cwd, params);
		}

		// 相对路径会让 pty 落在后端进程的当前目录，与界面显示的项目不符，直接拒绝
		if (!isAbsolute(params.cwd)) throw new Error(`终端的工作目录必须是绝对路径：${params.cwd}`);
		const cwd = resolve(params.cwd);
		if (!(await isDirectory(cwd))) throw new Error(`终端的工作目录不存在或不是文件夹：${cwd}`);
		assertAttached();

		const shellChoice = params.shell === undefined ? "default" : params.shell;
		if (!isTerminalShell(shellChoice)) throw new Error("未知的终端 Shell 选项");
		const existing = params.isolated === true ? undefined : [...this.terminals.values()].find(
			(entry) => !entry.isolated && !entry.hostId && samePath(entry.cwd, cwd),
		);
		if (existing?.shellChoice === shellChoice) return { terminalId: existing.id, shell: existing.shell, reused: true };

		const { path: shell, args, gitBash } = resolveShell(shellChoice);
		const cols = clamp(params.cols, MIN_COLS, MAX_COLS, DEFAULT_COLS);
		const rows = clamp(params.rows, MIN_ROWS, MAX_ROWS, DEFAULT_ROWS);
		const id = randomUUID();
		let child: IPty;
		try {
			child = spawnPty(shell, args, {
				name: "xterm-256color",
				cols,
				rows,
				cwd,
				// Git Bash 的 bin 必须在 PATH 最前面，否则子进程里的 git 等工具会落到 WSL 的 bash
				env: { ...(gitBash ? withGitBashOnPath(process.env) : process.env), TERM: "xterm-256color" },
			});
		} catch (error) {
			throw new Error(`无法启动 shell（${shell}）：${error instanceof Error ? error.message : String(error)}`);
		}
		// 每个 cwd 只保留一个可重新接管的本地 PTY。新 Shell 启动成功后才替换旧连接。
		if (existing) this.close({ terminalId: existing.id });
		return this.attach({ id, cwd, shell, shellChoice, isolated: params.isolated === true, pty: child });
	}

	/** 远程终端：直接 spawn `ssh -tt`，远程侧 cd 到项目目录后起登录 shell */
	private spawnRemote(host: SshHost, cwd: string, params: TerminalOpenParams): TerminalOpenResult {
		const cols = clamp(params.cols, MIN_COLS, MAX_COLS, DEFAULT_COLS);
		const rows = clamp(params.rows, MIN_ROWS, MAX_ROWS, DEFAULT_ROWS);
		const remoteCommand = `cd ${shQuote(cwd)} 2>/dev/null; exec "\${SHELL:-/bin/sh}" -l`;
		const { command, args } = sshTerminalArgs(host, remoteCommand);
		const id = randomUUID();
		let child: IPty;
		try {
			child = spawnPty(command, args, {
				name: "xterm-256color",
				cols,
				rows,
				// ssh 是本地进程，cwd 必须是本地存在的目录
				cwd: homedir(),
				env: { ...sshEnv(host), TERM: "xterm-256color" },
			});
		} catch (error) {
			throw new Error(`无法连接远程主机（${host.user ? `${host.user}@` : ""}${host.host}）：${error instanceof Error ? error.message : String(error)}`);
		}
		return this.attach({ id, cwd, shell: `ssh ${host.user ? `${host.user}@` : ""}${host.host}`, hostId: host.id, isolated: params.isolated === true, pty: child });
	}

	/** 登记终端并挂上输出 / 退出回调 */
	private attach(entry: TerminalEntry): TerminalOpenResult {
		this.terminals.set(entry.id, entry);
		entry.pty.onData((data) => {
			if (this.terminals.get(entry.id) === entry) this.emit({ type: "terminal_data", terminalId: entry.id, data });
		});
		entry.pty.onExit(({ exitCode }) => {
			// 已显式 close 的终端不在表里：那条路径由调用方负责，这里只处理自行退出（exit、崩溃）
			if (this.terminals.get(entry.id) !== entry) return;
			this.terminals.delete(entry.id);
			this.onEnded?.(entry.id);
			this.emit({ type: "terminal_exit", terminalId: entry.id, code: exitCode });
		});
		return { terminalId: entry.id, shell: entry.shell, reused: false };
	}

	/** 透传原始按键数据（含 \r）。id 不存在说明终端已退出，报错让界面重新 open */
	write(params: TerminalWriteParams): null {
		const entry = this.require(params?.terminalId);
		if (typeof params.data !== "string") throw new Error("terminal.write 的 data 必须是字符串");
		entry.pty.write(params.data);
		return null;
	}

	resize(params: TerminalResizeParams): null {
		const entry = this.require(params?.terminalId);
		const cols = clamp(params.cols, MIN_COLS, MAX_COLS, DEFAULT_COLS);
		const rows = clamp(params.rows, MIN_ROWS, MAX_ROWS, DEFAULT_ROWS);
		try {
			entry.pty.resize(cols, rows);
		} catch {
			// 进程刚退出、onExit 尚未回调时会失败，随后的 terminal_exit 会通知界面
		}
		return null;
	}

	/** 关闭终端并移除；id 不存在时什么都不做（界面关闭与项目移除可能同时发生） */
	close(params: TerminalCloseParams): null {
		const entry = this.terminals.get(params?.terminalId);
		if (!entry) return null;
		this.terminals.delete(entry.id);
		this.kill(entry);
		this.onEnded?.(entry.id);
		return null;
	}

	/** 项目被移除时关闭它名下的终端（hostId 区分本地与远程） */
	closeByCwd(cwd: string, hostId?: string): void {
		for (const entry of [...this.terminals.values()]) {
			if (entry.hostId !== hostId) continue;
			if (hostId ? entry.cwd !== cwd : !samePath(entry.cwd, cwd)) continue;
			this.close({ terminalId: entry.id });
		}
	}

	/** 主机被移除或切换连接目标时，不允许晚到的请求挂接旧连接。 */
	closeByHost(hostId: string): void {
		this.hostGenerations.set(hostId, (this.hostGenerations.get(hostId) ?? 0) + 1);
		for (const entry of [...this.terminals.values()]) {
			if (entry.hostId !== hostId) continue;
			this.close({ terminalId: entry.id });
		}
	}

	/** 后端关闭：结束所有终端，避免留下孤儿 shell */
	closeAll(): void {
		this.closed = true;
		this.generation += 1;
		for (const entry of this.terminals.values()) this.close({ terminalId: entry.id });
	}

	private kill(entry: TerminalEntry): void {
		try {
			entry.pty.kill();
		} catch {
			// 已经退出的 pty 再 kill 会抛错
		}
	}

	private require(terminalId: string): TerminalEntry {
		const entry = typeof terminalId === "string" ? this.terminals.get(terminalId) : undefined;
		if (!entry) throw new Error(`终端不存在或已退出：${terminalId}`);
		return entry;
	}
}
