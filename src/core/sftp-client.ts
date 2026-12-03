/** Minimal SFTP v3 file client. Transport/authentication is delegated to system OpenSSH. */
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { SshHost } from "@shared/protocol";
import { isHostKeyChangedError } from "./host-key";
import { describeSshFailure, hostKeyChangedError, sshEnv } from "./ssh";
import { planSftpSsh } from "./sftp-ssh";
export { SftpPasswordUnsupportedError } from "./sftp-ssh";

const FXP = {
	INIT: 1, VERSION: 2, OPEN: 3, CLOSE: 4, READ: 5, WRITE: 6, LSTAT: 7, FSTAT: 8,
	OPENDIR: 11, READDIR: 12, REMOVE: 13, REALPATH: 16, STATUS: 101, HANDLE: 102, DATA: 103, NAME: 104, ATTRS: 105, EXTENDED: 200,
} as const;
const OK = 0;
const EOF = 1;
export const SFTP_NO_SUCH_FILE = 2;
export const SFTP_CHUNK_SIZE = 32 * 1024;
const MAX_PACKET = 256 * 1024;
const HARDLINK = "hardlink@openssh.com";
const DEFAULT_TIMEOUT = 15_000;

/** Only an explicit subsystem rejection can opt into a shell compatibility route. */
export class SftpSubsystemUnavailableError extends Error {
	constructor() { super("服务器未启用 SFTP 子系统"); }
}

export class SftpStatusError extends Error {
	constructor(readonly code: number, operation: string, detail: string) {
		super(`${operation}失败（SFTP ${code}${detail ? `：${detail}` : ""}）`);
	}
}

function uint32(value: number): Buffer {
	const buffer = Buffer.allocUnsafe(4);
	buffer.writeUInt32BE(value);
	return buffer;
}

function uint64(value: number): Buffer {
	const buffer = Buffer.allocUnsafe(8);
	buffer.writeBigUInt64BE(BigInt(value));
	return buffer;
}

function str(value: string | Buffer): Buffer {
	const data = typeof value === "string" ? Buffer.from(value, "utf8") : value;
	return Buffer.concat([uint32(data.length), data]);
}

class PacketReader {
	private offset = 0;
	constructor(private readonly buffer: Buffer) {}
	get remaining(): number { return this.buffer.length - this.offset; }
	private take(length: number): Buffer {
		if (length > this.remaining) throw new Error("SFTP 响应不完整");
		const start = this.offset;
		this.offset += length;
		return this.buffer.subarray(start, this.offset);
	}
	byte(): number { return this.take(1).readUInt8(); }
	u32(): number { return this.take(4).readUInt32BE(); }
	u64(): bigint { return this.take(8).readBigUInt64BE(); }
	bytes(): Buffer { return this.take(this.u32()); }
	text(): string { return this.bytes().toString("utf8"); }
	end(): void {
		if (this.remaining !== 0) throw new Error("SFTP 响应包含未预期的数据");
	}
}

export interface SftpAttributes {
	size?: bigint;
	permissions?: number;
	mtime?: number;
}

function readAttrs(r: PacketReader): SftpAttributes {
	const flags = r.u32();
	if (flags & ~0x8000000f) throw new Error("SFTP 文件属性标记无效");
	const attrs: SftpAttributes = {};
	if (flags & 1) attrs.size = r.u64();
	if (flags & 2) { r.u32(); r.u32(); } // uid, gid
	if (flags & 4) attrs.permissions = r.u32();
	if (flags & 8) { r.u32(); attrs.mtime = r.u32(); } // atime, mtime
	if (flags & 0x80000000) {
		const count = r.u32();
		if (count > r.remaining / 8) throw new Error("SFTP 扩展属性无效");
		for (let i = 0; i < count; i++) { r.bytes(); r.bytes(); }
	}
	return attrs;
}

