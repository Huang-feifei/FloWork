/** In-process SFTP browsing and transfer queue. Only metadata leaves this module, never file bytes or a local path. */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, realpath, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix } from "node:path";
import type { ServerDirListing, SshHost, WorkspaceEntry } from "@shared/protocol";
import { SFTP_HOME_DIRECTORY, type SftpTransferJob, type SftpTransferStatus } from "@shared/sftp-transfer";
import { prepareSftp, SFTP_CHUNK_SIZE, SFTP_NO_SUCH_FILE, SftpStatusError, type PreparedSftp, type SftpAttributes, type SftpClient } from "./sftp-client";

export interface SftpTransferManagerOptions {
	resolveHost(hostId: string): Promise<SshHost>;
	/** Defaults to 2; allowed range 1–8. */
	concurrency?: number;
	/** Optional local transport injection for tests. Preparing must not open a connection. */
	prepare?: (host: SshHost, signal: AbortSignal) => Promise<PreparedSftp>;
}

type Transfer =
	| { direction: "upload" | "download"; localPath: string }
	| { direction: "copy"; remoteTargetPath: string };
type Entry = { job: SftpTransferJob; transfer: Transfer; profile: string; fingerprint: string };
type Active = { controller: AbortController; done: Promise<void> };
type HostWork<T> = { hostId: string; controller: AbortController; done: Promise<T> };
interface TransferContext {
	signal: AbortSignal;
	progress(bytesTransferred: number, bytesTotal: number): void;
	beginPublish(): void;
	warn(message: string): void;
}

const MAX_PENDING = 100;
const MAX_ENQUEUE_PROBES = 8;
const CANCEL_CLEANUP_GRACE_MS = 1_500;
const HISTORY = 150;
const MAX_LISTING_SESSIONS = 2;
const LISTING_TIMEOUT_MS = 30_000;
const MAX_DIR_PACKETS = 256;
const MAX_DIR_ENTRIES = 5_000;
const MAX_DIR_WIRE_BYTES = 4 * 1024 * 1024;
const MAX_DIR_RESULT_BYTES = 2 * 1024 * 1024;
const MAX_REMOTE_PATH_BYTES = 4096;
const unsafePathChars = /[\x00-\x1f\x7f\\]/;
const entryDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const terminal = (status: SftpTransferStatus) => status === "completed" || status === "failed" || status === "cancelled";
// Pin the connection profile, not the credential: retries may use a rotated password on the same route.
const endpoint = (host: SshHost) => JSON.stringify([host.id, host.createdAt, host.host, host.port, host.user, host.auth, host.keyPath]);
const endpointChanged = () => new Error("SSH 主机连接地址或账号已更改，或 OpenSSH 的有效路由/信任配置已更改；请重新选择文件发起传输");
const exclusiveTempName = () => `.flowork-transfer-${randomUUID()}.part`;
const noSuchRemoteFile = (error: unknown) => error instanceof SftpStatusError && error.code === SFTP_NO_SUCH_FILE;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
// In Unicode mode only unpaired surrogates match; reject names that would encode lossy UTF-8.
const unpairedSurrogate = /[\ud800-\udfff]/u;

function remoteAbsolute(path: string): string {
	if (typeof path !== "string" || !posix.isAbsolute(path) || /[\0\\]/.test(path) || unpairedSurrogate.test(path)) throw new Error("无效的服务器绝对路径");
	return posix.resolve("/", path);
}

function browseAbsolute(path: string): string {
	if (typeof path !== "string" || path.length > MAX_REMOTE_PATH_BYTES || Buffer.byteLength(path) > MAX_REMOTE_PATH_BYTES ||
		unsafePathChars.test(path) || path.split("/").includes("..")) throw new Error("无效的服务器浏览路径");
	return remoteAbsolute(path);
}

function browseName(raw: Buffer): string | undefined {
	if (raw.length === 0 || raw.length > MAX_REMOTE_PATH_BYTES) return;
	let name: string;
	try { name = entryDecoder.decode(raw); } catch { return; }
	if (name === "." || name === ".." || name.includes("/") || unsafePathChars.test(name)) return;
	return name;
}

