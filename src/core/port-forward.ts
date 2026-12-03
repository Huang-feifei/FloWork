import { spawn, type ChildProcessByStdio, type SpawnOptionsWithStdioTuple } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { devNull } from "node:os";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import type { SshHost } from "@shared/protocol";
import { PORT_FORWARD_BIND_HOST, type PortForward, type PortForwardDefinition, type PortForwardInput, type PortForwardStatus } from "@shared/port-forward";
import { isHostKeyChangedError } from "./host-key";
import type { HostStore } from "./hosts";
import { getFloworkDataDir } from "./paths";
import { describeSshFailure, hostKeyChangedError, sshBinary, sshConfigArgs, sshEnv } from "./ssh";

const MAX_DEFINITIONS = 200;
const SSH_TIMEOUT_MS = 20_000;
const STOP_GRACE_MS = 1_000;
const MAX_CONFIG_OUTPUT = 128 * 1024;

function text(value: unknown, max: number, what: string): string {
	if (typeof value !== "string" || value.length > max || /[\x00-\x1f\x7f]/.test(value) || !value.trim()) throw new Error(`${what}无效或过长`);
	return value.trim();
}

function port(value: unknown, what: string): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${what}须为 1–65535 之间的整数`);
	return value;
}

/** Host name or literal IP only; not a URL, scope ID, wildcard or a host:port pair. */
function address(value: unknown, what: string): string {
	const host = text(value, 254, what);
	const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	if (!bare.includes("%") && isIP(bare) === 6) return bare;
	if (isIP(bare) === 4 && bare === host) return bare;
	const name = host.replace(/\.$/, "");
	if (!/^[0-9.]+$/.test(name) && name.length <= 253 && name.split(".").every(label => /^[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?$/.test(label))) return host;
	throw new Error(`${what}须为主机名或 IP 地址，不要带协议、端口或通配符`);
}

export function normalizePortForward(input: unknown): PortForwardInput {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("无效的端口转发定义");
	const { name, hostId, kind, listenPort, destinationHost, destinationPort, ...extra } = input as Record<string, unknown>;
	if (Object.keys(extra).length) throw new Error("端口转发定义包含不支持的字段");
	const base = { name: text(name, 100, "名称"), hostId: text(hostId, 128, "SSH 主机 ID"), listenPort: port(listenPort, "本地端口") };
	if (kind === "local") return { ...base, kind, destinationHost: address(destinationHost, "目的地址"), destinationPort: port(destinationPort, "目的端口") };
	if (kind === "dynamic" && destinationHost === undefined && destinationPort === undefined) return { ...base, kind };
	throw new Error("只支持本地转发和动态转发，动态转发不应填写目的地址或端口");
}

export interface PortForwardConnection {
	/** Resolves only after SSH has authenticated and bound the requested listener. */
	ready: Promise<void>;
	/** Resolves (never rejects) after the process is gone, with a safe diagnostic if available. */
	closed: Promise<Error | undefined>;
	close(): void;
}

export type PortForwardTransport = (host: SshHost, definition: PortForwardDefinition) => PortForwardConnection;

type SpawnSsh = (command: string, args: string[], options: SpawnOptionsWithStdioTuple<"ignore", "pipe", "pipe">) => ChildProcessByStdio<null, Readable, Readable>;

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

type SshConfig = Map<string, string[]>;
type StartupPhase = "resolve" | "verify" | "live";
const CONFIG_HINT = "请更新或选择兼容的 OpenSSH 客户端，并检查 SSH 配置";
const FORWARD_OPTIONS = ["localforward", "remoteforward", "dynamicforward"];
// Only these settings may be copied. Compare everything else with the isolated client's
// effective settings, except features that this mode intentionally replaces or disables.
const REPLAY_OPTIONS = [
	"addressfamily", "bindaddress", "bindinterface", "hostkeyalias", "checkhostip", "hashknownhosts",
	"verifyhostkeydns", "updatehostkeys", "hostkeyalgorithms", "casignaturealgorithms", "requiredrsasize", "revokedhostkeys",
	"identityagent", "identityfile", "certificatefile", "identitiesonly", "pubkeyauthentication",
	"pubkeyacceptedalgorithms", "pubkeyacceptedkeytypes", "passwordauthentication", "kbdinteractiveauthentication", "kbdinteractivedevices",
	"preferredauthentications", "numberofpasswordprompts", "batchmode", "addkeystoagent",
	"ciphers", "macs", "kexalgorithms", "compression", "connectionattempts", "tcpkeepalive", "serveralivecountmax",
];
const REPLACED_OPTIONS = new Set([
	...FORWARD_OPTIONS, "clearallforwardings", "exitonforwardfailure", "gatewayports", "tunnel", "tunneldevice",
	"canonicalizehostname", "canonicalizefallbacklocal", "canonicalizemaxdots", "canonicaldomains", "canonicalizepermittedcnames",
	"controlmaster", "controlpath", "controlpersist", "forkafterauthentication", "stdinnull", "sessiontype", "requesttty",
	"permitlocalcommand", "localcommand", "remotecommand", "forwardagent", "forwardx11", "forwardx11trusted",
	"forwardx11timeout", "xauthlocation", "streamlocalbindunlink", "streamlocalbindmask", "permitremoteopen",
	"enableescapecommandline", "escapechar", "sendenv", "setenv", "channeltimeout", "loglevel", "logverbose",
	"stricthostkeychecking", "proxyusefdpass",
]);
const KNOWN_HOSTS_OPTIONS = ["userknownhostsfile", "globalknownhostsfile"];
const HELPER_OPTIONS = ["proxyjump", "proxycommand", "knownhostscommand", "pkcs11provider", "securitykeyprovider"];
const BOOLEAN_DUMP_OPTIONS = new Set(["pubkeyauthentication", "updatehostkeys", "verifyhostkeydns"]);
const disabledHelper = (key: string, value: string) => value.toLowerCase() === "none" || (key === "securitykeyprovider" && value === "internal");

function configError(option: string): Error {
	return new Error(`端口转发无法安全保留 SSH 配置项 ${option}；请使用兼容的专用 SSH 主机别名`);
}

function parseConfig(stdout: string): SshConfig {
	const config: SshConfig = new Map();
	for (const line of stdout.split(/\r?\n/)) {
		if (!line) continue;
		const match = /^([a-z][a-z0-9]*) ([^\x00-\x1f\x7f]+)$/i.exec(line);
		if (!match) throw new Error(`无法解析 OpenSSH 配置输出；${CONFIG_HINT}`);
		const key = match[1]!.toLowerCase();
		const values = config.get(key) ?? [];
		values.push(match[2]!);
		config.set(key, values);
	}
	return config;
}

function setting(config: SshConfig, key: string): string {
	const values = config.get(key);
	if (values?.length !== 1 || !values[0]?.trim()) throw new Error(`OpenSSH 配置输出缺少有效字段；${CONFIG_HINT}`);
	return values[0];
}

function configOption(key: string, value: string): string[] {
	// -o uses ssh_config word parsing even though Node spawns without a shell.
	return ["-o", `${key}="${value.replace(/[\\"]/g, "\\$&")}"`];
}

