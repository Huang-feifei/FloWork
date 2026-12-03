import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { SshHost } from "@shared/protocol";
import { sshTerminalArgsRaw } from "./ssh";

const MAX_JUMPS = 5;
const CONFIG_TIMEOUT = 5_000;
const SAFE_OPTIONS = [
	"ClearAllForwardings=yes", "ForwardAgent=no", "ForwardX11=no", "Tunnel=no",
	"ControlMaster=no", "ControlPath=none", "ControlPersist=no", "PermitLocalCommand=no", "RemoteCommand=none",
	"RequestTTY=no", "StrictHostKeyChecking=yes", "VerifyHostKeyDNS=no", "NoHostAuthenticationForLocalhost=no",
	"UpdateHostKeys=no", "ConnectTimeout=10", "ServerAliveInterval=15",
];
// Only replay options with known meanings. In particular, never copy arbitrary commands, Include, Match,
// forwarding or multiplexing rules into the launch config. Use the spelling emitted by this SSH version.
const SESSION_OPTIONS = [
	"addressfamily", "bindaddress", "bindinterface", "checkhostip", "compression", "connectionattempts",
	"serveralivecountmax", "hostkeyalgorithms", "kexalgorithms", "ciphers", "macs", "casignaturealgorithms",
	"requiredrsasize", "pubkeyauthentication", "pubkeyacceptedalgorithms", "pubkeyacceptedkeytypes", "identitiesonly", "preferredauthentications",
];
const PASSWORD_OPTIONS = [
	"BatchMode=no", "PreferredAuthentications=password,keyboard-interactive", "NumberOfPasswordPrompts=1",
	"PubkeyAuthentication=no", "HostbasedAuthentication=no", "IdentityAgent=none",
];
const PASSWORD_HELPERS = ["ProxyJump", "ProxyCommand", "KnownHostsCommand", "PKCS11Provider", "SecurityKeyProvider", "EnableSSHKeysign"];
const PASSWORD_SESSION_OPTIONS = [
	...SESSION_OPTIONS.filter(key => key !== "pubkeyauthentication" && key !== "preferredauthentications"),
	"passwordauthentication", "kbdinteractiveauthentication", "kbdinteractivedevices",
];
const NONE = /^none$/i;
const INVALID_CONFIG = "无法读取可安全复用的 OpenSSH 有效配置";

export class SftpPasswordUnsupportedError extends Error {
	constructor(option: string) {
		super(`SFTP 仅在不使用代理或外部助手的直连中支持已保存的密码（检测到 ${option}）。请使用兼容的直连配置，或为 ProxyJump 改用 SSH Agent/私钥。`);
	}
}

export interface SftpSshPlan {
	command: string;
	destination: string;
	/** Credential-free; only the verified direct launch may add askpass and the secret. */
	env: NodeJS.ProcessEnv;
	useSavedPassword: boolean;
	usesProxy: boolean;
	config: string;
	fingerprint: string;
}