function fileName(name: string): string {
	if (!name || name === "." || name === ".." || /[\/\\\0]/.test(name) || unpairedSurrogate.test(name)) throw new Error("无效的传输文件名");
	return name;
}

function fileSize(size: bigint | undefined): number {
	if (size === undefined || size < 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("无法取得有效的文件大小");
	return Number(size);
}

function assertRegular(attrs: SftpAttributes, action = "下载"): void {
	if (attrs.permissions === undefined || (attrs.permissions & 0o170000) !== 0o100000) throw new Error(`只能${action}普通文件（不支持目录、符号链接或特殊文件）`);
}

async function local<T>(message: string, fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (error) {
		const code = errorCode(error);
		throw new Error(`${message}${code ? `（${code}）` : ""}`, { cause: error });
	}
}

async function closeRemote(client: SftpClient, handle: Buffer | undefined): Promise<void> {
	if (handle && client.alive) await client.closeHandle(handle).catch(() => undefined);
}

async function assertCanonicalDirectory(client: SftpClient, canonical: string): Promise<void> {
	// REALPATH also checks intermediate components; LSTAT does not follow the final component.
	// SFTP v3 has no no-follow or directory-relative file operations; these checks are not atomic.
	if (await client.realpath(canonical) !== canonical) throw new Error("不支持通过符号链接访问服务器目录");
	const { permissions } = await client.lstat(canonical);
	if (permissions === undefined || (permissions & 0o170000) !== 0o040000) throw new Error("只能访问已确认的普通目录（不支持符号链接）");
}

async function browse(client: SftpClient, target: string): Promise<ServerDirListing> {
	const path = target === SFTP_HOME_DIRECTORY ? await client.realpath(target) : target;
	if (browseAbsolute(path) !== path) throw new Error("SFTP 返回了无效的规范目录路径");
	await assertCanonicalDirectory(client, path);
	const handle = await client.openDir(path);
	try {
		const listing: ServerDirListing = { path, parent: path === "/" ? null : posix.dirname(path), entries: [] };
		const names = new Set<string>();
		let resultBytes = Buffer.byteLength(JSON.stringify(listing));
		const budget = { entries: MAX_DIR_ENTRIES, bytes: MAX_DIR_WIRE_BYTES };
		for (let packets = 0; ; packets++) {
			if (packets >= MAX_DIR_PACKETS) throw new Error("SFTP 目录数据超出浏览上限");
			const page = await client.readDir(handle, budget);
			if (!page) break;
			budget.entries -= page.entries.length;
			budget.bytes -= page.bytes;
			for (const { name: rawName, attrs } of page.entries) {
				const name = browseName(rawName);
				if (!name) continue;
				if (names.has(name)) throw new Error("SFTP 目录响应包含重复名称，请重试");
				names.add(name);
				const mode = (attrs.permissions ?? 0) & 0o170000;
				// WorkspaceEntry cannot represent symlinks, special files, or unknown types. Do not relabel them.
				if (mode !== 0o040000 && mode !== 0o100000) continue;
				const entryPath = posix.join(path, name);
				if (Buffer.byteLength(entryPath) > MAX_REMOTE_PATH_BYTES) continue;
				const entry: WorkspaceEntry = { name, path: entryPath, type: mode === 0o040000 ? "dir" : "file", ignored: false };
				if (entry.type === "file" && attrs.size !== undefined && attrs.size <= BigInt(Number.MAX_SAFE_INTEGER)) entry.size = Number(attrs.size);
				resultBytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
				if (resultBytes > MAX_DIR_RESULT_BYTES) throw new Error("SFTP 目录数据超出浏览上限");
				listing.entries.push(entry);
			}
		}
		await assertCanonicalDirectory(client, path);
		listing.entries.sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1);
		return listing;
	} finally {
		await closeRemote(client, handle);
	}
}

async function assertRemoteTargetAbsent(client: SftpClient, target: string): Promise<void> {
	const exists = await client.lstat(target).then(() => true, (error: unknown) => {
		if (noSuchRemoteFile(error)) return false;
		throw error;
	});
	if (exists) throw new Error("服务器目标已存在，不会覆盖");
}