function sshPlan(host: SshHost, definition: PortForwardDefinition, marker: string) {
	const alias = address(host.host, "SSH 主机地址");
	if (host.user && !/^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/.test(host.user)) throw new Error("SSH 用户名包含不支持的字符");
	if (host.auth === "password" && !host.password) throw new Error("主机未设置密码");
	const command = sshBinary();
	if (!command) throw new Error("未找到 OpenSSH 客户端，无法启动端口转发");
	const common = ["-N", "-T", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "NoHostAuthenticationForLocalhost=no"];
	const auth = host.auth === "password" ? ["-o", "PreferredAuthentications=password,keyboard-interactive", "-o", "NumberOfPasswordPrompts=1"] : ["-o", "BatchMode=yes"];
	const keyAuth = host.auth === "key" && host.keyPath ? [...configOption("identityfile", text(host.keyPath, 4096, "SSH 私钥路径")), "-o", "IdentitiesOnly=yes"] : [];
	const probe = ["-G", ...(host.auth === "password" ? ["-v"] : []), ...sshConfigArgs(), ...common, ...auth, ...keyAuth,
		...(host.user ? ["-l", host.user] : []), ...(host.port === undefined ? [] : ["-p", String(port(host.port, "SSH 端口"))]), "--", alias];
	const bind = `${PORT_FORWARD_BIND_HOST}:${definition.listenPort}`;
	const local = definition.kind === "local" ? definition : undefined;
	const target = local && (local.destinationHost.includes(":") ? `[${local.destinationHost}]` : local.destinationHost);
	const forward = local ? ["-L", `${bind}:${target}:${local.destinationPort}`] : ["-D", bind];
	const expected = local ? `[${PORT_FORWARD_BIND_HOST}]:${definition.listenPort} [${local.destinationHost}]:${local.destinationPort}` : `[${PORT_FORWARD_BIND_HOST}]:${definition.listenPort}`;
	const forwardKey = local ? "localforward" : "dynamicforward";

	const isolate = (config: SshConfig) => {
		for (const key of HELPER_OPTIONS) {
			if (config.get(key)?.some(value => !disabledHelper(key, value))) throw configError(key);
		}
		const hostname = setting(config, "hostname");
		if (address(hostname, "解析后的 SSH 主机地址") !== hostname) throw configError("hostname");
		const user = setting(config, "user");
		const sshPort = setting(config, "port");
		port(Number(sshPort), "解析后的 SSH 端口");
		const strict = setting(config, "stricthostkeychecking");
		if (!["ask", "true", "yes", "accept-new"].includes(strict)) throw configError("stricthostkeychecking");
		// An interactive host-key prompt must not go through the saved-password askpass helper.
		const strictOption = strict === "accept-new" ? strict : "yes";
		const args = ["-F", devNull, ...common, ...auth, "-l", user, "-p", sshPort, ...configOption("hostname", hostname),
			"-o", `StrictHostKeyChecking=${strictOption}`, "-o", "ProxyCommand=none",
			"-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ControlPersist=no",
			"-o", "Tunnel=no", "-o", "GatewayPorts=no", "-o", "ForwardAgent=no", "-o", "ForwardX11=no",
			"-o", "ExitOnForwardFailure=yes", "-o", "PermitLocalCommand=yes", "-o", `LocalCommand=echo ${marker}`];
		for (const key of REPLAY_OPTIONS) for (const value of config.get(key) ?? []) {
			const option = BOOLEAN_DUMP_OPTIONS.has(key) ? ({ true: "yes", false: "no" } as Record<string, string>)[value] ?? value : value;
			args.push(...configOption(key, option));
		}
		for (const key of KNOWN_HOSTS_OPTIONS) {
			const value = setting(config, key);
			// -G flattens path lists without quoting. Only replay a single token; otherwise
			// leave the client's defaults in place and require them to match in the isolated dump.
			if (!/\s/.test(value)) args.push(...configOption(key, value));
		}
		return [...args, ...forward, "--", alias]; // Keep the original alias for %n in paths.
	};

	const verify = (resolved: SshConfig, isolated: SshConfig) => {
		if (setting(isolated, "permitlocalcommand") !== "yes" || setting(isolated, "localcommand") !== `echo ${marker}` || setting(isolated, "exitonforwardfailure") !== "yes" ||
			FORWARD_OPTIONS.some(key => JSON.stringify(isolated.get(key) ?? []) !== JSON.stringify(key === forwardKey ? [expected] : []))) {
			throw new Error(`OpenSSH 无法确认受控监听和就绪通道；${CONFIG_HINT}`);
		}
		const strict = setting(resolved, "stricthostkeychecking");
		if (!(strict === "accept-new" ? [strict] : ["yes", "true"]).includes(setting(isolated, "stricthostkeychecking"))) throw configError("stricthostkeychecking");
		for (const key of new Set([...resolved.keys(), ...isolated.keys()])) {
			if (REPLACED_OPTIONS.has(key)) continue;
			const actual = isolated.get(key) ?? [], original = resolved.get(key) ?? [];
			// Older clients may print an explicit unset value for a disabled helper.
			if (HELPER_OPTIONS.includes(key) && [...actual, ...original].every(value => disabledHelper(key, value))) continue;
			if (actual.length !== original.length || actual.some((value, index) => value !== original[index])) {
				// Don't expose any config values (or arbitrary option names) in diagnostics.
				if (REPLAY_OPTIONS.includes(key) || KNOWN_HOSTS_OPTIONS.includes(key) || ["user", "hostname", "host", "port"].includes(key)) throw configError(key);
				throw new Error("SSH 配置包含端口转发无法安全保留的连接或认证设置；请使用兼容的专用 SSH 主机别名");
			}
		}
	};
	return { command, probe, isolate, verify };
}

