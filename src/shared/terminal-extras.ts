export const TERMINAL_SNIPPET_MAX_NAME = 100;
export const TERMINAL_SNIPPET_MAX_BYTES = 8 * 1024;
export const TERMINAL_SNIPPET_MAX_COUNT = 100;
export const TERMINAL_LOG_MAX_BYTES = 4 * 1024 * 1024;
export const TERMINAL_LOG_MAX_COUNT = 32;

export interface TerminalSnippetInput {
	name: string;
	command: string;
}

export interface TerminalSnippet extends TerminalSnippetInput {
	id: string;
}

export type TerminalLogStatus = "recording" | "stopped" | "limited" | "error";

/** The renderer sees identities and metadata, never local log paths. */
export interface TerminalLog {
	id: string;
	terminalId: string;
	startedAt: number;
	bytes: number;
	status: TerminalLogStatus;
}

export interface TerminalExtrasMethods {
	"terminalExtras.listSnippets": { params: undefined; result: TerminalSnippet[] };
	"terminalExtras.createSnippet": { params: { input: TerminalSnippetInput }; result: TerminalSnippet };
	"terminalExtras.updateSnippet": { params: { id: string; input: TerminalSnippetInput }; result: TerminalSnippet };
	"terminalExtras.removeSnippet": { params: { id: string }; result: null };
	"terminalExtras.listLogs": { params: { terminalId?: string }; result: TerminalLog[] };
	"terminalExtras.startLog": { params: { terminalId: string }; result: TerminalLog };
	"terminalExtras.stopLog": { params: { terminalId: string }; result: null };
	"terminalExtras.revealLog": { params: { terminalId: string; id: string }; result: null };
	"terminalExtras.removeLog": { params: { terminalId: string; id: string }; result: null };
}