async function writeRemoteFile(
	client: SftpClient,
	target: string,
	ctx: TransferContext,
	write: (dest: Buffer) => Promise<void>,
	verifyDirectory?: () => Promise<void>,
): Promise<void> {
	const temp = posix.join(posix.dirname(target), exclusiveTempName());
	ctx.signal.throwIfAborted();
	if (verifyDirectory) {
		browseAbsolute(temp);
		await verifyDirectory();
	}
	ctx.signal.throwIfAborted();
	let dest: Buffer | undefined;
	try {
		dest = await client.open(temp, "create");
	} catch (error) {
		// Without a successful OPEN acknowledgment we cannot assume the path belongs to us.
		if (!(error instanceof SftpStatusError)) ctx.warn(`无法确认服务器是否创建了临时文件：${temp}`);
		throw error;
	}
	try {
		await write(dest);
		ctx.signal.throwIfAborted();
		await client.closeHandle(dest);
		dest = undefined;
		ctx.signal.throwIfAborted();
		if (verifyDirectory) await verifyDirectory();
		ctx.beginPublish();
		try {
			await client.publishExclusive(temp, target);
		} catch (error) {
			if (!(error instanceof SftpStatusError)) ctx.warn("未收到服务器的发布确认，目标文件可能已保存；重试前请先检查服务器目标");
			throw error;
		}
	} finally {
		await closeRemote(client, dest);
		// Don't remove through a path that may now point elsewhere. Leave a recovery warning instead.
		const verified = verifyDirectory ? await verifyDirectory().then(() => true, () => false) : true;
		const warnCleanup = () => ctx.warn(`未能清理服务器临时文件：${temp}`);
		if (verified) {
			try { await client.remove(temp); }
			catch (error) {
				// For copy, a missing temp may mean the original directory moved; cleanup is unconfirmed.
				if (verifyDirectory || !noSuchRemoteFile(error)) warnCleanup();
			}
		} else warnCleanup();
	}
}

async function upload(client: SftpClient, remotePath: string, localPath: string, ctx: TransferContext): Promise<void> {
	if (!client.supportsExclusivePublish) throw new Error("服务器不支持 hardlink@openssh.com，无法安全上传（不会覆盖已有文件）");
	const { signal } = ctx;
	const directory = remoteAbsolute(await client.realpath(posix.dirname(remotePath)));
	signal.throwIfAborted();
	const target = posix.join(directory, posix.basename(remotePath));
	await assertRemoteTargetAbsent(client, target);
	signal.throwIfAborted();
	const source = await local("无法打开本地源文件", () => open(localPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)));
	try {
		const initial = await local("无法读取本地文件属性", () => source.stat({ bigint: true }));
		if (!initial.isFile()) throw new Error("只能上传普通文件");
		const size = fileSize(initial.size);
		ctx.progress(0, size);
		await writeRemoteFile(client, target, ctx, async (dest) => {
			const buffer = Buffer.allocUnsafe(SFTP_CHUNK_SIZE);
			let offset = 0;
			while (offset < size) {
				signal.throwIfAborted();
				const { bytesRead } = await local("无法读取本地源文件", () => source.read(buffer, 0, Math.min(buffer.length, size - offset), offset));
				if (!bytesRead) throw new Error("上传过程中本地文件缩短，已停止传输");
				signal.throwIfAborted();
				await client.write(dest, offset, buffer.subarray(0, bytesRead));
				offset += bytesRead;
				ctx.progress(offset, size);
			}
			signal.throwIfAborted();
			const end = await local("无法检查本地源文件", () => source.stat({ bigint: true }));
			if (end.size !== initial.size || end.mtimeNs !== initial.mtimeNs || end.ctimeNs !== initial.ctimeNs) throw new Error("上传过程中本地文件发生变化，未发布");
		});
	} finally {
		await source.close().catch(() => undefined);
	}
}