function sshError(host: SshHost, stderr: string, fallback: string): Error {
	// Banners/config output may contain sensitive or untrusted text. Return only fixed diagnostics.
	if (/No [^\r\n]+ host key is known for [^\r\n]+strict checking/i.test(stderr)) return new Error("本机尚未记录该 SSH 主机的密钥，请先核对指纹并将密钥保存到 known_hosts");
	if (isHostKeyChangedError(stderr)) return hostKeyChangedError(host, "");
	if (/Address already in use/i.test(stderr)) return new Error("本地端口已被占用，请选择其他端口");
	if (/cannot listen|Could not request local forwarding/i.test(stderr)) return new Error("无法监听本地端口，请检查端口是否可用");
	return new Error(describeSshFailure(stderr) ?? fallback);
}

export function createOpenSshForwardTransport(spawnSsh: SpawnSsh = spawn, timeoutMs = SSH_TIMEOUT_MS): PortForwardTransport {
	return (host, definition) => {
		const marker = `FLOWORK_FORWARD_${randomUUID().replaceAll("-", "")}`;
		const { id, createdAt, ...input } = definition;
		const { command, probe, isolate, verify } = sshPlan(host, { ...normalizePortForward(input), id, createdAt }, marker);
		const startup = deferred<void>();
		const shutdown = deferred<Error | undefined>();
		const configEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLOWORK_SSH_SECRET|SSH_ASKPASS|SSH_ASKPASS_REQUIRE)$/i.test(key)));
		configEnv.SSH_ASKPASS_REQUIRE = "never";
		let resolved: SshConfig;
		let liveArgs: string[];
		let phase: StartupPhase = "resolve";
		let child: ReturnType<SpawnSsh> | undefined;
		let stopping = false;
		let finished = false;
		let ready = false;
		let failure: Error | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const startupTimer = setTimeout(() => close(new Error(phase === "live"
			? "SSH 转发启动超时：未收到本地就绪信号，请检查网络或更新 OpenSSH 客户端"
			: "SSH 配置检查超时")), timeoutMs);

		const finish = (error?: Error) => {
			if (finished) return;
			finished = true;
			clearTimeout(startupTimer);
			clearTimeout(killTimer);
			if (!ready) startup.reject(error ?? new Error("已取消启动端口转发"));
			shutdown.resolve(error);
		};
		const close = (error?: Error) => {
			if (stopping || finished) return;
			stopping = true;
			failure = error;
			clearTimeout(startupTimer);
			if (!ready) startup.reject(error ?? new Error("已取消启动端口转发"));
			const process = child;
			if (!process) { finish(error); return; }
			process.kill();
			killTimer = setTimeout(() => process.kill("SIGKILL"), STOP_GRACE_MS);
		};
		const launch = (stage: StartupPhase, args: string[]) => {
			phase = stage;
			const live = stage === "live";
			let process: ReturnType<SpawnSsh>;
			try {
				// Only the verified direct connection may receive a password. In particular,
				// the trusted user config can run Match exec, but never with the saved password.
				const env = live && host.auth === "password" ? sshEnv(host, configEnv) : configEnv;
				process = spawnSsh(command, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
			} catch {
				finish(new Error("无法启动系统 SSH 客户端或本地密码助手"));
				return;
			}
			child = process;
			let stdout = "", stderr = "", initialStderr = "";
			let line: string | undefined = "";
			let settled = false, hasExited = false;
			let drainTimer: ReturnType<typeof setTimeout> | undefined;
			process.stdout.setEncoding("utf8").on("data", (chunk: string) => {
				if (stopping || finished || ready) return;
				if (!live) {
					stdout += chunk;
					if (stdout.length > MAX_CONFIG_OUTPUT) close(new Error("SSH 配置输出超出限制"));
					return;
				}
				if (hasExited) return;
				// With -N, the remote never gets a stdout channel. Only our LocalCommand
				// writes this exact line, after authentication and ExitOnForwardFailure checks.
				// Never poll the TCP port: someone else's listener could have occupied it.
				const parts = chunk.split("\n");
				for (const [index, part] of parts.entries()) {
					if (line !== undefined) line = line.length + part.length <= marker.length + 1 ? line + part : undefined;
					if (index === parts.length - 1) break;
					if (line === marker || line === `${marker}\r`) {
						ready = true;
						clearTimeout(startupTimer);
						startup.resolve();
						break;
					}
					line = "";
				}
			});
			process.stderr.setEncoding("utf8").on("data", (chunk: string) => {
				stderr = (stderr + chunk).slice(-8192);
				if (stage === "resolve" && initialStderr.length < 1024) initialStderr = (initialStderr + chunk).slice(0, 1024);
			});
			process.on("error", () => {
				if (!process.pid) finish(failure ?? new Error("无法启动系统 SSH 客户端"));
			});
			const exited = (code: number | null, signal: NodeJS.Signals | null) => {
				if (settled || finished) return;
				settled = true;
				clearTimeout(drainTimer);
				child = undefined;
				if (stopping) { finish(failure); return; }
				if (!live && code === 0 && !signal) {
					try {
						const config = parseConfig(stdout);
						if (stage === "resolve") {
							resolved = config;
							liveArgs = isolate(config);
							if (host.auth === "password") {
								const version = /(?:^|\n)OpenSSH(?:_for_Windows)?_(\d+)\.(\d+)/.exec(initialStderr);
								if (!version || Number(version[1]) < 8 || (Number(version[1]) === 8 && Number(version[2]) < 4)) {
									throw new Error("保存的密码需要支持 SSH_ASKPASS_REQUIRE 的 OpenSSH 8.4 或更新版；请升级系统客户端或改用 SSH 密钥");
								}
							}
							launch("verify", ["-G", ...liveArgs]);
						} else {
							verify(resolved, config);
							launch("live", liveArgs);
						}
					} catch (error) { finish(error as Error); }
					return;
				}
				if (!live) { finish(new Error(`无法读取或验证 OpenSSH 配置；${CONFIG_HINT}`)); return; }
				const reason = ready ? "SSH 转发连接已断开" : "SSH 转发启动失败";
				finish(sshError(host, stderr, `${reason}（${signal ?? `退出码 ${code ?? "未知"}`}）`));
			};
			process.once("close", exited);
			// A local helper may retain a pipe after SSH has exited. Don't keep the
			// listener state or shutdown pending indefinitely in that case.
			process.once("exit", (code, signal) => {
				if (settled || finished) return;
				hasExited = true;
				drainTimer = setTimeout(() => {
					process.stdout.destroy();
					process.stderr.destroy();
					exited(code, signal);
				}, 100);
			});
		};
		launch("resolve", probe);
		return { ready: startup.promise, closed: shutdown.promise, close };
	};
}

