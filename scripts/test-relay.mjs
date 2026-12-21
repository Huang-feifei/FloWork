/** 自托管中继：桌面主动连出、手机通过中继配对、WS 会话、桌面帧与输入转发、离线提示。 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import WebSocket from "ws";

function freePort() {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => resolve(port));
		});
	});
}

const root = process.cwd();
const temp = mkdtempSync(join(tmpdir(), "flowork-relay-test-"));
process.env.FLOWORK_DATA_DIR = join(temp, "data");
const bundle = join(root, "out", "test-remote-access-relay.mjs");
await build({ entryPoints: [join(root, "src/core/remote-access.ts")], bundle: true, platform: "node", format: "esm", external: ["ws", "qrcode"], alias: { "@shared": join(root, "src/shared") }, outfile: bundle });
const { RemoteAccessManager } = await import(`file:///${bundle.replaceAll("\\", "/")}?t=${Date.now()}`);
const relayPort = await freePort();
const relay = spawn(process.execPath, [join(root, "relay/server.mjs")], {
	env: { ...process.env, RELAY_PORT: String(relayPort), RELAY_HOST: "127.0.0.1" },
	stdio: ["ignore", "pipe", "pipe"],
});
let manager, ws, ws2, ws3;
try {
	for (let i = 0; i < 80; i++) {
		try {
			const response = await fetch(`http://127.0.0.1:${relayPort}/health`);
			if (response.ok) break;
		} catch { /* waiting */ }
		await new Promise((resolve) => setTimeout(resolve, 100));
		if (i === 79) throw new Error("中继服务未启动");
	}
	const relayBase = `http://127.0.0.1:${relayPort}`;
	const index = await fetch(`${relayBase}/`);
	assert.equal(index.status, 200);
	assert.match(await index.text(), /FloWork 远程/);
	assert.equal((await fetch(`${relayBase}/app.js`)).status, 200);

	const injected = [];
	const host = {
		version: "relay-test",
		staticDir: join(root, "resources/remote-pwa"),
		projects: async () => [{ id: "p1", name: "测试项目", path: temp }],
		openSessions: async () => [],
		dispatch: async (method, params) => {
			if (method === "session.send") return { echoed: params.handleId };
			if (method === "service.send") return [{ path: join(temp, "s.json"), name: "历史会话", messageCount: 2, modified: Date.now() }];
			throw new Error(`unexpected dispatch: ${method}`);
		},
		push: () => () => undefined,
		releaseClient: async () => undefined,
		changed: () => undefined,
		desktopSupported: true,
		captureScreen: async () => ({ dataBase64: Buffer.from("relay-frame").toString("base64"), mimeType: "image/jpeg", width: 80, height: 50, screenBounds: { x: 0, y: 0, width: 800, height: 500 } }),
		injectInput: async (event) => { injected.push(event); },
	};
	manager = new RemoteAccessManager(host);
	const localPort = await freePort();
	let state = await manager.enable(true, localPort);
	state = await manager.configureRelay(true, relayBase);
	assert.equal(state.relayEnabled, true);
	assert.equal(state.relayUrl, relayBase);
	for (let i = 0; i < 80 && !state.relayConnected; i++) {
		await new Promise((resolve) => setTimeout(resolve, 60));
		state = await manager.status();
	}
	assert.equal(state.relayConnected, true, state.relayError || "未连接中继");
	assert.equal(state.relayRoom.length >= 8, true);
	const room = state.relayRoom;
	const pairing = state.pairing;
	assert.match(pairing.relayPairingUrl || "", new RegExp(`^${relayBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/#room=${room}&pair=`));
	assert.ok((pairing.qrDataUrl ?? "").startsWith("data:image/png;base64,"));
	assert.ok((pairing.relayQrDataUrl ?? "").startsWith("data:image/png;base64,"));
	assert.equal((await fetch(`${relayBase}/other`, { method: "POST" })).status, 405);
	const pair = await fetch(`${relayBase}/api/pair?room=${room}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: pairing.code, password: pairing.password, name: "中继手机" }) });
	assert.equal(pair.status, 200);
	const paired = await pair.json();
	assert.ok(paired.token);

	ws = new WebSocket(`ws://127.0.0.1:${relayPort}/ws?room=${room}&token=${encodeURIComponent(paired.token)}`);
	await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
	const pushes = [];
	const pending = new Map();
	let seq = 0;
	ws.on("message", (raw) => {
		try {
			const data = JSON.parse(raw.toString());
			if (data.push) { pushes.push(data.push); return; }
			if (data.id !== undefined && pending.has(String(data.id))) {
				const item = pending.get(String(data.id)); pending.delete(String(data.id));
				data.ok ? item.resolve(data.result) : item.reject(new Error(data.error));
			}
		} catch { /* ignore */ }
	});
	const rpc = (method, params) => new Promise((resolve, reject) => {
		const id = String(++seq); pending.set(id, { resolve, reject });
		ws.send(JSON.stringify({ id, method, params }));
		setTimeout(() => { if (pending.delete(id)) reject(new Error(`RPC 超时：${method}`)); }, 10_000);
	});
	const waitPush = async (predicate, message) => {
		for (let i = 0; i < 150; i++) {
			const found = pushes.find(predicate);
			if (found) return found;
			await new Promise((resolve) => setTimeout(resolve, 40));
		}
		throw new Error(message);
	};
	const hello = await rpc("hello");
	assert.equal(hello.device.name, "中继手机");
	assert.equal(hello.desktopSupported, true);
	const projects = await rpc("projects.list");
	assert.equal(projects[0].id, "p1");
	const history = await rpc("sessions.history", { cwd: temp });
	assert.equal(history[0].name, "历史会话");
	const commanded = await rpc("session.command", { handleId: "h1", command: { type: "abort" } });
	assert.deepEqual(commanded, { echoed: "h1" });
	assert.equal((await fetch(`${relayBase}/health`)).status, 200);
	state = await manager.status();
	await manager.updateDevice(state.devices[0].id, { allowDesktop: true });
	await waitPush((push) => push.type === "device_changed" && push.device.allowDesktop === true, "中继未转发设备授权");
	await rpc("desktop.start");
	const frame = await waitPush((push) => push.type === "desktop_frame", "中继未转发桌面帧");
	assert.equal(frame.frame.dataBase64, Buffer.from("relay-frame").toString("base64"));
	await rpc("desktop.input", { event: { type: "text", text: "relay text" } });
	assert.deepEqual(injected, [{ type: "text", text: "relay text" }]);
	await rpc("desktop.stop");

	// E2E: encrypted pairing + encrypted WS frames; relay only sees ciphertext/envelopes.
	await import(pathToFileURL(join(root, "resources/remote-pwa/e2e.js")).href);
	const Crypto = globalThis.FloworkRemoteCrypto;
	assert.ok(Crypto?.derivePairKey && Crypto.isAvailable(), "WebCrypto E2E 模块不可用");
	state = await manager.refreshPairing();
	const relayPairUrl = new URL(state.pairing.relayPairingUrl || "");
	assert.ok(relayPairUrl.hash.startsWith("#"));
	const relayHash = new URLSearchParams(relayPairUrl.hash.slice(1));
	assert.equal(relayHash.get("room"), room);
	const inviteToken = relayHash.get("pair") || "";
	assert.ok(inviteToken);
	const tokenKey = await Crypto.derivePairKey({ token: inviteToken });
	const sealedTokenReq = await Crypto.encryptPairing(tokenKey, { token: inviteToken, name: "E2E 手机" });
	const tokenResp = await fetch(`${relayBase}/api/pair-token?room=${room}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sealedTokenReq) });
	assert.equal(tokenResp.status, 200);
	const tokenRaw = await tokenResp.text();
	assert.ok(!tokenRaw.includes(inviteToken) && !tokenRaw.includes("e2eKey") && !tokenRaw.includes(`"token"`), "配对响应应只包含密文");
	const tokenBox = JSON.parse(tokenRaw);
	assert.equal(tokenBox.enc, "v1");
	const e2ePaired = await Crypto.decryptPairing(tokenKey, tokenBox.box);
	assert.equal(e2ePaired.device.name, "E2E 手机");
	assert.ok(e2ePaired.token && e2ePaired.e2eKey);
	ws2 = new WebSocket(`ws://127.0.0.1:${relayPort}/ws?room=${room}&token=${encodeURIComponent(e2ePaired.token)}`);
	await new Promise((resolve, reject) => { ws2.once("open", resolve); ws2.once("error", reject); });
	const rawReceived = [];
	const rawSent = [];
	const queue = [];
	const waiters = [];
	let secureActive = false;
	let channel = null;
	let e2eInbox = Promise.resolve();
	const deliver = (msg) => {
		const index = waiters.findIndex((item) => item.predicate(msg));
		if (index >= 0) { const item = waiters.splice(index, 1)[0]; clearTimeout(item.timer); item.resolve(msg); }
		else queue.push(msg);
	};
	ws2.on("message", (raw) => {
		const text = raw.toString();
		rawReceived.push(text);
		e2eInbox = e2eInbox.then(async () => {
			let msg = JSON.parse(text);
			if (!secureActive && msg?.type === "e2e_ready") secureActive = true;
			if (secureActive && msg?.type === "e2e") msg = await channel.open(msg);
			deliver(msg);
		}).catch((error) => console.error("E2E test inbox", error));
	});
	const waitE2e = (predicate, message) => {
		const index = queue.findIndex(predicate);
		if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
		return new Promise((resolve, reject) => {
			const waiter = { predicate, timer: undefined, resolve };
			waiter.timer = setTimeout(() => { const at = waiters.indexOf(waiter); if (at >= 0) waiters.splice(at, 1); reject(new Error(message)); }, 10_000);
			waiters.push(waiter);
		});
	};
	const e2eSendRaw = (msg) => { const text = JSON.stringify(msg); rawSent.push(text); ws2.send(text); };
	const handshake = await Crypto.createHandshake(e2ePaired.e2eKey);
	e2eSendRaw({ type: "e2e_hello", client: handshake.client });
	const challenge = await waitE2e((msg) => msg?.type === "e2e_challenge", "未收到 E2E challenge");
	const accepted = await Crypto.acceptChallenge(handshake, challenge.server, challenge.proof);
	channel = accepted.channel;
	secureActive = false;
	e2eSendRaw({ type: "e2e_auth", proof: accepted.authProof });
	await waitE2e((msg) => msg?.type === "e2e_ready", "未收到 E2E ready");
	const encryptedReady = await waitE2e((msg) => msg?.push?.type === "remote_ready", "未收到加密 remote_ready");
	assert.equal(encryptedReady.push.app, "relay-test");
	let e2eSeq = 0;
	const rpcE2e = async (method, params) => {
		const id = String(++e2eSeq);
		const replyPromise = waitE2e((msg) => String(msg?.id) === id, `E2E RPC 超时：${method}`);
		const frame = await channel.seal({ id, method, params });
		rawSent.push(JSON.stringify(frame));
		ws2.send(JSON.stringify(frame));
		const reply = await replyPromise;
		if (!reply.ok) throw new Error(reply.error || "E2E RPC 失败");
		return reply.result;
	};
	const helloE2e = await rpcE2e("hello");
	assert.equal(helloE2e.device.name, "E2E 手机");
	const projectsE2e = await rpcE2e("projects.list");
	assert.equal(projectsE2e[0].id, "p1");
	const parsedReceived = rawReceived.map((text) => { try { return JSON.parse(text); } catch { return null; } });
	const readyIndex = parsedReceived.findIndex((msg) => msg?.type === "e2e_ready");
	assert.ok(readyIndex >= 0);
	const afterReady = parsedReceived.slice(readyIndex + 1);
	assert.ok(afterReady.length >= 2, "应收到加密推送与响应");
	assert.ok(afterReady.every((msg) => msg?.type === "e2e" && !JSON.stringify(msg).includes("remote_ready") && !JSON.stringify(msg).includes("projects")), "握手后服务器帧必须是密文");
	const parsedSent = rawSent.map((text) => { try { return JSON.parse(text); } catch { return null; } });
	const encryptedSent = parsedSent.filter((msg) => msg?.type === "e2e");
	assert.ok(encryptedSent.length >= 2);
	assert.ok(encryptedSent.every((msg) => !("method" in msg) && !JSON.stringify(msg).includes("projects.list") && !JSON.stringify(msg).includes(`"hello"`)), "客户端业务消息必须是密文");
	ws3 = new WebSocket(`ws://127.0.0.1:${relayPort}/ws?room=${room}&token=${encodeURIComponent(e2ePaired.token)}`);
	await new Promise((resolve, reject) => { ws3.once("open", resolve); ws3.once("error", reject); });
	const rejected = new Promise((resolve) => ws3.once("close", (code) => resolve(code)));
	ws3.send(JSON.stringify({ id: "plain", method: "hello" }));
	const rejectedCode = await Promise.race([rejected, new Promise((resolve) => setTimeout(() => resolve(-1), 5000))]);
	assert.equal(rejectedCode, 4401, "已启用 E2E 的设备必须拒绝明文握手");
	// Manual code/password pairing encrypted with PBKDF2 as well.
	state = await manager.refreshPairing();
	const codeKey = await Crypto.derivePairKey({ code: state.pairing.code, password: state.pairing.password });
	const sealedCodeReq = await Crypto.encryptPairing(codeKey, { code: state.pairing.code, password: state.pairing.password, name: "E2E 连接码" });
	const codeResp = await fetch(`${relayBase}/api/pair?room=${room}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sealedCodeReq) });
	assert.equal(codeResp.status, 200);
	const codeRaw = await codeResp.text();
	assert.ok(!codeRaw.includes("e2eKey") && !codeRaw.includes(`"token"`));
	const codeBox = JSON.parse(codeRaw);
	const codePaired = await Crypto.decryptPairing(codeKey, codeBox.box);
	assert.equal(codePaired.device.name, "E2E 连接码");
	assert.ok(codePaired.token && codePaired.e2eKey);
	await manager.configureRelay(false, relayBase);
	state = await manager.status();
	assert.equal(state.relayEnabled, false);
	const offline = await fetch(`${relayBase}/api/pair?room=${room}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
	assert.equal(offline.status, 502);
	console.log("✓ 自托管中继：静态 PWA、桌面连出、配对与 WS 隧道、桌面帧/输入转发、E2E 加密配对/握手/帧、明文拒绝与断开后拒绝访问");
} finally {
	try { ws?.close(); } catch { /* ignore */ }
	try { ws2?.close(); } catch { /* ignore */ }
	try { ws3?.close(); } catch { /* ignore */ }
	manager?.dispose();
	relay.kill();
	await new Promise((resolve) => { relay.once("exit", resolve); setTimeout(resolve, 1500).unref(); });
	rmSync(temp, { recursive: true, force: true });
	rmSync(bundle, { force: true });
}
