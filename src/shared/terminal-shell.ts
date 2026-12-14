/** Windows 本地交互式终端的固定 Shell 选项，不接受调用方传入的可执行文件路径。 */
export const TERMINAL_SHELLS = ["default", "git-bash", "windows-powershell", "cmd", "powershell-7"] as const;
export type TerminalShell = typeof TERMINAL_SHELLS[number];

export const TERMINAL_SHELL_LABELS: Record<TerminalShell, string> = {
	default: "默认",
	"git-bash": "Git Bash",
	"windows-powershell": "Windows PowerShell",
	cmd: "CMD",
	"powershell-7": "PowerShell 7",
};

export function isTerminalShell(value: unknown): value is TerminalShell {
	return typeof value === "string" && Object.hasOwn(TERMINAL_SHELL_LABELS, value);
}