async function copy(client: SftpClient, sourcePath: string, target: string, ctx: TransferContext): Promise<void> {
	if (!client.supportsExclusivePublish) throw new Error("服务器不支持 hardlink@openssh.com，无法安全复制（不会覆盖已有文件）");
	const { signal } = ctx;
	const directory = posix.dirname(target);
	await assertCanonicalDirectory(client, posix.dirname(sourcePath));
	signal.throwIfAborted();
	await assertRemoteTargetAbsent(client, target);
	signal.throwIfAborted();
	const initial = await client.lstat(sourcePath);
	assertRegular(initial, "复制");
	signal.throwIfAborted();
	const source = await client.open(sourcePath, "read");
	try {
		signal.throwIfAborted();
		const opened = await client.fstat(source);
		assertRegular(opened, "复制");
		const size = fileSize(opened.size);
		if (opened.size !== initial.size || opened.mtime !== initial.mtime) throw new Error("服务器文件在打开时发生变化");
		ctx.progress(0, size);
		await writeRemoteFile(client, target, ctx, async (dest) => {
			let offset = 0;
			while (offset < size) {
				signal.throwIfAborted();
				const data = await client.read(source, offset, Math.min(SFTP_CHUNK_SIZE, size - offset));
				if (!data) throw new Error("复制过程中服务器源文件缩短，未发布");
				signal.throwIfAborted();
				await client.write(dest, offset, data);
				offset += data.length;
				ctx.progress(offset, size);
			}
			signal.throwIfAborted();
			if (await client.read(source, size, 1)) throw new Error("复制过程中服务器源文件增长，未发布");
			signal.throwIfAborted();
			const end = await client.fstat(source);
			if (end.size !== opened.size || end.mtime !== opened.mtime) throw new Error("复制过程中服务器源文件发生变化，未发布");
		}, () => assertCanonicalDirectory(client, directory));
	} finally {
		await closeRemote(client, source);
	}
}

async function download(client: SftpClient, path: string, localPath: string, ctx: TransferContext): Promise<void> {
	const { signal } = ctx;
	const initial = await client.lstat(path);
	assertRegular(initial);
	signal.throwIfAborted();
	const source = await client.open(path, "read");
	let remoteHandle: Buffer | undefined = source;
	let temp = "";
	let ownsTemp = false;
	let dest: FileHandle | undefined;
	try {
		signal.throwIfAborted();
		const opened = await client.fstat(source);
		assertRegular(opened);
		const size = fileSize(opened.size);
		if (opened.size !== initial.size || opened.mtime !== initial.mtime) throw new Error("服务器文件在打开时发生变化");
		ctx.progress(0, size);
		signal.throwIfAborted();
		const directory = await local("无法打开本地目标目录", () => realpath(dirname(localPath)));
		const target = join(directory, basename(localPath));
		const exists = await local("无法检查本地目标", () => lstat(target).then(() => true, (error: unknown) => {
			if (errorCode(error) === "ENOENT") return false;
			throw error;
		}));
		if (exists) throw new Error("本地目标已存在，不会覆盖");
		signal.throwIfAborted();
		temp = join(directory, exclusiveTempName());
		dest = await local("无法创建本地临时文件", () => open(temp, "wx", 0o600));
		ownsTemp = true;
		let offset = 0;
		while (offset < size) {
			signal.throwIfAborted();
			const data = await client.read(source, offset, Math.min(SFTP_CHUNK_SIZE, size - offset));
			if (!data) throw new Error("下载过程中服务器文件缩短，已停止传输");
			let written = 0;
			while (written < data.length) {
				signal.throwIfAborted();
				const file = dest;
				const { bytesWritten } = await local("无法写入本地临时文件", () => file.write(data, written, data.length - written, offset + written));
				if (!bytesWritten) throw new Error("本地临时文件写入未完成");
				written += bytesWritten;
			}
			offset += data.length;
			ctx.progress(offset, size);
		}
		signal.throwIfAborted();
		if (await client.read(source, size, 1)) throw new Error("下载过程中服务器文件增长，未保存");
		signal.throwIfAborted();
		const end = await client.fstat(source);
		if (end.size !== opened.size || end.mtime !== opened.mtime) throw new Error("下载过程中服务器文件发生变化，未保存");
		signal.throwIfAborted();
		await client.closeHandle(source);
		remoteHandle = undefined;
		signal.throwIfAborted();
		const file = dest;
		await local("无法完成本地文件写入", async () => { await file.sync(); await file.close(); });
		dest = undefined;
		ctx.beginPublish();
		await local("无法安全保存（目标已存在，或本地文件系统不支持硬链接）", () => link(temp, target));
	} finally {
		await closeRemote(client, remoteHandle);
		await dest?.close().catch(() => undefined);
		if (ownsTemp) {
			try {
				await unlink(temp);
			} catch (error) {
				if (errorCode(error) !== "ENOENT") ctx.warn(`未能清理所选本地目录中的临时文件：${basename(temp)}`);
			}
		}
	}
}