/** Exposed separately so the wire implementation can be tested with local streams. */
export class SftpClient {
	private pending?: { resolve: (buffer: Buffer) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
	// One bounded frame buffer; handles both fragmented and coalesced stdout chunks without repeated concat.
	private readonly frame = Buffer.allocUnsafe(MAX_PACKET + 4);
	private received = 0;
	private nextId = 0;
	private failure?: Error;
	private readonly extensions = new Map<string, string>();

	constructor(
		private readonly stdin: Writable,
		stdout: Readable,
		private readonly stop: () => void,
		private readonly timeoutMs = DEFAULT_TIMEOUT,
	) {
		stdout.on("data", (chunk: Buffer) => this.receive(chunk));
		stdout.on("error", (error) => this.close(error));
		stdin.on("error", (error) => this.close(error));
	}

	get alive(): boolean { return !this.failure; }
	get supportsExclusivePublish(): boolean { return this.extensions.get(HARDLINK) === "1"; }

	close(error = new Error("SFTP 连接已关闭")): void {
		if (this.failure) return;
		this.failure = error;
		const pending = this.pending;
		this.pending = undefined;
		if (pending) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.stop();
	}

	private receive(chunk: Buffer): void {
		let offset = 0;
		while (this.alive && offset < chunk.length) {
			const readingHeader = this.received < 4;
			const target = readingHeader ? 4 : 4 + this.frame.readUInt32BE(0);
			const length = Math.min(target - this.received, chunk.length - offset);
			chunk.copy(this.frame, this.received, offset, offset + length);
			this.received += length;
			offset += length;
			if (this.received !== target) continue;
			if (readingHeader) {
				const size = this.frame.readUInt32BE(0);
				if (size === 0 || size > MAX_PACKET) this.close(new Error("SFTP 响应长度无效，请检查服务器是否启用了 SFTP 子系统"));
				continue;
			}
			const pending = this.pending;
			if (!pending) {
				this.close(new Error("收到未请求的 SFTP 响应"));
				return;
			}
			this.received = 0;
			this.pending = undefined;
			clearTimeout(pending.timer);
			pending.resolve(Buffer.from(this.frame.subarray(4, target)));
		}
	}

	private exchange(type: number, ...body: Buffer[]): Promise<Buffer> {
		if (this.failure) return Promise.reject(this.failure);
		if (this.pending) return Promise.reject(new Error("SFTP 会话已有请求等待响应"));
		const size = 1 + body.reduce((sum, part) => sum + part.length, 0);
		if (size > MAX_PACKET) return Promise.reject(new Error("SFTP 请求过大"));
		const packet = Buffer.concat([uint32(size), Buffer.from([type]), ...body]);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => this.close(new Error("SFTP 请求超时，连接已关闭")), this.timeoutMs);
			this.pending = { resolve, reject, timer };
			try {
				this.stdin.write(packet);
			} catch (error) {
				this.close(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	private async request(operation: string, type: number, expected: number, body: Buffer[], readEof = false): Promise<PacketReader | null> {
		const id = this.nextId = (this.nextId + 1) >>> 0;
		const r = new PacketReader(await this.exchange(type, uint32(id), ...body));
		try {
			const kind = r.byte();
			if (r.u32() !== id) throw new Error("SFTP 响应的请求 ID 不匹配");
			if (kind === FXP.STATUS) {
				const code = r.u32();
				const detail = r.text().slice(0, 400).trim();
				r.bytes(); // language tag
				r.end();
				if (code === EOF && readEof) return null;
				if (code !== OK) throw new SftpStatusError(code, operation, detail);
				if (expected === FXP.STATUS) return r;
			}
			if (kind !== expected) throw new Error(`SFTP ${operation}返回了未预期的响应类型`);
			return r;
		} catch (error) {
			if (error instanceof Error && !(error instanceof SftpStatusError)) this.close(error);
			throw error;
		}
	}

	async init(): Promise<void> {
		const r = new PacketReader(await this.exchange(FXP.INIT, uint32(3)));
		if (r.byte() !== FXP.VERSION || r.u32() !== 3) throw new Error("服务器未协商 SFTP v3");
		while (r.remaining) this.extensions.set(r.text(), r.text());
	}

	async realpath(path: string): Promise<string> {
		const r = (await this.request("解析路径", FXP.REALPATH, FXP.NAME, [str(path)]))!;
		if (r.u32() !== 1) throw new Error("SFTP 未返回唯一的规范路径");
		const result = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(r.bytes());
		r.bytes(); // longname
		readAttrs(r);
		r.end();
		return result;
	}

	async lstat(path: string): Promise<SftpAttributes> {
		const r = (await this.request("获取文件属性", FXP.LSTAT, FXP.ATTRS, [str(path)]))!;
		const attrs = readAttrs(r);
		r.end();
		return attrs;
	}

	async fstat(handle: Buffer): Promise<SftpAttributes> {
		const r = (await this.request("获取打开文件的属性", FXP.FSTAT, FXP.ATTRS, [str(handle)]))!;
		const attrs = readAttrs(r);
		r.end();
		return attrs;
	}

	async open(path: string, mode: "read" | "create"): Promise<Buffer> {
		// CREAT | EXCL, never TRUNC; owner-only access to the temporary file.
		const attrs = mode === "read" ? uint32(0) : Buffer.concat([uint32(4), uint32(0o600)]);
		const r = (await this.request("打开文件", FXP.OPEN, FXP.HANDLE, [str(path), uint32(mode === "read" ? 1 : 0x2a), attrs]))!;
		const handle = r.bytes();
		r.end();
		if (!handle.length || handle.length > 256) throw new Error("SFTP 文件句柄无效");
		return handle;
	}

	async openDir(path: string): Promise<Buffer> {
		const r = (await this.request("打开目录", FXP.OPENDIR, FXP.HANDLE, [str(path)]))!;
		const handle = r.bytes();
		r.end();
		if (!handle.length || handle.length > 256) throw new Error("SFTP 目录句柄无效");
		return handle;
	}

	async readDir(handle: Buffer, budget: { entries: number; bytes: number }): Promise<{
		entries: { name: Buffer; attrs: SftpAttributes }[];
		bytes: number;
	} | null> {
		const r = await this.request("读取目录", FXP.READDIR, FXP.NAME, [str(handle)], true);
		if (!r) return null;
		const bytes = r.remaining;
		const count = r.u32();
		// Each v3 NAME item is at least filename length, longname length, and ATTRS flags.
		if (count === 0 || count > r.remaining / 12) throw new Error("SFTP 目录响应的条目数无效");
		if (count > budget.entries || bytes > budget.bytes) throw new Error("SFTP 目录数据超出浏览上限");
		const entries = [];
		for (let i = 0; i < count; i++) {
			const name = r.bytes();
			r.bytes(); // longname is display text, never use it for the path or file type
			entries.push({ name, attrs: readAttrs(r) });
		}
		r.end();
		return { entries, bytes };
	}

	async read(handle: Buffer, offset: number, length: number): Promise<Buffer | null> {
		const r = await this.request("读取文件", FXP.READ, FXP.DATA, [str(handle), uint64(offset), uint32(length)], true);
		if (!r) return null;
		const data = r.bytes();
		r.end();
		if (!data.length || data.length > length) throw new Error("SFTP 返回的数据块长度无效");
		return data;
	}

	async write(handle: Buffer, offset: number, data: Buffer): Promise<void> {
		await this.request("写入文件", FXP.WRITE, FXP.STATUS, [str(handle), uint64(offset), str(data)]);
	}

	async closeHandle(handle: Buffer): Promise<void> {
		await this.request("关闭句柄", FXP.CLOSE, FXP.STATUS, [str(handle)]);
	}

	async remove(path: string): Promise<void> {
		await this.request("删除临时文件", FXP.REMOVE, FXP.STATUS, [str(path)]);
	}

	async publishExclusive(temporary: string, destination: string): Promise<void> {
		if (!this.supportsExclusivePublish) throw new Error("服务器不支持通过硬链接无覆盖地发布上传文件");
		await this.request("发布文件", FXP.EXTENDED, FXP.STATUS, [str(HARDLINK), str(temporary), str(destination)]);
	}
}

export interface PreparedSftp {
	fingerprint: string;
	connect(signal: AbortSignal): Promise<SftpClient>;
}

type SpawnSftp = (command: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;

export async function prepareSftp(host: SshHost, signal: AbortSignal, planConnection = planSftpSsh, launch: SpawnSftp = spawn): Promise<PreparedSftp> {
	const target = { ...host };
	const plan = await planConnection(target, signal);
	return { fingerprint: plan.fingerprint, connect: (signal) => startSftp(target, signal, plan, launch) };
}

export async function openSftp(host: SshHost, signal: AbortSignal): Promise<SftpClient> {
	return (await prepareSftp(host, signal)).connect(signal);
}

async function startSftp(host: SshHost, signal: AbortSignal, plan: Awaited<ReturnType<typeof planSftpSsh>>, launch: SpawnSftp): Promise<SftpClient> {
	signal.throwIfAborted();
	const cwd = await mkdtemp(join(tmpdir(), "flowork-sftp-"));
	// OpenSSH includes -F in its native ProxyJump command; use a shell-safe relative name even
	// if the OS temp directory's absolute name contains spaces or shell metacharacters.
	const configFile = "sftp.conf";
	const configPath = join(cwd, configFile);
	const cleanup = async () => {
		await unlink(configPath).catch(() => undefined);
		await rmdir(cwd).catch(() => undefined);
	};
	let child: ChildProcessWithoutNullStreams;
	try {
		await writeFile(configPath, plan.config, { mode: 0o600, flag: "wx" });
		signal.throwIfAborted();
		// Only the planner's verified direct-password config is allowed to start with askpass.
		const env = plan.useSavedPassword ? sshEnv(host, plan.env) : plan.env;
		child = launch(plan.command, ["-F", configFile, "-T", "-s", "-S", "none", "--", plan.destination, "sftp"],
			{ cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
	} catch (error) {
		await cleanup();
		signal.throwIfAborted();
		if (plan.useSavedPassword) throw new Error("无法启动系统 SSH/SFTP 客户端或本地密码助手");
		throw new Error("无法启动系统 SSH/SFTP 客户端", { cause: error });
	}
	child.once("close", () => { void cleanup(); });
	child.once("exit", () => { void cleanup(); });
	const client = new SftpClient(child.stdin, child.stdout, () => {
		child.stdin.destroy();
		child.stdout.destroy();
		child.stderr.destroy();
		// Give OpenSSH a chance to clean up its own ProxyJump child before forcing exit.
		if (child.pid && child.exitCode === null && child.signalCode === null) {
			child.kill();
			const killTimer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			}, 1000);
			killTimer.unref();
			child.once("exit", () => clearTimeout(killTimer));
		}
	});
	let stderr = "";
	let negotiated = false;
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
	child.on("error", (error) => client.close(plan.useSavedPassword ? new Error("无法启动系统 SSH/SFTP 客户端") : error));
	child.on("close", (code) => {
		const detail = stderr.trim();
		if (/No [^\r\n]+ host key is known for [^\r\n]+strict checking/i.test(detail)) {
			client.close(new Error("SSH 主机密钥尚未受信任，请先核对并登记指纹后重试"));
			return;
		}
		if (isHostKeyChangedError(detail)) {
			// ProxyJump children share stderr. Never prompt to update the destination key for an unidentified hop.
			client.close(plan.usesProxy ? new Error("SSH 目标或跳板机的主机密钥校验失败，请分别核对指纹") : hostKeyChangedError(host, ""));
			return;
		}
		const hint = describeSshFailure(detail);
		if (!negotiated && !hint && /^subsystem request failed on channel \d+\r?$/im.test(detail)) {
			client.close(new SftpSubsystemUnavailableError());
			return;
		}
		client.close(new Error(`${hint ?? "SSH/SFTP 连接已断开"}（退出码 ${code ?? "未知"}）`));
	});
	const abort = () => client.close(new Error("已取消连接"));
	signal.addEventListener("abort", abort, { once: true });
	try {
		await client.init();
		negotiated = true;
		signal.throwIfAborted();
		return client;
	} catch (error) {
		client.close();
		throw error;
	} finally {
		signal.removeEventListener("abort", abort);
	}
}