const openSshForward = createOpenSshForwardTransport();

type Runtime = { definition: PortForwardDefinition; status: PortForwardStatus; error?: string; connection?: PortForwardConnection };
type Options = { file?: string; transport?: PortForwardTransport };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** One backend owns the definition file and all SSH children; no renderer owns a process. */
export class PortForwardManager {
	private queue: Promise<unknown> = Promise.resolve();
	private runtimes = new Map<string, Runtime>();
	private disposed = false;
	private readonly file: string;
	private readonly transport: PortForwardTransport;

	constructor(private readonly hosts: Pick<HostStore, "get" | "require">, options: Options = {}) {
		this.file = options.file ?? join(getFloworkDataDir(), "port-forwards.json");
		this.transport = options.transport ?? openSshForward;
	}

	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const task = this.queue.then(fn);
		this.queue = task.catch(() => undefined);
		return task;
	}

	private async load(): Promise<PortForwardDefinition[]> {
		try {
			const state = JSON.parse(await readFile(this.file, "utf8"));
			if (state?.version !== 1 || !Array.isArray(state.definitions) || state.definitions.length > MAX_DEFINITIONS) throw new Error("无效结构");
			const ids = new Set<string>();
			return state.definitions.map((raw: PortForwardDefinition) => {
				const { id, createdAt, ...input } = raw;
				if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id) || ids.has(id) || !Number.isSafeInteger(createdAt) || createdAt < 0) throw new Error("无效记录");
				ids.add(id);
				return { ...normalizePortForward(input), id, createdAt };
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw new Error(`端口转发配置无法读取，请备份并修复 ${this.file}`);
		}
	}

	private async save(definitions: PortForwardDefinition[]): Promise<void> {
		await mkdir(dirname(this.file), { recursive: true });
		const tmp = `${this.file}.${randomUUID()}.tmp`;
		try { await writeFile(tmp, `${JSON.stringify({ version: 1, definitions }, null, 2)}\n`, { mode: 0o600 }); await rename(tmp, this.file); }
		finally { await rm(tmp, { force: true }).catch(() => undefined); }
	}

	private snapshot(definition: PortForwardDefinition): PortForward {
		const runtime = this.runtimes.get(definition.id);
		return { ...definition, status: runtime?.status ?? "stopped", ...(runtime?.error ? { error: runtime.error } : {}) };
	}

	private async require(id: string): Promise<PortForwardDefinition> {
		const definition = (await this.load()).find(item => item.id === id);
		if (!definition) throw new Error("端口转发定义不存在，可能已被删除");
		return definition;
	}

	private assertOpen(): void {
		if (this.disposed) throw new Error("端口转发服务已关闭");
	}

	async list(): Promise<PortForward[]> {
		return this.serial(async () => (await this.load()).map(definition => this.snapshot(definition)));
	}

	async create(input: PortForwardInput): Promise<PortForward> {
		return this.serial(async () => {
			this.assertOpen();
			const normalized = normalizePortForward(input);
			const definitions = await this.load();
			if (definitions.length >= MAX_DEFINITIONS) throw new Error(`最多保存 ${MAX_DEFINITIONS} 条端口转发定义`);
			if (!(await this.hosts.get(normalized.hostId))) throw new Error("主机不存在，可能已被删除");
			this.assertOpen();
			const definition = { ...normalized, id: randomUUID(), createdAt: Date.now() };
			await this.save([...definitions, definition]);
			return this.snapshot(definition);
		});
	}

	async start(id: string): Promise<PortForward> {
		const operation = await this.serial(async () => {
			this.assertOpen();
			const definition = await this.require(id);
			if (this.runtimes.get(id)?.connection) return { done: Promise.resolve(this.snapshot(definition)) };
			const runtime: Runtime = { definition, status: "starting" };
			this.runtimes.set(id, runtime);
			try {
				if ([...this.runtimes.values()].some(r => r.connection && r.definition.listenPort === definition.listenPort)) throw new Error("该本地端口已被另一条转发使用");
				const host = await this.hosts.require(definition.hostId);
				this.assertOpen();
				const connection = this.transport(host, definition);
				runtime.connection = connection;
				connection.closed.then(error => {
					delete runtime.connection;
					if (runtime.status === "stopping") this.runtimes.delete(id);
					else if (runtime.status !== "failed") {
						runtime.status = runtime.status === "running" ? "disconnected" : "failed";
						runtime.error = error?.message ?? "SSH 转发连接已关闭";
					}
				});
				const done = connection.ready.then(() => {
					if (runtime.status === "starting") runtime.status = "running";
					return this.snapshot(definition);
				}, async error => {
					if (runtime.status === "stopping" || !this.runtimes.has(id)) {
						await connection.closed;
						return this.snapshot(definition);
					}
					runtime.status = "failed";
					runtime.error = message(error);
					connection.close();
					throw error;
				});
				// Attach a handler before handing the promise out of the queue (spawn can fail immediately).
				void done.catch(() => undefined);
				return { done };
			} catch (error) {
				runtime.status = "failed";
				runtime.error = message(error);
				throw error;
			}
		});
		return operation.done;
	}

	private stopRuntime(id: string): Promise<Error | undefined> | undefined {
		const runtime = this.runtimes.get(id);
		const connection = runtime?.connection;
		if (!connection) { this.runtimes.delete(id); return; }
		if (runtime.status !== "stopping") {
			runtime.status = "stopping";
			delete runtime.error;
			connection.close();
		}
		return connection.closed;
	}

	async stop(id: string): Promise<PortForward> {
		const { definition, closed } = await this.serial(async () => {
			// The runtime must still be stoppable if the persisted file becomes unreadable.
			const definition = this.runtimes.get(id)?.definition ?? await this.require(id);
			return { definition, closed: this.stopRuntime(id) };
		});
		await closed;
		return this.snapshot(definition);
	}

	private async removeWhere(matches: (definition: PortForwardDefinition) => boolean): Promise<void> {
		let closing: (Promise<Error | undefined> | undefined)[] = [];
		try {
			await this.serial(async () => {
				closing = [...this.runtimes.values()].filter(runtime => matches(runtime.definition)).map(runtime => this.stopRuntime(runtime.definition.id));
				const definitions = await this.load();
				const next = definitions.filter(item => !matches(item));
				if (next.length !== definitions.length) await this.save(next);
			});
		} finally {
			await Promise.all(closing);
		}
	}

	async remove(id: string): Promise<null> {
		await this.removeWhere(definition => definition.id === id);
		return null;
	}

	/** An edited endpoint must not keep routing under the newly displayed host profile. */
	async stopHost(hostId: string): Promise<void> {
		const stops = await this.serial(async () => [...this.runtimes.values()]
			.filter(({ definition }) => definition.hostId === hostId)
			.map(({ definition }) => this.stopRuntime(definition.id)));
		await Promise.all(stops);
	}

	/** Call after removing the SSH host from HostStore, before reporting deletion complete. */
	async removeHost(hostId: string): Promise<void> {
		await this.removeWhere(definition => definition.hostId === hostId);
	}

	/** Stop immediately; awaiting also waits for child exit. Saved definitions are not removed. */
	async dispose(): Promise<void> {
		this.disposed = true;
		await Promise.all([...this.runtimes.keys()].map(id => this.stopRuntime(id)));
	}
}