export type InspectSftpSsh = (command: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<{ stdout: string; stderr: string; ok: boolean }>;

const inspectConfig: InspectSftpSsh = (command, args, env, signal) => new Promise((resolve, reject) => {
	execFile(command, args, { env, signal, windowsHide: true, timeout: CONFIG_TIMEOUT, maxBuffer: 128 * 1024, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
		if (signal.aborted) reject(signal.reason);
		else resolve({ stdout, stderr, ok: !error });
	}).stdin?.end();
});

function hostname(value: string): string {
	const bare = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
	if (!bare.includes("%") && isIP(bare) === 6) return bare.toLowerCase();
	if (/^[a-z0-9_][a-z0-9_.-]{0,253}$/i.test(value)) return value;
	throw new Error("SFTP 的 SSH 主机地址无效或不支持");
}

function username(value: string): string {
	if (!/^[a-z0-9_][a-z0-9_.-]{0,127}$/i.test(value)) throw new Error("SFTP 的 SSH 用户名无效或不支持");
	return value;
}

function port(value: string): string {
	if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Error("SFTP 的 SSH 端口无效");
	return String(Number(value));
}

function parseConfig(stdout: string): Map<string, string[]> {
	const fields = new Map<string, string[]>();
	for (const line of stdout.trimEnd().split(/\r?\n/)) {
		const match = /^([a-z][a-z0-9]*) ([^\x00-\x1f\x7f]*)$/i.exec(line);
		if (!match) throw new Error(INVALID_CONFIG);
		const name = match[1]!;
		const value = match[2]!;
		const key = name.toLowerCase();
		const previous = fields.get(key);
		if (previous) previous.push(value);
		else fields.set(key, [value]);
	}
	return fields;
}

function one(fields: Map<string, string[]>, key: string): string | undefined {
	const values = fields.get(key);
	if (values && (values.length !== 1 || !values[0])) throw new Error(INVALID_CONFIG);
	return values?.[0];
}

function required(fields: Map<string, string[]>, key: string): string {
	const value = one(fields, key);
	if (value === undefined) throw new Error(INVALID_CONFIG);
	return value;
}

function quote(value: string): string {
	if (!value || /["\\\x00-\x1f\x7f]/.test(value)) throw new Error(INVALID_CONFIG);
	return `"${value}"`;
}

function filePath(raw: string, cwd: string): string {
	if (NONE.test(raw)) return "none";
	const windows = process.platform === "win32";
	const path = windows ? raw.replaceAll("\\", "/") : raw;
	if (path.startsWith("$") || path.includes("${")) throw new Error("SFTP 不支持 SSH 文件路径中的环境变量展开");
	if (path.startsWith("~") || path.startsWith("%d/") || path.startsWith("__PROGRAMDATA__/")) return path;
	if (windows) {
		if (path.startsWith("//") || /^[a-z]:\//i.test(path)) return path;
		if (/^[a-z]:/i.test(path) || path.startsWith("/")) throw new Error("SFTP 的 SSH 文件路径须指定完整盘符");
	} else if (path.startsWith("/")) return path;
	// Preserve .. components: lexical normalization could change which file is read across symlinks.
	const base = windows ? cwd.replaceAll("\\", "/") : cwd;
	return `${base.endsWith("/") ? base : `${base}/`}${path}`;
}

function knownHostsPaths(raw: string, user: boolean, cwd: string): string {
	// OpenSSH -G normally joins these arrays with unquoted spaces. Accept the standard pairs (including
	// a home directory with spaces), and fail closed rather than guessing the boundaries of custom lists.
	const home = homedir().replaceAll("\\", "/");
	const programData = (process.env.ProgramData ?? "C:/ProgramData").replaceAll("\\", "/");
	const bases = user ? ["~/.ssh", `${home}/.ssh`] : ["/etc/ssh", "__PROGRAMDATA__/ssh", `${programData}/ssh`];
	const normalized = process.platform === "win32" ? raw.replaceAll("\\", "/") : raw;
	const leaf = user ? "known_hosts" : "ssh_known_hosts";
	for (const base of bases) {
		const first = `${base}/${leaf}`;
		if (normalized === `${first} ${first}2`) return [first, `${first}2`].map(quote).join(" ");
	}
	if (!/[\s"]/.test(raw)) return quote(filePath(raw, cwd));
	if (/^"[^"\\]+"(?: "[^"\\]+")*$/.test(raw)) {
		return Array.from(raw.matchAll(/"([^"]+)"/g), match => quote(filePath(match[1]!, cwd))).join(" ");
	}
	throw new Error("SFTP 无法从 OpenSSH -G 安全识别 known_hosts 路径，请使用单个无空格路径或系统默认路径");
}

function jumpAddress(value: string): { host: string; user?: string; port?: string } {
	const raw = value.replace(/^ssh:\/\//i, "");
	const match = /^(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(raw);
	// A bare IPv6 address cannot unambiguously carry a port; OpenSSH accepts it without a port.
	if (!match) {
		const parts = raw.split("@");
		const [first = "", second] = parts;
		const bare = second ?? first;
		if (parts.length <= 2 && isIP(bare) === 6) return { host: hostname(bare), user: second ? username(first) : undefined };
		throw new Error("SFTP 不支持此 ProxyJump 地址");
	}
	return { host: hostname(match[2]!), user: match[1] ? username(match[1]) : undefined, port: match[3] ? port(match[3]) : undefined };
}

function requireDirectPasswordRoute(fields: Map<string, string[]>): void {
	for (const option of PASSWORD_HELPERS) {
		const value = one(fields, option.toLowerCase());
		if (value === undefined || NONE.test(value) || (option === "SecurityKeyProvider" && value === "internal") ||
			(option === "EnableSSHKeysign" && /^(no|false)$/i.test(value))) continue;
		throw new SftpPasswordUnsupportedError(option);
	}
}

/** Resolve the destination and each implicit jump using OpenSSH's own Host/Include/Match processing. */
export async function planSftpSsh(host: SshHost, signal: AbortSignal, inspect = inspectConfig, commandLine = sshTerminalArgsRaw): Promise<SftpSshPlan> {
	signal.throwIfAborted();
	const useSavedPassword = host.auth === "password";
	if (useSavedPassword && !host.password) throw new Error("主机未设置密码");
	if (useSavedPassword && host.password?.includes("\0")) throw new Error("保存的 SSH 密码包含不支持的字符");
	const destination = hostname(host.host);
	if (host.user !== undefined) username(host.user);
	if (host.port !== undefined) port(String(host.port));
	const cwd = process.cwd();
	const { command: executable, args } = commandLine({ ...host, host: destination, password: undefined }, "sftp");
	const command = resolve(cwd, executable);
	// Even -G may execute local Match commands; do not initialize askpass or pass it any credential.
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (["FLOWORK_SSH_SECRET", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE", "LC_ALL"].includes(key.toUpperCase())) delete env[key];
	}
	env.SSH_ASKPASS_REQUIRE = "never";
	env.LC_ALL = "C";
	const launchOptions = [...(useSavedPassword ? PASSWORD_OPTIONS : ["BatchMode=yes"]), ...SAFE_OPTIONS];
	const base = launchOptions.flatMap(option => ["-o", option]);
	const seen = new Set<string>();
	const effective: string[] = [];
	const stanzas: string[] = [];
	let stdinNullOption = ["-o", "StdinNull=no"];
	let target = destination;
	let probeArgs = ["-s", ...args.slice(0, -2), "--", args.at(-2)!, "sftp"];
	for (;;) {
		if (seen.has(target.toLowerCase()) || seen.size > MAX_JUMPS) throw new Error("SFTP 的 ProxyJump 链过长，或重复使用同一 SSH 别名");
		seen.add(target.toLowerCase());
		const inspectCurrent = () => inspect(command, ["-G", ...base, ...stdinNullOption, ...probeArgs], env, signal);
		let output = await inspectCurrent();
		signal.throwIfAborted();
		if (!output.ok && stdinNullOption.length && /^command-line(?: line \d+)?:\s*bad configuration option:\s*stdinnull\s*$/im.test(output.stderr)) {
			stdinNullOption = [];
			output = await inspectCurrent();
			signal.throwIfAborted();
		}
		if (!output.ok) throw new Error(`${INVALID_CONFIG}，请检查系统 SSH 客户端和配置`);
		const fields = parseConfig(output.stdout);
		if (useSavedPassword) {
			requireDirectPasswordRoute(fields);
		} else {
			for (const key of ["proxycommand", "knownhostscommand"]) {
				const value = one(fields, key);
				if (value && !NONE.test(value)) throw new Error(`SFTP 无法固定含 ${key === "proxycommand" ? "ProxyCommand" : "KnownHostsCommand"} 的连接；请改用 ProxyJump 或静态 known_hosts`);
			}
		}
		const jump = useSavedPassword ? undefined : one(fields, "proxyjump");
		const hops = jump && !NONE.test(jump) ? jump.split(",") : [];
		if (hops.length + seen.size > MAX_JUMPS + 1) throw new Error("SFTP 的 ProxyJump 链过长");
		const parsedHops = hops.map(jumpAddress);
		const effectiveHost = hostname(required(fields, "hostname"));
		const effectivePort = port(required(fields, "port"));
		const lines = [
			`Host ${target}`,
			`HostName ${quote(effectiveHost)}`,
			`User ${quote(username(required(fields, "user")))}`,
			`Port ${effectivePort}`,
			`UserKnownHostsFile ${knownHostsPaths(required(fields, "userknownhostsfile"), true, cwd)}`,
			`GlobalKnownHostsFile ${knownHostsPaths(required(fields, "globalknownhostsfile"), false, cwd)}`,
		];
		const alias = one(fields, "hostkeyalias");
		if (alias) lines.push(`HostKeyAlias ${quote(alias)}`);
		if (hops.length) lines.push(`ProxyJump ${quote(hops.join(","))}`);
		for (const key of useSavedPassword ? PASSWORD_SESSION_OPTIONS : SESSION_OPTIONS) {
			const value = one(fields, key);
			if (value !== undefined) lines.push(`${key} ${quote(value === "true" ? "yes" : value === "false" ? "no" : value)}`);
		}
		const revoked = one(fields, "revokedhostkeys");
		if (revoked && !NONE.test(revoked)) lines.push(`RevokedHostKeys ${quote(filePath(revoked, cwd))}`);
		if (!useSavedPassword) {
			for (const key of ["identityfile", "certificatefile", "identityagent"]) {
				for (const value of fields.get(key) ?? []) {
					lines.push(`${key} ${quote(key === "identityagent" && value === "SSH_AUTH_SOCK" ? value : filePath(value, cwd))}`);
				}
			}
		}
		stanzas.push(lines.join("\n"));
		effective.push(output.stdout.replaceAll("\r\n", "\n").trimEnd());
		const next = parsedHops.at(-1);
		if (!next) break;
		target = next.host;
		// Native ProxyJump uses the previous hops as -J on the last hop; only that first hop can
		// discover further implicit jumps from its own ssh_config when no explicit -J remains.
		const originalConfig = args[1] === "-F" ? args.slice(1, 3) : [];
		probeArgs = [...originalConfig, ...(hops.length > 1 ? ["-J", hops.slice(0, -1).join(",")] : []),
			...(next.port ? ["-p", next.port] : []), ...(next.user ? ["-l", next.user] : []),
			"-W", `[${effectiveHost}]:${effectivePort}`, "--", target];
	}
	// -F suppresses both user and system config at launch, including inside native ProxyJump children.
	// With neither -n nor a user config, stdin is enabled by default even on clients without StdinNull.
	// For a saved password there are no proxy or helper directives and no public-key or host-based auth.
	const config = `Host *\n${launchOptions.map(option => option.replace("=", " ")).join("\n")}\nCanonicalizeHostname no\n${stanzas.join("\n")}\n`;
	const fingerprint = createHash("sha256").update(JSON.stringify([
		host.id, host.createdAt, host.host, host.user, host.port, host.auth, host.keyPath, command, cwd, config, effective,
	])).digest("hex");
	return { command, destination, env, useSavedPassword, usesProxy: seen.size > 1, config, fingerprint };
}
