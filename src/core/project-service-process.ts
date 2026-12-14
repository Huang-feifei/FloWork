import { spawn } from "node:child_process";
import { join } from "node:path";
import { projectServiceWindowsScript } from "./project-service-windows";

// Keep the supervisor inside the detached group. It always signals its own group
// (kill 0), never a numeric PGID that could have been reused after a shell exited.
// Only the supervisor and its EOF watcher can write to the control pipe.
const posixSupervisor = `
finish() {
    printf 'exited %s\\n' "$1"
    kill -s KILL 0
}
exec 3<&0
/bin/sh -c "$1" </dev/null >&2 3<&- &
root=$!
# Broken control output must not stop cleanup if the backend already died.
# Set this after launching the service so the command gets normal SIGPIPE behavior.
trap '' PIPE
printf 'ready %s\\n' "$root"
(
    IFS= read -r ignored <&3
    finish -
) &
exec 3<&-
wait "$root"
finish "$?"
`;

export interface ProjectServiceProcess {
	ready: Promise<number>;
	completed: Promise<number | null>;
	requestStop(): void;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

export function launchProjectService(cwd: string, command: string, log: (chunk: Buffer) => void): ProjectServiceProcess {
	const windows = process.platform === "win32";
	const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const child = spawn(
		windows ? powershell : "/bin/sh",
		windows ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", projectServiceWindowsScript]
			: ["-c", posixSupervisor, "flowork-project-service", command],
		{
			cwd, detached: !windows, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
			env: windows ? { ...process.env, FLOWORK_PROJECT_SERVICE_COMMAND: command } : process.env,
		},
	);
	const ready = deferred<number>();
	const completed = deferred<number | null>();
	let failure: Error | undefined;
	let started = false;
	let result: number | null | undefined;
	let pending = "";
	let drainTimer: ReturnType<typeof setTimeout> | undefined;
	function requestStop() {
		if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
	}

	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		const lines = (pending + chunk).split("\n");
		pending = lines.pop() ?? "";
		if (pending.length > 128) pending = "";
		for (const line of lines) {
			const match = /^(ready|exited) (-|\d{1,10})\r?$/.exec(line);
			if (!match) continue;
			const value = match[2] === "-" ? null : Number(match[2]);
			if (match[1] === "ready" && value && !started) {
				started = true;
				ready.resolve(value);
			} else if (match[1] === "exited" && result === undefined) {
				result = value;
			}
		}
	});
	child.stderr.on("data", log); // service stdout and stderr share this pipe
	child.stdin.on("error", () => { /* Broken pipe is normal on exit; wait for confirmation. */ });
	child.on("error", (error) => { failure = error; });
	child.on("exit", () => {
		requestStop();
		// A POSIX command that escaped its group might still hold the log pipe.
		// Never let an inherited pipe keep cleanup (or app exit) waiting forever.
		drainTimer = setTimeout(() => {
			child.stdout.destroy();
			child.stderr.destroy();
		}, 500);
	});
	child.on("close", (_code, signal) => {
		clearTimeout(drainTimer);
		if (!started) ready.reject(failure ?? new Error("服务监督进程未报告启动成功"));
		if (failure && !child.pid) completed.resolve(null); // Node could not spawn the supervisor
		else if (result !== undefined && (windows || signal === "SIGKILL")) completed.resolve(result);
		else completed.reject(failure ?? new Error("服务监督进程提前退出，无法确认进程树已停止"));
	});
	return { ready: ready.promise, completed: completed.promise, requestStop };
}