export class SftpTransferManager {
	private readonly entries = new Map<string, Entry>();
	private readonly queued = new Set<string>();
	private readonly active = new Map<string, Active>();
	private readonly browsing = new Map<AbortController, HostWork<ServerDirListing>>();
	private readonly admitting = new Map<AbortController, HostWork<SftpTransferJob>>();
	private readonly retiredHosts = new Set<string>();
	private readonly concurrency: number;
	private disposed = false;

	constructor(private readonly options: SftpTransferManagerOptions) {
		this.concurrency = options.concurrency ?? 2;
		if (!Number.isInteger(this.concurrency) || this.concurrency < 1 || this.concurrency > 8) throw new Error("无效的传输并发上限");
	}

	list(): SftpTransferJob[] {
		return Array.from(this.entries.values(), ({ job }) => ({ ...job })).reverse();
	}

	/** Read through the SFTP subsystem only. Shell compatibility belongs to the caller. */
	async listDir(hostId: string, path = "/"): Promise<ServerDirListing> {
		const target = path === SFTP_HOME_DIRECTORY ? path : browseAbsolute(path);
		if (this.disposed) throw new Error("SFTP 已关闭");
		this.checkHost(hostId);
		// Reserve a separate, bounded set of read-only sessions so transfers cannot starve navigation.
		if (this.browsing.size >= MAX_LISTING_SESSIONS) throw new Error("SFTP 目录读取繁忙，请稍后重试");
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error("SFTP 目录读取超时")), LISTING_TIMEOUT_MS);
		const done = Promise.resolve().then(() => this.runListing(hostId, target, controller.signal)).finally(() => {
			clearTimeout(timer);
			this.browsing.delete(controller);
		});
		this.browsing.set(controller, { hostId, controller, done });
		return done;
	}

	private async runListing(hostId: string, target: string, signal: AbortSignal): Promise<ServerDirListing> {
		let client: SftpClient | undefined;
		const abort = () => client?.close(signal.reason);
		try {
			signal.throwIfAborted();
			const host = await this.options.resolveHost(hostId);
			signal.throwIfAborted();
			if (host.id !== hostId) throw new Error("目录读取的主机身份不匹配");
			const plan = await this.prepare(host, signal);
			signal.throwIfAborted();
			client = await plan.connect(signal);
			signal.throwIfAborted();
			signal.addEventListener("abort", abort, { once: true });
			const listing = await browse(client, target);
			signal.throwIfAborted();
			return listing;
		} catch (error) {
			signal.throwIfAborted();
			throw error;
		} finally {
			signal.removeEventListener("abort", abort);
			client?.close();
		}
	}

	async enqueueUpload(hostId: string, remoteDir: string, localPath: string): Promise<SftpTransferJob> {
		return this.enqueue(hostId, posix.join(remoteAbsolute(remoteDir), fileName(basename(localPath))), { direction: "upload", localPath });
	}

	async enqueueDownload(hostId: string, remotePath: string, localPath: string): Promise<SftpTransferJob> {
		return this.enqueue(hostId, remoteAbsolute(remotePath), { direction: "download", localPath });
	}

	async enqueueCopy(hostId: string, source: string, targetDir: string): Promise<SftpTransferJob> {
		const remotePath = browseAbsolute(source);
		if (source.endsWith("/")) throw new Error("无效的服务器源文件路径");
		const name = fileName(posix.basename(source));
		const remoteTargetPath = browseAbsolute(posix.join(browseAbsolute(targetDir), name));
		if (remotePath === remoteTargetPath) throw new Error("复制源文件与目标路径相同，请选择其他目录");
		return this.enqueue(hostId, remotePath, { direction: "copy", remoteTargetPath });
	}

	private async enqueue(hostId: string, remotePath: string, transfer: Transfer): Promise<SftpTransferJob> {
		if (transfer.direction !== "copy") {
			const { localPath } = transfer;
			if (typeof localPath !== "string" || !isAbsolute(localPath) || localPath.includes("\0") || !basename(localPath)) throw new Error("请选择有效的本地文件路径");
		}
		const name = fileName(posix.basename(remotePath));
		this.checkCapacity();
		this.checkHost(hostId);
		if (this.admitting.size >= MAX_ENQUEUE_PROBES) throw new Error("SFTP 正在解析其他传输的 SSH 配置，请稍后重试");
		const controller = new AbortController();
		const { signal } = controller;
		const done = Promise.resolve().then(async () => {
			signal.throwIfAborted();
			const host = await this.options.resolveHost(hostId);
			signal.throwIfAborted();
			if (host.id !== hostId) throw new Error("传输的主机身份不匹配");
			const profile = endpoint(host);
			const { fingerprint } = await this.prepare(host, signal);
			signal.throwIfAborted();
			this.admitting.delete(controller);
			this.checkCapacity();
			const now = Date.now();
			const job: SftpTransferJob = {
				id: randomUUID(), hostId, direction: transfer.direction, remotePath, name, status: "queued",
				bytesTransferred: 0, bytesTotal: null, attempt: 1, createdAt: now, updatedAt: now,
				...(transfer.direction === "copy" ? { remoteTargetPath: transfer.remoteTargetPath } : {}),
			};
			this.entries.set(job.id, { job, transfer, profile, fingerprint });
			this.queued.add(job.id);
			this.pump();
			return { ...job };
		}).finally(() => { this.admitting.delete(controller); });
		this.admitting.set(controller, { hostId, controller, done });
		return done;
	}

	private prepare(host: SshHost, signal: AbortSignal): Promise<PreparedSftp> {
		return (this.options.prepare ?? prepareSftp)(host, signal);
	}

	cancel(id: string): SftpTransferJob {
		const entry = this.require(id);
		if (entry.job.status === "queued") {
			this.queued.delete(id);
			this.update(entry, { status: "cancelled" });
			this.prune();
		} else if (entry.job.status === "running") {
			this.update(entry, { status: "cancelling" });
			this.active.get(id)?.controller.abort();
		}
		return { ...entry.job };
	}

	retry(id: string): SftpTransferJob {
		const entry = this.require(id);
		if (entry.job.status !== "failed" && entry.job.status !== "cancelled") throw new Error("只能重试失败或已取消的传输");
		this.checkCapacity();
		this.checkHost(entry.job.hostId);
		this.update(entry, { status: "queued", bytesTransferred: 0, bytesTotal: null, attempt: entry.job.attempt + 1, error: undefined, warning: undefined });
		this.entries.delete(id);
		this.entries.set(id, entry);
		this.queued.add(id);
		this.pump();
		return { ...entry.job };
	}

	/** Call after successful host removal. Already-started publication remains non-cancellable. */
	async cancelHost(hostId: string): Promise<void> {
		this.retiredHosts.add(hostId); // IDs are not reused; also prevent late admission and retries.
		return this.invalidateHost(hostId);
	}

	/** Cancel old work after edits without preventing future requests for this host ID. */
	async invalidateHost(hostId: string): Promise<void> {
		for (const id of this.queued) if (this.entries.get(id)?.job.hostId === hostId) this.cancel(id);
		const active: Promise<void>[] = [];
		for (const [id, work] of this.active) {
			if (this.entries.get(id)?.job.hostId !== hostId) continue;
			this.cancel(id);
			active.push(work.done);
		}
		await Promise.all([...active, ...this.abortHostWork(hostId)]);
	}

	/** Stop intake, cancel pending work, and wait for bounded best-effort cleanup. */
	async dispose(): Promise<void> {
		this.disposed = true;
		for (const id of this.queued) this.cancel(id);
		for (const id of this.active.keys()) this.cancel(id);
		await Promise.all([...Array.from(this.active.values(), ({ done }) => done), ...this.abortHostWork()]);
	}

	private abortHostWork(hostId?: string): Promise<unknown>[] {
		const pending: Promise<unknown>[] = [];
		for (const work of this.browsing.values()) {
			if (hostId !== undefined && work.hostId !== hostId) continue;
			work.controller.abort(new Error("SFTP 目录读取已取消"));
			pending.push(work.done.catch(() => undefined));
		}
		for (const work of this.admitting.values()) {
			if (hostId !== undefined && work.hostId !== hostId) continue;
			work.controller.abort(new Error("SFTP 传输入队已取消"));
			pending.push(work.done.catch(() => undefined));
		}
		return pending;
	}

	private checkHost(hostId: string): void {
		if (this.retiredHosts.has(hostId)) throw new Error("SSH 主机已删除");
	}

	private require(id: string): Entry {
		const entry = this.entries.get(id);
		if (!entry) throw new Error("传输任务不存在，可能已移出历史记录");
		return entry;
	}

	private checkCapacity(): void {
		if (this.disposed) throw new Error("传输队列已关闭");
		if (this.queued.size + this.admitting.size >= MAX_PENDING) throw new Error("传输队列已满，请等待现有任务完成");
	}

	private update(entry: Entry, patch: Partial<SftpTransferJob>): void {
		Object.assign(entry.job, patch, { updatedAt: Date.now() });
	}

	private prune(): void {
		const finished = [...this.entries].filter(([, { job }]) => terminal(job.status));
		for (const [id] of finished.slice(0, Math.max(0, finished.length - HISTORY))) this.entries.delete(id);
	}

	private pump(): void {
		while (!this.disposed && this.active.size < this.concurrency) {
			const id = this.queued.values().next().value;
			if (id === undefined) return;
			this.queued.delete(id);
			const entry = this.require(id);
			const controller = new AbortController();
			this.update(entry, { status: "running" });
			const done = Promise.resolve().then(() => this.run(entry, controller.signal)).then((outcome) => {
				this.active.delete(id);
				this.update(entry, outcome);
				this.prune();
				this.pump();
			});
			this.active.set(id, { controller, done });
		}
	}

	private async run(entry: Entry, signal: AbortSignal): Promise<Pick<SftpTransferJob, "status" | "error">> {
		const ctx: TransferContext = {
			signal,
			progress: (bytesTransferred, bytesTotal) => {
				if (!signal.aborted) this.update(entry, { bytesTransferred, bytesTotal });
			},
			beginPublish: () => {
				// No await between the cancellation check and the commit boundary.
				signal.throwIfAborted();
				this.update(entry, { status: "publishing" });
			},
			warn: (warning) => this.update(entry, { warning: [entry.job.warning, warning].filter(Boolean).join("；") }),
		};
		let client: SftpClient | undefined;
		let stopTimer: ReturnType<typeof setTimeout> | undefined;
		const abort = () => {
			// Give an in-flight request a short chance to return so we can close handles and remove
			// our exclusive temp file. Stalled peer replies must not hold up cancellation indefinitely.
			stopTimer = setTimeout(() => client?.close(new Error("SFTP 传输已取消")), CANCEL_CLEANUP_GRACE_MS);
		};
		try {
			signal.throwIfAborted();
			const host = await this.options.resolveHost(entry.job.hostId);
			signal.throwIfAborted();
			if (endpoint(host) !== entry.profile) throw endpointChanged();
			const plan = await this.prepare(host, signal);
			signal.throwIfAborted();
			if (plan.fingerprint !== entry.fingerprint) throw endpointChanged();
			client = await plan.connect(signal);
			signal.throwIfAborted();
			signal.addEventListener("abort", abort, { once: true });
			const { transfer, job: { remotePath } } = entry;
			if (transfer.direction === "copy") await copy(client, remotePath, transfer.remoteTargetPath, ctx);
			else if (transfer.direction === "upload") await upload(client, remotePath, transfer.localPath, ctx);
			else await download(client, remotePath, transfer.localPath, ctx);
			return { status: "completed" };
		} catch (error) {
			if (signal.aborted) return { status: "cancelled" };
			return { status: "failed", error: error instanceof Error ? error.message : String(error) };
		} finally {
			clearTimeout(stopTimer);
			signal.removeEventListener("abort", abort);
			client?.close();
		}
	}
}
