/** Standalone local SFTP wire + queue tests. No ssh subprocess, database, or network. */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
	stdin: { contents: `export * from './src/core/sftp-client'; export * from './src/core/sftp-ssh'; export * from './src/core/sftp-transfer';`, resolveDir: resolve(import.meta.dirname, ".."), loader: "ts" },
	tsconfig: resolve(import.meta.dirname, "../tsconfig.node.json"),
	bundle: true, platform: "node", format: "esm", write: false,
});
const { planSftpSsh, prepareSftp, SftpClient, SftpTransferManager, SftpPasswordUnsupportedError, SftpSubsystemUnavailableError, SFTP_CHUNK_SIZE } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`);

const P = { INIT: 1, VERSION: 2, OPEN: 3, CLOSE: 4, READ: 5, WRITE: 6, LSTAT: 7, FSTAT: 8, OPENDIR: 11, READDIR: 12, REMOVE: 13, REALPATH: 16, STATUS: 101, HANDLE: 102, DATA: 103, NAME: 104, ATTRS: 105, EXTENDED: 200 };
const u32 = (value) => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
const u64 = (value) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(value)); return b; };
const str = (value) => { const b = Buffer.from(value); return Buffer.concat([u32(b.length), b]); };
const attrs = (file) => [u32(13), u64(file.data.length), u32(file.permissions ?? 0o100600), u32(123), u32(456)];
const nameItem = ({ name, longname = "", permissions, size = 0 }) => [
	str(name), str(longname), ...(permissions === undefined ? [u32(0)] : [u32(5), u64(size), u32(permissions)]),
];
const host = { id: "a", host: "one.test", user: "user", auth: "agent", createdAt: 1 };
const temps = (names) => [...names].filter((name) => name.includes(".flowork-transfer-"));

function latch() {
	let release;
	const promise = new Promise((r) => { release = r; });
	return { promise, release };
}

/** In-memory v3 peer; files map is shared across connections to model publication races. */
function remote({ hardlink = true, hook, timeoutMs = 400 } = {}) {
	const files = new Map();
	const directories = new Map();
	const aliases = new Map();
	const stats = { connections: [], live: 0, peak: 0, openedDirs: [], closedDirs: [] };
	const connect = async (profile) => {
		stats.connections.push(profile.host);
		stats.peak = Math.max(stats.peak, ++stats.live);
		const input = new PassThrough();
		const output = new PassThrough();
		const handles = new Map();
		const dirHandles = new Map();
		let handleNum = 0;
		const client = new SftpClient(input, output, () => { stats.live--; input.destroy(); output.destroy(); }, timeoutMs);
		const reply = (kind, ...parts) => {
			const data = Buffer.concat([Buffer.from([kind]), ...parts]);
			const frame = Buffer.concat([u32(data.length), data]);
			// Split both the 4-byte length and response body.
			output.write(frame.subarray(0, 2));
			output.write(frame.subarray(2, 9));
			output.write(frame.subarray(9));
		};
		input.on("data", (packet) => {
			void (async () => {
				assert.equal(packet.readUInt32BE(), packet.length - 4);
				const type = packet[4];
				const id = packet.subarray(5, 9);
				let offset = 9;
				const int = () => { const n = packet.readUInt32BE(offset); offset += 4; return n; };
				const big = () => { const n = packet.readBigUInt64BE(offset); offset += 8; return Number(n); };
				const bytes = () => { const size = int(); const b = packet.subarray(offset, offset + size); offset += size; return b; };
				const text = () => bytes().toString("utf8");
				const ok = (code = 0, message = "") => reply(P.STATUS, id, u32(code), str(message), str(""));
				const info = { type, files, client, ok };
				switch (type) {
					case P.INIT:
						assert.equal(id.readUInt32BE(), 3);
						reply(P.VERSION, u32(3), ...(hardlink ? [str("hardlink@openssh.com"), str("1")] : []));
						break;
					case P.REALPATH: {
						const path = text();
						reply(P.NAME, id, u32(1), str(aliases.get(path) ?? path), str(""), u32(0));
						break;
					}
					case P.LSTAT:
					case P.FSTAT: {
						const name = text();
						const file = type === P.FSTAT ? handles.get(name) : files.get(name);
						if (file) reply(P.ATTRS, id, ...attrs(file));
						else if (type === P.LSTAT && directories.has(name)) reply(P.ATTRS, id, u32(4), u32(0o040700));
						else ok(2);
						break;
					}
					case P.OPEN: {
						const path = text(); const flags = int();
						if (flags === 0x2a) {
							assert.equal(int(), 4); assert.equal(int(), 0o600);
							if (files.has(path)) { ok(4, "Exists"); break; }
							files.set(path, { data: Buffer.alloc(0) });
						} else { assert.equal(flags, 1); assert.equal(int(), 0); }
						const file = files.get(path);
						if (!file) { ok(2); break; }
						const handle = String(++handleNum);
						handles.set(handle, file);
						reply(P.HANDLE, id, str(handle));
						break;
					}
					case P.OPENDIR: {
						const path = text();
						const pages = directories.get(path);
						if (!pages) { ok(2); break; }
						const handle = String(++handleNum);
						dirHandles.set(handle, { path, pages, index: 0 });
						stats.openedDirs.push(path);
						reply(P.HANDLE, id, str(handle));
						break;
					}
					case P.READDIR: {
						const handle = dirHandles.get(text());
						assert.ok(handle);
						if (await hook?.({ ...info, path: handle.path })) break;
						const page = handle.pages[handle.index++];
						if (!page) ok(1);
						else if (Buffer.isBuffer(page)) reply(P.NAME, id, page);
						else reply(P.NAME, id, u32(page.length), ...page.flatMap(nameItem));
						break;
					}
					case P.CLOSE: {
						const handle = text();
						const dir = dirHandles.get(handle);
						if (dir) { stats.closedDirs.push(dir.path); dirHandles.delete(handle); }
						else assert.ok(handles.delete(handle));
						if (!await hook?.(info)) ok();
						break;
					}
					case P.READ: {
						const file = handles.get(text()); const start = big(); const length = int();
						if (await hook?.({ ...info, start, length })) break;
						const data = file.data.subarray(start, start + Math.min(length, 17_000));
						if (data.length) reply(P.DATA, id, str(data)); else ok(1);
						break;
					}
					case P.WRITE: {
						const file = handles.get(text()); const start = big(); const data = bytes();
						if (await hook?.({ ...info, start, length: data.length })) break;
						assert.equal(start, file.data.length);
						file.data = Buffer.concat([file.data, data]);
						ok();
						break;
					}
					case P.REMOVE:
						ok(files.delete(text()) ? 0 : 2);
						break;
					case P.EXTENDED: {
						assert.equal(text(), "hardlink@openssh.com");
						const from = text(); const to = text();
						if (await hook?.({ ...info, from, to })) break;
						if (files.has(to) || !files.has(from)) ok(4, "Exists");
						else { files.set(to, files.get(from)); ok(); }
						break;
					}
					default: assert.fail(`Unknown SFTP packet type ${type}`);
				}
				assert.equal(offset, packet.length);
			})().catch((error) => client.close(error));
		});
		await client.init();
		return client;
	};
	return { connect, files, directories, aliases, stats };
}

async function scenario(t, peer, options) {
	const directory = await mkdtemp(join(tmpdir(), "flowork-sftp-test-"));
	const manager = new SftpTransferManager({
		resolveHost: async () => host,
		prepare: async (profile) => ({ fingerprint: "simulated", connect: () => peer.connect(profile) }),
		...options,
	});
	t.after(async () => { await manager.dispose(); await rm(directory, { recursive: true, force: true }); });
	return { directory, manager };
}

async function findJob(manager, id, matches) {
	const start = performance.now();
	while (performance.now() - start < 3_000) {
		const job = manager.list().find((item) => item.id === id);
		if (job && matches(job)) return job;
		await sleep(5);
	}
	assert.fail(`Unexpected job state: ${JSON.stringify(manager.list())}`);
}
const done = (manager, id) => findJob(manager, id, (job) => ["completed", "failed", "cancelled"].includes(job.status));

test("segmented v3 upload/download round trip, byte progress and successful cleanup", async (t) => {
	const gate = latch();
	const peer = remote({ hook: ({ type, start }) => type === P.WRITE && start === SFTP_CHUNK_SIZE ? gate.promise : undefined });
	const { directory, manager } = await scenario(t, peer);
	const bytes = randomBytes(3 * SFTP_CHUNK_SIZE + 15);
	const source = join(directory, "单 个.bin");
	await writeFile(source, bytes);
	const upload = await manager.enqueueUpload("a", "/srv", source);
	try {
		const active = await findJob(manager, upload.id, (job) => job.bytesTransferred === SFTP_CHUNK_SIZE);
		assert.equal(active.bytesTotal, bytes.length);
		assert.equal(active.status, "running");
		assert.equal(peer.files.has("/srv/单 个.bin"), false);
		assert.equal(JSON.stringify(active).includes(directory), false);
		active.status = "failed";
		assert.equal(manager.list()[0].status, "running");
	} finally { gate.release(); }
	assert.equal((await done(manager, upload.id)).status, "completed");
	assert.deepEqual(peer.files.get("/srv/单 个.bin").data, bytes);
	assert.deepEqual(temps(peer.files.keys()), []);
	const target = join(directory, "保存.bin");
	const download = await manager.enqueueDownload("a", "/srv/单 个.bin", target);
	const result = await done(manager, download.id);
	assert.equal(result.status, "completed", result.error);
	assert.equal(result.bytesTotal, bytes.length);
	assert.deepEqual(await readFile(target), bytes);
	assert.deepEqual(temps(await readdir(directory)), []);
});

test("same-host copy alternates bounded reads and writes on one connection and preserves SHA-256", async (t) => {
	const blocks = [];
	const peer = remote({ hook: ({ type, start, length }) => {
		if (type !== P.READ && type !== P.WRITE) return;
		assert.ok(length > 0 && length <= SFTP_CHUNK_SIZE);
		blocks.push([type, start]);
	} });
	const { directory, manager } = await scenario(t, peer);
	const bytes = randomBytes(3 * SFTP_CHUNK_SIZE + 15);
	const source = "/from/中文 文件.bin";
	const target = "/to/中文 文件.bin";
	peer.directories.set("/from", []);
	peer.directories.set("/to", []);
	peer.files.set(source, { data: bytes });
	const job = await manager.enqueueCopy("a", source, "/to");
	const result = await done(manager, job.id);
	assert.equal(result.status, "completed", result.error);
	assert.equal(result.direction, "copy");
	assert.equal(result.remotePath, source);
	assert.equal(result.remoteTargetPath, target);
	assert.equal(result.bytesTransferred, bytes.length);
	assert.equal(result.bytesTotal, bytes.length);
	const sha256 = (data) => createHash("sha256").update(data).digest("hex");
	assert.equal(sha256(peer.files.get(target).data), sha256(bytes));
	assert.equal(sha256(peer.files.get(source).data), sha256(bytes));
	assert.ok(blocks.length > 3);
	assert.deepEqual(blocks.at(-1), [P.READ, bytes.length]);
	for (let i = 0; i < blocks.length - 1; i += 2) {
		assert.equal(blocks[i][0], P.READ);
		assert.deepEqual(blocks[i + 1], [P.WRITE, blocks[i][1]]);
	}
	assert.deepEqual(peer.stats.connections, ["one.test"]);
	assert.deepEqual(temps(peer.files.keys()), []);
	assert.deepEqual(await readdir(directory), []);
});

test("copy rejects invalid and identical paths before connecting, and never overwrites a same-name target", async (t) => {
	const peer = remote();
	const { manager } = await scenario(t, peer);
	for (const [source, dir] of [["relative", "/to"], ["/from/file", "."], ["/from/../file", "/to"],
		["/from/file/", "/to"], ["/from/file/.", "/to"], ["/from/bad\nfile", "/to"],
		["/from/file", "/bad\\dir"], ["/from/\ud800", "/to"], ["/from/file", `/${"界".repeat(1365)}`]]) {
		await assert.rejects(manager.enqueueCopy("a", source, dir), /无效/);
	}
	await assert.rejects(manager.enqueueCopy("a", "//from/./file", "/from/"), /目标路径相同/);
	assert.deepEqual(peer.stats.connections, []);
	peer.directories.set("/from", []);
	peer.directories.set("/to", []);
	peer.directories.set("/from/folder", []);
	peer.files.set("/from/file", { data: Buffer.from("source") });
	peer.files.set("/from/link", { data: Buffer.alloc(0), permissions: 0o120777 });
	peer.files.set("/to/file", { data: Buffer.from("existing") });
	peer.aliases.set("/alias", "/from");
	for (const [source, dir, error] of [["/from/file", "/to", /目标已存在/], ["/from/file", "/alias", /符号链接/],
		["/from/link", "/to", /只能复制普通文件/], ["/from/folder", "/to", /只能复制普通文件/]]) {
		assert.match((await done(manager, (await manager.enqueueCopy("a", source, dir)).id)).error, error);
	}
	assert.equal(peer.files.get("/from/file").data.toString(), "source");
	assert.equal(peer.files.get("/to/file").data.toString(), "existing");
	assert.deepEqual(temps(peer.files.keys()), []);
});

test("copy cancellation cleans the partial file; retry uses the pinned configuration and original paths", async (t) => {
	const gate = latch();
	let held = false;
	let fingerprint = "original";
	const peer = remote({ hook: ({ type, start }) => {
		if (type === P.WRITE && start > 0 && !held) { held = true; return gate.promise; }
	} });
	peer.directories.set("/from", []);
	peer.directories.set("/to", []);
	peer.files.set("/from/file", { data: randomBytes(SFTP_CHUNK_SIZE) });
	const { manager } = await scenario(t, peer, {
		concurrency: 1,
		prepare: async (profile) => ({ fingerprint, connect: () => peer.connect(profile) }),
	});
	const job = await manager.enqueueCopy("a", "/from/file", "/to");
	try {
		const pending = await manager.enqueueCopy("a", "/from/file", "/other");
		assert.equal(pending.status, "queued");
		assert.equal(manager.cancel(pending.id).status, "cancelled");
		await findJob(manager, job.id, () => held);
		assert.equal(peer.files.has("/to/file"), false);
		assert.equal(manager.cancel(job.id).status, "cancelling");
	} finally { gate.release(); }
	const cancelled = await done(manager, job.id);
	assert.equal(cancelled.status, "cancelled");
	assert.ok(cancelled.bytesTransferred > 0 && cancelled.bytesTransferred < SFTP_CHUNK_SIZE);
	assert.equal(cancelled.warning, undefined);
	assert.deepEqual([...peer.files.keys()], ["/from/file"]);
	fingerprint = "changed";
	assert.equal(manager.retry(job.id).bytesTransferred, 0);
	assert.match((await done(manager, job.id)).error, /有效路由\/信任配置已更改/);
	assert.deepEqual(peer.stats.connections, ["one.test"]);
	fingerprint = "original";
	manager.retry(job.id);
	const result = await done(manager, job.id);
	assert.equal(result.status, "completed", result.error);
	assert.equal(result.attempt, 3);
	assert.deepEqual(peer.files.get("/to/file").data, peer.files.get("/from/file").data);
	assert.deepEqual(temps(peer.files.keys()), []);
});

test("copy cannot clobber a competing target created at publication", async (t) => {
	const peer = remote({ hook: ({ type, files, to }) => {
		if (type === P.EXTENDED) files.set(to, { data: Buffer.from("competing") });
	} });
	const { manager } = await scenario(t, peer);
	peer.directories.set("/from", []);
	peer.directories.set("/to", []);
	peer.files.set("/from/file", { data: Buffer.from("source") });
	const result = await done(manager, (await manager.enqueueCopy("a", "/from/file", "/to")).id);
	assert.equal(result.status, "failed");
	assert.match(result.error, /Exists/);
	assert.equal(peer.files.get("/to/file").data.toString(), "competing");
	assert.deepEqual(temps(peer.files.keys()), []);
});

test("copy refuses to publish or remove through a redirected destination directory and warns about the temp", async (t) => {
	let peer;
	peer = remote({ hook: ({ type }) => {
		if (type === P.WRITE) peer.aliases.set("/to", "/elsewhere");
		if (type === P.EXTENDED) assert.fail("publication must not be attempted");
	} });
	const { manager } = await scenario(t, peer);
	peer.directories.set("/from", []);
	peer.directories.set("/to", []);
	peer.files.set("/from/file", { data: Buffer.from("source") });
	const result = await done(manager, (await manager.enqueueCopy("a", "/from/file", "/to")).id);
	assert.equal(result.status, "failed");
	assert.match(result.error, /符号链接/);
	assert.equal(peer.files.has("/to/file"), false);
	const leftover = temps(peer.files.keys());
	assert.equal(leftover.length, 1);
	assert.match(result.warning, /未能清理服务器临时文件/);
	assert.ok(result.warning.includes(leftover[0]));
});

test("copy warns when the owned temp goes missing after the destination is replaced", async (t) => {
	let movedTemp;
	const peer = remote({ hook: ({ type, files }) => {
		if (type !== P.CLOSE || movedTemp) return;
		const [temp] = temps(files.keys());
		movedTemp = temp.replace("/to/", "/renamed/");
		files.set(movedTemp, files.get(temp));
		files.delete(temp);
	} });
	const { manager } = await scenario(t, peer);
	peer.directories.set("/from", []);
	peer.directories.set("/to", []);
	peer.files.set("/from/file", { data: Buffer.from("source") });
	const result = await done(manager, (await manager.enqueueCopy("a", "/from/file", "/to")).id);
	assert.equal(result.status, "failed");
	assert.equal(peer.files.has("/to/file"), false);
	assert.deepEqual(temps(peer.files.keys()), [movedTemp]);
	assert.match(result.warning, /未能清理服务器临时文件：\/to\//);
});

test("concurrent same-name uploads and a competing local save cannot clobber destinations", async (t) => {
	const publish = latch();
	let publishers = 0;
	const target = latch();
	let entered = false;
	const peer = remote({ hook: ({ type }) => {
		if (type === P.EXTENDED) { if (++publishers === 2) publish.release(); return publish.promise; }
		if (type === P.CLOSE && publishers === 2) { entered = true; return target.promise; }
	} });
	const { directory, manager } = await scenario(t, peer);
	const source = join(directory, "same.bin");
	await writeFile(source, "payload");
	const a = await manager.enqueueUpload("a", "/srv", source);
	const b = await manager.enqueueUpload("a", "/srv", source);
	const results = await Promise.all([done(manager, a.id), done(manager, b.id)]);
	assert.deepEqual(results.map((job) => job.status).sort(), ["completed", "failed"]);
	assert.equal(publishers, 2);
	assert.deepEqual(temps(peer.files.keys()), []);
	const localPath = join(directory, "download.bin");
	const dl = await manager.enqueueDownload("a", "/srv/same.bin", localPath);
	try {
		await findJob(manager, dl.id, () => entered);
		await writeFile(localPath, "other saved file");
	} finally { target.release(); }
	assert.equal((await done(manager, dl.id)).status, "failed");
	assert.equal(await readFile(localPath, "utf8"), "other saved file");
	assert.deepEqual(temps(await readdir(directory)), []);
});

test("queue concurrency, cancel before connect and during write, failure cleanup and explicit retry", async (t) => {
	const gate = latch();
	let writes = 0;
	const peer = remote({ hook: ({ type, ok }) => {
		if (type !== P.WRITE) return;
		if (++writes === 1) return gate.promise;
		if (writes === 2) { ok(4, "Disk full"); return true; }
	} });
	const { directory, manager } = await scenario(t, peer, { concurrency: 1 });
	const source = join(directory, "file.bin");
	await writeFile(source, "payload");
	const a = await manager.enqueueUpload("a", "/a", source);
	const b = await manager.enqueueUpload("a", "/b", source);
	try {
		assert.equal(b.status, "queued");
		assert.equal(manager.cancel(b.id).status, "cancelled");
		await findJob(manager, a.id, () => writes === 1);
		assert.equal(manager.cancel(a.id).status, "cancelling");
	} finally { gate.release(); }
	assert.equal((await done(manager, a.id)).status, "cancelled");
	assert.equal(peer.files.size, 0);
	assert.deepEqual(peer.stats.connections, ["one.test"]);
	assert.equal(peer.stats.peak, 1);
	manager.retry(b.id);
	const failure = await done(manager, b.id);
	assert.equal(failure.attempt, 2);
	assert.match(failure.error, /Disk full/);
	assert.equal(peer.files.size, 0);
	assert.equal(manager.retry(b.id).bytesTransferred, 0);
	const success = await done(manager, b.id);
	assert.equal(success.attempt, 3);
	assert.equal(success.status, "completed");
	assert.equal(peer.files.has("/b/file.bin"), true);
});

test("download cancellation removes local partial file and leaves destination unpublished", async (t) => {
	const gate = latch();
	const peer = remote({ hook: ({ type, start }) => type === P.READ && start > 0 ? gate.promise : undefined });
	peer.files.set("/data.bin", { data: randomBytes(SFTP_CHUNK_SIZE * 2) });
	const { directory, manager } = await scenario(t, peer);
	const job = await manager.enqueueDownload("a", "/data.bin", join(directory, "local.bin"));
	try {
		await findJob(manager, job.id, (item) => item.bytesTransferred > 0);
		assert.equal(manager.cancel(job.id).status, "cancelling");
	} finally { gate.release(); }
	assert.equal((await done(manager, job.id)).status, "cancelled");
	assert.deepEqual(await readdir(directory), []);
});

test("stalled transfers stop within the cancellation grace, without counting an unacknowledged write", { timeout: 4_000 }, async (t) => {
	const stalled = latch();
	const entered = latch();
	const peer = remote({ timeoutMs: 10_000, hook: async ({ type, start }) => {
		if (type === P.WRITE && start > 0) { entered.release(); await stalled.promise; return true; }
	} });
	const { directory, manager } = await scenario(t, peer);
	const source = join(directory, "file.bin");
	await writeFile(source, Buffer.alloc(SFTP_CHUNK_SIZE + 1));
	const job = await manager.enqueueUpload("a", "/srv", source);
	try {
		await entered.promise;
		assert.equal(manager.cancel(job.id).status, "cancelling");
		const result = await done(manager, job.id);
		assert.equal(result.status, "cancelled");
		assert.equal(result.bytesTransferred, SFTP_CHUNK_SIZE);
		assert.match(result.warning, /未能清理服务器临时文件/);
		assert.equal(peer.files.has("/srv/file.bin"), false);
		assert.equal(peer.stats.live, 0);
	} finally { stalled.release(); }
});

test("lost publish acknowledgment is reported; cancelling after commit starts doesn't claim cancellation", async (t) => {
	const gate = latch();
	const peer = remote({ hook: async ({ type, client, files, from, to }) => {
		if (type !== P.EXTENDED) return;
		files.set(to, files.get(from));
		await gate.promise;
		client.close(new Error("Connection lost after publishing"));
		return true;
	} });
	const { directory, manager } = await scenario(t, peer);
	const source = join(directory, "file.bin");
	await writeFile(source, "payload");
	const job = await manager.enqueueUpload("a", "/srv", source);
	try {
		await findJob(manager, job.id, (item) => item.status === "publishing");
		assert.equal(manager.cancel(job.id).status, "publishing");
	} finally { gate.release(); }
	const result = await done(manager, job.id);
	assert.equal(result.status, "failed");
	assert.match(result.warning, /未收到服务器的发布确认.*未能清理服务器临时文件/);
	assert.equal(peer.files.get("/srv/file.bin").data.toString(), "payload");
});

test("queued work and retries cannot follow a changed host address", async (t) => {
	const gate = latch();
	const peer = remote({ hook: ({ type }) => type === P.WRITE ? gate.promise : undefined });
	let config = host;
	const { directory, manager } = await scenario(t, peer, { concurrency: 1, resolveHost: async () => config });
	const source = join(directory, "file.bin");
	await writeFile(source, "payload");
	const a = await manager.enqueueUpload("a", "/a", source);
	const b = await manager.enqueueUpload("a", "/b", source);
	config = { ...host, host: "two.test" };
	gate.release();
	assert.equal((await done(manager, a.id)).status, "completed");
	assert.match((await done(manager, b.id)).error, /SSH 主机连接地址或账号已更改/);
	manager.retry(b.id);
	assert.equal((await done(manager, b.id)).status, "failed");
	assert.deepEqual(peer.stats.connections, ["one.test"]);
});

function fakeSsh() {
	const commandLine = (profile) => ({ command: resolve("fake-ssh"), args: ["-T", "-F", "original.conf", profile.user ? `${profile.user}@${profile.host}` : profile.host, "sftp"] });
	const profiles = {
		"one.test": { hostname: "final.test", user: "user", port: "2222", proxyjump: "first,bastion@last:2200", hostkeyalias: "registered-key" },
		last: { hostname: "bastion.test", user: "bastion", port: "2200", proxyjump: "first" },
		first: { hostname: "first.test", user: "user", port: "22" },
	};
	const calls = [];
	const success = async (cmd, args, env) => {
		const alias = args[args.indexOf("--") + 1].split("@").at(-1);
		calls.push({ cmd, args, env, alias });
		const data = profiles[alias];
		assert.ok(data, `unexpected query for ${alias}`);
		return { ok: true, stderr: "", stdout: Object.entries({
			host: alias, identityfile: "~/.ssh/personal key", userknownhostsfile: "~/.ssh/known_hosts ~/.ssh/known_hosts2",
			globalknownhostsfile: "/etc/ssh/ssh_known_hosts /etc/ssh/ssh_known_hosts2", pubkeyauthentication: "true",
			...data,
		}).map(([key, value]) => `${key} ${value}\n`).join("") };
	};
	return { profiles, calls, success, plan: (profile, signal, inspect = success) => planSftpSsh(profile, signal, inspect, commandLine) };
}

test("native effective route and trust changes block queued transfers and retries before dialing", async (t) => {
	const gate = latch();
	const peer = remote({ hook: ({ type }) => type === P.WRITE ? gate.promise : undefined });
	const ssh = fakeSsh();
	const { directory, manager } = await scenario(t, peer, {
		concurrency: 1,
		prepare: async (profile, signal) => ({ fingerprint: (await ssh.plan(profile, signal)).fingerprint, connect: () => peer.connect(profile) }),
	});
	const file = join(directory, "source");
	await writeFile(file, "payload");
	const active = await manager.enqueueUpload("a", "/active", file);
	try {
		await findJob(manager, active.id, (job) => job.bytesTotal === 7);
		const pending = await manager.enqueueUpload("a", "/pending", file);
		ssh.profiles.last.hostname = "changed-bastion.test";
		gate.release();
		assert.equal((await done(manager, active.id)).status, "completed");
		assert.match((await done(manager, pending.id)).error, /有效路由\/信任配置已更改/);
		ssh.profiles.last.hostname = "bastion.test";
		for (const [option, value] of Object.entries({ hostname: "new.test", user: "other", port: "2022", proxyjump: "first", hostkeyalias: "different-key", userknownhostsfile: "~/.ssh/other", globalknownhostsfile: resolve("other_known_hosts") })) {
			const cfg = ssh.profiles["one.test"];
			const old = cfg[option];
			cfg[option] = value;
			assert.equal(manager.retry(pending.id).bytesTransferred, 0);
			assert.match((await done(manager, pending.id)).error, /有效路由\/信任配置已更改/, option);
			if (old === undefined) delete cfg[option]; else cfg[option] = old;
		}
		assert.deepEqual(peer.stats.connections, ["one.test"]);
		manager.retry(pending.id);
		assert.equal((await done(manager, pending.id)).status, "completed");
	} finally { gate.release(); }
});

test("launch uses a frozen native ProxyJump config for every hop and cannot inherit forwards or a control socket", async () => {
	const ssh = fakeSsh();
	ssh.profiles["one.test"].controlpath = "/tmp/old-control";
	ssh.profiles["one.test"].localforward = "8080 [unsafe.test]:80";
	ssh.profiles.first.remotecommand = "unsafe";
	const signal = new AbortController().signal;
	let config;
	const prepared = await prepareSftp(host, signal, ssh.plan, (command, args, options) => {
		assert.equal(command, resolve("fake-ssh"));
		assert.deepEqual(args, ["-F", "sftp.conf", "-T", "-s", "-S", "none", "--", "one.test", "sftp"]);
		assert.equal(options.env.SSH_ASKPASS_REQUIRE, "never");
		config = readFileSync(join(options.cwd, "sftp.conf"), "utf8");
		const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
		const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, exitCode: null, signalCode: null });
		stdin.once("data", (packet) => {
			assert.equal(packet[4], P.INIT);
			stdout.write(Buffer.concat([u32(5), Buffer.from([P.VERSION]), u32(3)]));
		});
		stdin.once("close", () => child.emit("close", 0));
		return child;
	});
	assert.deepEqual(ssh.calls.map(({ alias }) => alias), ["one.test", "last", "first"]);
	const [main, last, first] = ssh.calls;
	assert.deepEqual(main.args.slice(-3), ["--", "user@one.test", "sftp"]);
	assert.deepEqual(last.args.slice(-12), ["-F", "original.conf", "-J", "first", "-p", "2200", "-l", "bastion", "-W", "[final.test]:2222", "--", "last"]);
	assert.deepEqual(first.args.slice(-6), ["-F", "original.conf", "-W", "[bastion.test]:2200", "--", "first"]);
	ssh.profiles.first.hostname = "new.test"; // The real launch must never read original.conf again.
	const client = await prepared.connect(signal);
	client.close();
	assert.match(config, /Host one\.test\nHostName "final\.test"\nUser "user"\nPort 2222/);
	assert.match(config, /HostKeyAlias "registered-key"\nProxyJump "first,bastion@last:2200"/);
	assert.match(config, /Host last\nHostName "bastion\.test"\nUser "bastion"\nPort 2200/);
	assert.match(config, /Host first\nHostName "first\.test"/);
	assert.match(config, /UserKnownHostsFile "~\/\.ssh\/known_hosts" "~\/\.ssh\/known_hosts2"/);
	for (const option of ["ClearAllForwardings yes", "ControlPath none", "ControlMaster no", "ForwardAgent no", "ForwardX11 no", "Tunnel no", "PermitLocalCommand no", "RemoteCommand none", "StrictHostKeyChecking yes"]) {
		assert.ok(config.includes(`\n${option}\n`), option);
	}
	assert.doesNotMatch(config, /8080|old-control|unsafe|new\.test|StdinNull/);
});

test("agent and private key plans remain in batch mode and keep their effective identities", async () => {
	const ssh = fakeSsh();
	const config = ssh.profiles["one.test"];
	const signal = new AbortController().signal;
	for (const profile of [host, { ...host, auth: "key", keyPath: "~/.ssh/selected key" }]) {
		config.identityagent = profile.auth === "agent" ? "SSH_AUTH_SOCK" : "none";
		if (profile.keyPath) {
			config.identityfile = profile.keyPath;
			config.identitiesonly = "yes";
		}
		const plan = await ssh.plan(profile, signal);
		assert.equal(plan.useSavedPassword, false);
		assert.equal(plan.env.SSH_ASKPASS_REQUIRE, "never");
		assert.equal(plan.env.FLOWORK_SSH_SECRET, undefined);
		assert.match(plan.config, /^BatchMode yes$/m);
		assert.match(plan.config, /^pubkeyauthentication "yes"$/m);
		assert.ok(plan.config.includes(`\nidentityagent "${config.identityagent}"\n`));
		if (profile.keyPath) {
			assert.ok(plan.config.includes(`\nidentityfile "${profile.keyPath}"\n`));
			assert.match(plan.config, /^identitiesonly "yes"$/m);
		}
	}
});

test("only a command-line StdinNull error permits re-probing legacy OpenSSH; opaque routes fail closed", async () => {
	const ssh = fakeSsh();
	const signal = new AbortController().signal;
	let missing = 0;
	const legacy = await ssh.plan(host, signal, (cmd, args, env) => {
		if (args.includes("StdinNull=no")) {
			missing++;
			return { ok: false, stdout: "", stderr: "command-line line 0: Bad configuration option: stdinnull\n" };
		}
		return ssh.success(cmd, args, env);
	});
	assert.equal(missing, 1);
	assert.equal(legacy.fingerprint, (await ssh.plan(host, signal)).fingerprint);
	assert.doesNotMatch(legacy.config, /StdinNull/);
	let failed = 0;
	await assert.rejects(ssh.plan(host, signal, async () => {
		failed++;
		return { ok: false, stdout: "", stderr: "original.conf line 3: Bad configuration option: stdinnull\n" };
	}), /无法读取/);
	assert.equal(failed, 1);
	ssh.profiles.first.proxycommand = "arbitrary-local-command";
	await assert.rejects(ssh.plan(host, signal), /ProxyCommand/);
	delete ssh.profiles.first.proxycommand;
	ssh.profiles.first.knownhostscommand = "arbitrary-local-command";
	await assert.rejects(ssh.plan(host, signal), /KnownHostsCommand/);
	delete ssh.profiles.first.knownhostscommand;
	ssh.profiles.first.proxyjump = "one.test";
	await assert.rejects(ssh.plan(host, signal), /重复/);
});

test("without hardlink extension uploads fail safely; downloads reject symlinks and accept an empty file", async (t) => {
	const peer = remote({ hardlink: false });
	peer.files.set("/symlink", { data: Buffer.alloc(0), permissions: 0o120777 });
	peer.files.set("/empty", { data: Buffer.alloc(0) });
	const { directory, manager } = await scenario(t, peer);
	const source = join(directory, "file.bin");
	await writeFile(source, "payload");
	const upload = await manager.enqueueUpload("a", "/srv", source);
	assert.match((await done(manager, upload.id)).error, /hardlink@openssh.com/);
	const copy = await manager.enqueueCopy("a", "/empty", "/srv");
	assert.match((await done(manager, copy.id)).error, /hardlink@openssh.com/);
	const download = await manager.enqueueDownload("a", "/symlink", join(directory, "local"));
	assert.match((await done(manager, download.id)).error, /只能下载普通文件/);
	const empty = await manager.enqueueDownload("a", "/empty", join(directory, "empty"));
	assert.equal((await done(manager, empty.id)).status, "completed");
	assert.deepEqual(await readFile(join(directory, "empty")), Buffer.alloc(0));
	assert.deepEqual(temps(peer.files.keys()), []);
	assert.deepEqual(await readdir(directory), ["empty", "file.bin"]);
});

test("password profiles reject proxies and external helpers without launching or inspecting any hops", async () => {
	const target = { ...host, host: "192.0.2.1", auth: "password", password: "test-only" };
	const signal = new AbortController().signal;
	const ssh = fakeSsh();
	const config = ssh.profiles["one.test"];
	delete config.proxyjump;
	const passwordHost = { ...target, host: "one.test" };
	for (const [option, value] of Object.entries({
		ProxyJump: "first", ProxyCommand: "local-proxy", KnownHostsCommand: "host-key-helper",
		PKCS11Provider: "/custom/pkcs11", SecurityKeyProvider: "$SSH_SK_PROVIDER", EnableSSHKeysign: "yes",
	})) {
		const key = option.toLowerCase();
		config[key] = value;
		ssh.calls.length = 0;
		await assert.rejects(prepareSftp(passwordHost, signal, ssh.plan, () => assert.fail("unexpected launch")),
			(error) => error instanceof SftpPasswordUnsupportedError && error.message.includes(option));
		assert.deepEqual(ssh.calls.map(({ alias }) => alias), ["one.test"]);
		assert.equal(ssh.calls[0].env.FLOWORK_SSH_SECRET, undefined);
		delete config[key];
	}
});

test("a direct password launch uses a credential-free probe and only the frozen sftp.conf", async (t) => {
	const work = await mkdtemp(join(tmpdir(), "flowork-test-password-"));
	const originalEnv = { ...process.env };
	const tmpKey = process.platform === "win32" ? "TEMP" : "TMPDIR";
	const envKeys = [tmpKey, "FLOWORK_SSH_SECRET", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE"];
	t.after(async () => {
		for (const key of envKeys) {
			if (originalEnv[key] === undefined) delete process.env[key];
			else process.env[key] = originalEnv[key];
		}
		await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});
	process.env[tmpKey] = work;
	process.env.FLOWORK_SSH_SECRET = "inherited test marker";
	process.env.SSH_ASKPASS = "untrusted-askpass";
	process.env.SSH_ASKPASS_REQUIRE = "force";
	const password = randomBytes(24).toString("hex");
	const target = { ...host, auth: "password", password };
	const ssh = fakeSsh();
	Object.assign(ssh.profiles["one.test"], {
		proxyjump: "none", proxycommand: "none", knownhostscommand: "none", pkcs11provider: "none", securitykeyprovider: "internal", enablesshkeysign: "false",
		passwordauthentication: "true", kbdinteractiveauthentication: "false", revokedhostkeys: "~/.ssh/revoked",
		controlpath: "/tmp/old-control", permitlocalcommand: "yes", localcommand: "run-local", identityagent: "/unexpected-agent",
	});
	const signal = new AbortController().signal;
	const dry = await ssh.plan(target, signal);
	assert.equal(dry.fingerprint, (await ssh.plan({ ...target, password: "rotated locally" }, signal)).fingerprint);
	assert.equal(JSON.stringify(dry).includes(password), false);
	let launches = 0;
	const prepared = await prepareSftp(target, signal, ssh.plan, (command, args, options) => {
		launches++;
		assert.equal(command, resolve("fake-ssh"));
		assert.deepEqual(args, ["-F", "sftp.conf", "-T", "-s", "-S", "none", "--", "one.test", "sftp"]);
		assert.ok(options.env.FLOWORK_SSH_SECRET === password, "only the verified launch should receive the saved password");
		assert.equal(options.env.SSH_ASKPASS_REQUIRE, "force");
		assert.equal(options.env.SSH_ASKPASS, join(work, "flowork-ssh", process.platform === "win32" ? "askpass.cmd" : "askpass.sh"));
		assert.equal(readFileSync(options.env.SSH_ASKPASS, "utf8").includes(password), false);
		const config = readFileSync(join(options.cwd, "sftp.conf"), "utf8");
		assert.equal(config.includes(password), false);
		for (const option of ["StrictHostKeyChecking yes", "ControlMaster no", "ControlPath none", "ControlPersist no", "PermitLocalCommand no", "BatchMode no", "NumberOfPasswordPrompts 1", "PreferredAuthentications password,keyboard-interactive", "HostbasedAuthentication no", "PubkeyAuthentication no", "IdentityAgent none", "passwordauthentication \"yes\"", "kbdinteractiveauthentication \"no\"", "RevokedHostKeys \"~/.ssh/revoked\""]) {
			assert.ok(config.includes(`\n${option}\n`), option);
		}
		assert.doesNotMatch(config, /^(?:ProxyJump|ProxyCommand|KnownHostsCommand|PKCS11Provider|SecurityKeyProvider|EnableSSHKeysign|LocalCommand|IdentityFile|Match|Include)\b|old-control|run-local|unexpected-agent/im);
		assert.match(config, /Host one\.test\nHostName "final\.test"\nUser "user"\nPort 2222/);
		const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
		const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, exitCode: null, signalCode: null });
		stdin.once("data", (packet) => {
			assert.equal(packet[4], P.INIT);
			if (launches === 1) stdout.write(Buffer.concat([u32(5), Buffer.from([P.VERSION]), u32(3)]));
			else {
				stderr.write(`Permission denied: ${password}`);
				child.emit("close", 255);
			}
		});
		stdin.once("close", () => child.emit("close", 0));
		return child;
	});
	assert.equal(launches, 0);
	assert.deepEqual(await readdir(work), [], "the probe must not prepare a local askpass helper");
	assert.equal(ssh.calls.length, 3);
	for (const { args, env } of ssh.calls) {
		assert.equal(args[0], "-G");
		assert.equal(args.some(arg => arg.includes(password)), false);
		assert.equal(env.FLOWORK_SSH_SECRET, undefined);
		assert.equal(env.SSH_ASKPASS, undefined);
		assert.equal(env.SSH_ASKPASS_REQUIRE, "never");
	}
	ssh.profiles["one.test"].proxyjump = "first";
	target.password = "changed after preparation";
	(await prepared.connect(signal)).close();
	await assert.rejects(prepared.connect(signal), { message: "认证失败：用户名、密码或私钥不正确（退出码 255）" });
	assert.equal(launches, 2);
});

test("saved-password transfers preserve endpoint on retry but can use a rotated password", async (t) => {
	const peer = remote();
	const ssh = fakeSsh();
	delete ssh.profiles["one.test"].proxyjump;
	let target = { ...host, auth: "password", password: "initial fixture password" };
	const { directory, manager } = await scenario(t, peer, {
		resolveHost: async () => target,
		prepare: async (profile, signal) => ({ fingerprint: (await ssh.plan(profile, signal)).fingerprint, connect: () => {
			if (profile.password !== "rotated fixture password") throw new Error("认证失败");
			return peer.connect(profile);
		} }),
	});
	const source = join(directory, "file");
	await writeFile(source, "transfer payload");
	const upload = await manager.enqueueUpload("a", "/srv", source);
	assert.match((await done(manager, upload.id)).error, /认证失败/);
	target = { ...target, password: "rotated fixture password" };
	const config = ssh.profiles["one.test"];
	config.port = "2022";
	manager.retry(upload.id);
	assert.match((await done(manager, upload.id)).error, /有效路由\/信任配置已更改/);
	config.port = "2222";
	config.proxyjump = "first";
	await assert.rejects(manager.enqueueDownload("a", "/srv/file", join(directory, "copy")), SftpPasswordUnsupportedError);
	manager.retry(upload.id);
	assert.match((await done(manager, upload.id)).error, /仅在不使用代理.*ProxyJump/);
	assert.deepEqual(peer.stats.connections, []);
	delete config.proxyjump;
	manager.retry(upload.id);
	assert.equal((await done(manager, upload.id)).status, "completed");
	const copy = join(directory, "copy");
	const download = await manager.enqueueDownload("a", "/srv/file", copy);
	assert.equal((await done(manager, download.id)).status, "completed");
	assert.equal(await readFile(copy, "utf8"), "transfer payload");
});

test("SFTP lists the login directory across pages, using only verified POSIX names and types", async (t) => {
	const peer = remote();
	const { manager } = await scenario(t, peer);
	peer.aliases.set(".", "/home/user");
	peer.directories.set("/", []);
	peer.directories.set("/home/user", [
		[
			{ name: ".", permissions: 0o040700 }, { name: "..", permissions: 0o040700 },
			{ name: "中文 文件", longname: "d fake directory", permissions: 0o100600, size: 42 },
			{ name: "sym", longname: "d fake directory", permissions: 0o120777 },
			{ name: "pipe", permissions: 0o010600 }, { name: "unknown", longname: "d fake directory" },
		],
		[
			{ name: "bin", permissions: 0o040700 }, { name: ".hidden", permissions: 0o100600 },
			{ name: "huge", permissions: 0o100600, size: 2n ** 63n },
			...["", "../escape", "/root", "a\\b", "a\0b", "a\nb", Buffer.from([0xff])].map((name) => ({ name, permissions: 0o040700 })),
		],
	]);
	assert.deepEqual(await manager.listDir("a"), { path: "/", parent: null, entries: [] });
	const home = await manager.listDir("a", ".");
	assert.equal(home.path, "/home/user");
	assert.equal(home.parent, "/home");
	assert.equal(home.entries[0].name, "bin");
	assert.deepEqual(home.entries.map(({ name }) => name).sort(), [".hidden", "bin", "huge", "中文 文件"]);
	assert.deepEqual(home.entries.find(({ name }) => name === "中文 文件"), { name: "中文 文件", type: "file", path: "/home/user/中文 文件", size: 42, ignored: false });
	assert.equal(home.entries.find(({ name }) => name === "huge").size, undefined);
	assert.deepEqual(await manager.listDir("a", "//home/./user/"), home);
	assert.deepEqual(peer.stats.closedDirs, peer.stats.openedDirs);
	assert.equal(peer.stats.live, 0);
});

test("invalid paths never connect; symlink targets, ancestors and changes during listing are rejected", async (t) => {
	const peer = remote({ hook: ({ type, path }) => {
		if (type === P.READDIR && path === "/race") peer.aliases.set("/race", "/elsewhere");
	} });
	const { manager } = await scenario(t, peer);
	for (const path of [null, "", "relative", "/dir/../other", "/a\\b", "/bad\0path", "/bad\npath", "/bad\ud800", `/${"界".repeat(1400)}`]) {
		await assert.rejects(manager.listDir("a", path), /无效的服务器/);
	}
	assert.deepEqual(peer.stats.connections, []);
	peer.files.set("/link", { data: Buffer.alloc(0), permissions: 0o120777 });
	peer.aliases.set("/ancestor/dir", "/real/dir");
	peer.directories.set("/race", []);
	await assert.rejects(manager.listDir("a", "/link"), /符号链接/);
	await assert.rejects(manager.listDir("a", "/ancestor/dir"), /符号链接/);
	await assert.rejects(manager.listDir("a", "/race"), /符号链接/);
	assert.deepEqual(peer.stats.openedDirs, ["/race"]);
	assert.deepEqual(peer.stats.closedDirs, ["/race"]);
	assert.equal(peer.stats.live, 0);
});

test("malformed, duplicate and oversized directory responses fail without returning partial entries", async (t) => {
	const peer = remote({ hook: ({ type, path, ok }) => {
		if (type === P.READDIR && path === "/denied") { ok(3, "denied"); return true; }
	} });
	const { manager } = await scenario(t, peer);
	const ordinary = (n) => ({ name: String(n), permissions: 0o100600 });
	const deepPath = `/${Array(16).fill("x".repeat(240)).join("/")}`;
	const cases = [
		["/bad-count", [u32(0xffffffff)], /条目数无效/],
		["/no-progress", [[]], /条目数无效/],
		["/trailing-data", [Buffer.concat([u32(1), ...nameItem(ordinary(1)), Buffer.from([0])])], /未预期的数据/],
		["/duplicate", [[ordinary(1)], [{ name: "1", permissions: 0o120777 }]], /重复名称/],
		["/too-many-packets", Array.from({ length: 300 }, (_, i) => [ordinary(i)]), /浏览上限/],
		["/too-many-entries", Array.from({ length: 51 }, (_, page) => Array.from({ length: 100 }, (_, i) => ordinary(page * 100 + i))), /浏览上限/],
		["/too-many-bytes", Array.from({ length: 18 }, (_, i) => [{ ...ordinary(i), longname: "x".repeat(240 * 1024) }]), /浏览上限/],
		[deepPath, [Array.from({ length: 600 }, (_, i) => ordinary(i))], /浏览上限/],
		["/denied", [], /SFTP 3：denied/],
	];
	for (const [path, pages, expected] of cases) {
		peer.directories.set(path, pages);
		await assert.rejects(manager.listDir("a", path), expected);
	}
	assert.deepEqual(peer.stats.closedDirs, cases.map(([path]) => path));
	assert.equal(peer.stats.live, 0);
});

test("directory sessions have independent bounded concurrency and are aborted on disposal", { timeout: 2_000 }, async (t) => {
	const gate = latch();
	const started = latch();
	let reads = 0;
	const peer = remote({ hook: async ({ type, path }) => {
		if (type !== P.READDIR || path !== "/held") return;
		if (++reads === 2) started.release();
		await gate.promise;
		return true;
	} });
	peer.directories.set("/held", []);
	peer.directories.set("/", []);
	const { manager } = await scenario(t, peer, { concurrency: 1 });
	const a = manager.listDir("a", "/held");
	const b = manager.listDir("a", "/held");
	const pending = [assert.rejects(a, /目录读取已取消/), assert.rejects(b, /目录读取已取消/)];
	try {
		await started.promise;
		await assert.rejects(manager.listDir("a"), /目录读取繁忙/);
		assert.equal(peer.stats.peak, 2);
		assert.equal(peer.stats.connections.length, 2);
		await manager.dispose();
		await Promise.all(pending);
		assert.equal(peer.stats.live, 0);
		await assert.rejects(manager.listDir("a"), /SFTP 已关闭/);
	} finally { gate.release(); }
});

test("cancelHost stops its queued, running, admitting and browsing work without affecting another host", { timeout: 2_000 }, async (t) => {
	const transfer = latch(), listing = latch(), admitting = latch();
	let writing = false, reading = false, holdAdmission = false;
	const peer = remote({ hook: async ({ type, path }) => {
		if (type === P.WRITE && !writing) { writing = true; await transfer.promise; }
		if (type === P.READDIR && path === "/held") { reading = true; await listing.promise; return true; }
	} });
	peer.directories.set("/held", []);
	peer.directories.set("/", []);
	const { directory, manager } = await scenario(t, peer, {
		concurrency: 1,
		resolveHost: async (id) => ({ ...host, id, host: `${id}.test` }),
		prepare: async (profile, signal) => {
			if (holdAdmission && profile.id === "a") {
				admitting.release();
				await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
			}
			return { fingerprint: profile.host, connect: () => peer.connect(profile) };
		},
	});
	const source = join(directory, "file.bin");
	await writeFile(source, "payload");
	const a = await manager.enqueueUpload("a", "/active", source);
	const queued = await manager.enqueueUpload("a", "/queued", source);
	const other = await manager.enqueueUpload("b", "/other", source);
	const dir = assert.rejects(manager.listDir("a", "/held"), /目录读取已取消/);
	try {
		await findJob(manager, a.id, () => writing && reading);
		holdAdmission = true;
		const pending = assert.rejects(manager.enqueueUpload("a", "/pending", source), /入队已取消/);
		await admitting.promise;
		const removed = manager.cancelHost("a");
		assert.equal(manager.list().find(({ id }) => id === a.id).status, "cancelling");
		assert.equal(manager.list().find(({ id }) => id === queued.id).status, "cancelled");
		transfer.release();
		await Promise.all([removed, dir, pending]);
		assert.equal((await done(manager, a.id)).bytesTransferred, 0);
		assert.equal((await done(manager, a.id)).status, "cancelled");
		assert.equal((await done(manager, other.id)).status, "completed");
		assert.deepEqual(await manager.listDir("b"), { path: "/", parent: null, entries: [] });
		assert.deepEqual([...peer.files.keys()], ["/other/file.bin"]);
		assert.throws(() => manager.retry(queued.id), /主机已删除/);
		await assert.rejects(manager.listDir("a"), /主机已删除/);
	} finally { transfer.release(); listing.release(); }
});

test("directory browsing propagates password proxy rejection, identity checks and transport errors", async (t) => {
	let config = { ...host, auth: "password", password: "fixture password" };
	const ssh = fakeSsh();
	const keyChanged = new Error("FLOWORK_HOST_KEY_CHANGED:a\nMismatch");
	const noSubsystem = new SftpSubsystemUnavailableError();
	let failure = keyChanged;
	let connections = 0;
	const { manager } = await scenario(t, remote(), {
		resolveHost: async () => config,
		prepare: async (profile, signal) => ({ fingerprint: (await ssh.plan(profile, signal)).fingerprint, connect: async () => { connections++; throw failure; } }),
	});
	await assert.rejects(manager.listDir("a"), SftpPasswordUnsupportedError);
	config = { ...host, id: "b" };
	await assert.rejects(manager.listDir("a"), /主机身份不匹配/);
	assert.equal(connections, 0);
	delete ssh.profiles["one.test"].proxyjump;
	config = { ...host, auth: "password", password: "fixture password" };
	await assert.rejects(manager.listDir("a"), (error) => error === keyChanged);
	failure = noSubsystem;
	await assert.rejects(manager.listDir("a"), (error) => error === noSubsystem);
	assert.equal(connections, 2);
});

test("invalid frame size and mismatched request ID close the wire client", async () => {
	for (const badFrame of [u32(0), u32(1024 * 1024), null]) {
		const input = new PassThrough();
		const output = new PassThrough();
		const client = new SftpClient(input, output, () => { input.destroy(); output.destroy(); }, 400);
		input.once("data", () => {
			output.write(badFrame ?? Buffer.concat([u32(5), Buffer.from([P.VERSION]), u32(3)]));
		});
		if (badFrame) await assert.rejects(client.init(), /响应长度无效/);
		else {
			await client.init();
			input.once("data", () => output.write(Buffer.concat([u32(5), Buffer.from([P.ATTRS]), u32(123)])));
			await assert.rejects(client.lstat("/wrong"), /请求 ID 不匹配/);
		}
		assert.equal(client.alive, false);
	}
});
