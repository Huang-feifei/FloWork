import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { BROWSER_USE_VERSION, type BrowserUseAction, type BrowserUseStatus } from "@shared/browser-use";
import { getFloworkDataDir } from "./paths";

/** 与用户的全局安装、工作目录中的 agent-browser.json 和普通内置浏览器分别隔离。 */
export function browserUsePaths() {
	const prefix = join(getFloworkDataDir(), "browser-use");
	const windows = process.platform === "win32";
	const arch = windows && process.arch === "arm64" ? "x64" : process.arch;
	const platform = process.platform === "linux" && !(process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime ? "linux-musl" : process.platform;
	const binary = `agent-browser-${platform}-${arch}${windows ? ".exe" : ""}`;
	const cli = join(prefix, windows ? "" : "lib", "node_modules", "agent-browser", "bin", binary);
	return { prefix, cli, config: join(prefix, "config.json") };
}

export function prepareBrowserDirectory(paths: ReturnType<typeof browserUsePaths>) {
	mkdirSync(paths.prefix, { recursive: true, mode: 0o700 });
	try {
		writeFileSync(paths.config, "{}\n", { flag: "wx", mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

export function browserUseEnv(base: NodeJS.ProcessEnv, session: string, paths: ReturnType<typeof browserUsePaths>): NodeJS.ProcessEnv {
	const env = { ...base };
	// 不继承宿主的自动连接、profile、远端 provider、调试端口等选项。
	for (const key of Object.keys(env)) if (/^AGENT_BROWSER_/i.test(key)) delete env[key];
	return {
		...env,
		FLOWORK_AGENT_SESSION_ID: session,
		FLOWORK_BROWSER_PREFIX: paths.prefix,
		FLOWORK_BROWSER_CLI: paths.cli,
		AGENT_BROWSER_CONFIG: paths.config,
		AGENT_BROWSER_NAMESPACE: "flowork",
		AGENT_BROWSER_SESSION: session,
		AGENT_BROWSER_PIN_TAB: "1",
		AGENT_BROWSER_CONTENT_BOUNDARIES: "1",
		AGENT_BROWSER_MAX_OUTPUT: "16000",
		AGENT_BROWSER_IDLE_TIMEOUT_MS: "900000",
	};
}

// 仅执行固定参数，不通过 cmd 拼接路径。Windows 上直接用 Node 运行 npm-cli.js。
function npmCommand(): [string, ...string[]] {
	if (process.platform !== "win32") return ["npm"];
	const dirs = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
	const node = dirs.map(dir => join(dir, "node.exe")).find(file => existsSync(file));
	const npm = dirs.map(dir => join(dir, "node_modules", "npm", "bin", "npm-cli.js")).find(file => existsSync(file));
	if (!node || !npm) throw new Error("找不到 Node.js 或 npm，请安装 Node.js 并重启 FloWork。");
	return [node, npm];
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv, timeout: number): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(file, args, { cwd: env.FLOWORK_BROWSER_PREFIX, env, timeout, windowsHide: true, maxBuffer: 512 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
			if (!error || (args[0] === "doctor" && error.code === 1 && stdout.trim())) return resolve(stdout.trim());
			// npm 日志和 doctor 输出可能包含代理地址、令牌或本地路径，禁止原样发给界面。
			const code = stderr.match(/\b(?:E[A-Z_]{3,40}|CERT_[A-Z_]+)\b/)?.[0] ?? error.code;
			reject(new Error(error.killed ? "运行超时，请检查网络和浏览器环境。" : `命令执行失败（${code ?? "未知错误"}），请检查网络、npm 和目录权限。`));
		});
	});
}

/** 关闭时只处理本次创建的会话，不能使用 close --all。多账号的子会话由技能显式关闭。 */
export async function closeBrowserSession(session: string, paths: ReturnType<typeof browserUsePaths>) {
	if (existsSync(paths.cli)) await run(paths.cli, ["--session", session, "close"], browserUseEnv(process.env, session, paths), 2500).catch(() => undefined);
}

export function doctorResult(output: string, full: boolean): Pick<BrowserUseStatus, "phase" | "message"> {
	const report = JSON.parse(output);
	if (!Array.isArray(report?.checks)) throw new Error("浏览器诊断结果格式不正确。");
	const checks: { id: string; status: string }[] = report.checks;
	const chrome = checks.find(item => item.id === "chrome.installed");
	if (chrome?.status === "fail" || chrome?.status === "warn") return { phase: "needs-chrome", message: "未检测到可用的 Chrome。可单独安装 Chrome for Testing。" };
	if (report.success !== true || chrome?.status !== "pass" || (full && !checks.some(item => item.id === "launch.elapsed" && item.status === "pass"))) {
		return { phase: "error", message: "浏览器诊断未通过，请检查 Chrome 能否启动、配置文件与目录权限。" };
	}
	return full ? { phase: "ready", message: "Chrome 无头启动测试通过。" } : { phase: "available", message: "已检测到 Chrome，可运行启动诊断。" };
}

export class BrowserUseRuntime {
	private active?: { action: BrowserUseAction; result: Promise<BrowserUseStatus> };

	request(action: BrowserUseAction): Promise<BrowserUseStatus> {
		if (!["check", "diagnose", "install-cli", "install-chrome"].includes(action)) throw new Error("无效的浏览器运行时操作");
		if (this.active) {
			if (action === "check" || action === this.active.action) return this.active.result;
			throw new Error("浏览器环境正在处理其他操作，请稍后再试。");
		}
		const result = this.perform(action).finally(() => { this.active = undefined; });
		this.active = { action, result };
		return result;
	}

	private async perform(action: BrowserUseAction): Promise<BrowserUseStatus> {
		const paths = browserUsePaths();
		const { prefix, cli } = paths;
		const env = browserUseEnv(process.env, "fw-diagnostics", paths);
		let version: string | undefined;
		try {
			if (action === "install-cli") {
				prepareBrowserDirectory(paths);
				const [file, ...args] = npmCommand();
				await run(file, [...args, "install", "--global", "--prefix", prefix, `agent-browser@${BROWSER_USE_VERSION}`, "--ignore-scripts", "--engine-strict=false", "--no-audit", "--no-fund"], env, 300_000);
				if (process.platform !== "win32" && existsSync(cli)) chmodSync(cli, 0o755);
			}
			if (!existsSync(cli)) return { phase: "missing", prefix, message: "未安装 FloWork 托管的 agent-browser。" };
			prepareBrowserDirectory(paths);
			version = (await run(cli, ["--version"], env, 8000)).match(/^agent-browser (\d+\.\d+\.\d+)$/)?.[1];
			if (version !== BROWSER_USE_VERSION) return { phase: "incompatible", prefix, version, message: `请安装匹配版本 ${BROWSER_USE_VERSION}。` };
			if (action === "install-chrome") await run(cli, ["install"], env, 600_000);
			const full = action === "diagnose" || action === "install-chrome";
			const output = await run(cli, ["doctor", "--offline", "--json", ...(full ? [] : ["--quick"])], env, 45_000);
			return { prefix, version, ...doctorResult(output, full) };
		} catch (error) {
			return { phase: "error", prefix, version, message: error instanceof SyntaxError ? "无法解析浏览器诊断结果。" : (error as Error).message };
		}
	}
}
