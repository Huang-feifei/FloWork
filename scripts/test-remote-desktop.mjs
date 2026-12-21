/** 远程桌面核心：设备授权、画面帧推送、输入白名单与授权撤回立即停止。 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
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
const temp = mkdtempSync(join(tmpdir(), "flowork-remote-desktop-"));
process.env.FLOWORK_DATA_DIR = join(temp, "data");
const bundle = join(root, "out", "test-remote-access-core.mjs");
await build({ entryPoints: [join(root, "src/core/remote-access.ts")], bundle: true, platform: "node", format: "esm", external: ["ws", "qrcode"], alias: { "@shared": join(root, "src/shared") }, outfile: bundle });
const { RemoteAccessManager } = await import(`file:///${bundle.replaceAll("\\", "/")}?t=${Date.now()}`);
let manager, ws;
try {
	const injected = [];
	let captures = 0;
	const host = {
		version: "test",
		staticDir: join(root, "resources/remote-pwa"),
		projects: async () => [],
		openSessions: async () => [],
		dispatch: async () => ({}),
		push: () => () => undefined,
		releaseClient: async () => undefined,
		changed: () => undefined,
		desktopSupported: true,
		captureScreen: async () => {
			captures += 1;
			return { dataBase64: Buffer.from("fake-frame").toString("base64"), mimeType: "image/jpeg", width: 100, height: 60, screenBounds: { x: 0, y: 0, width: 1000, height: 600 } };
		},
		injectInput: async (event) => { injected.push(event); },
	};
	manager = new RemoteAccessManager(host);
	const port = await freePort();
	let state = await manager.enable(true, port);
	assert.equal(state.desktopSupported, true);
	const pair = await fetch(`http://127.0.0.1:${port}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: state.pairing.code, password: state.pairing.password, name: "桌面测试" }) });
	const paired = await pair.json();
	assert.ok(paired.token);
	ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(paired.token)}`);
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
		setTimeout(() => { if (pending.delete(id)) reject(new Error(`RPC 超时：${method}`)); }, 8000);
	});
	const waitPush = async (predicate, message) => {
		for (let i = 0; i < 120; i++) {
			const found = pushes.find(predicate);
			if (found) return found;
			await new Promise((resolve) => setTimeout(resolve, 40));
		}
		throw new Error(message);
	};
	const hello = await rpc("hello");
	assert.equal(hello.desktopSupported, true);
	assert.equal(hello.device.allowDesktop, false);
	await assert.rejects(rpc("desktop.start"), /尚未被允许/);
	state = await manager.status();
	await manager.updateDevice(state.devices[0].id, { allowDesktop: true });
	await waitPush((push) => push.type === "device_changed" && push.device.allowDesktop === true, "未推送设备授权变化");
	const started = await rpc("desktop.start");
	assert.deepEqual(started, { started: true });
	const framePush = await waitPush((push) => push.type === "desktop_frame", "未收到远程桌面帧");
	assert.equal(framePush.frame.dataBase64, Buffer.from("fake-frame").toString("base64"));
	assert.equal(framePush.frame.width, 100);
	assert.ok(captures >= 1);
	await rpc("desktop.input", { event: { type: "mouse_click", x: 0.25, y: 0.5, button: "left", count: 1 } });
	await rpc("desktop.input", { event: { type: "wheel", delta: -480 } });
	await rpc("desktop.input", { event: { type: "key", key: "Enter" } });
	await rpc("desktop.input", { event: { type: "text", text: "远程输入" } });
	assert.deepEqual(injected, [
		{ type: "mouse_click", x: 0.25, y: 0.5, button: "left", count: 1 },
		{ type: "wheel", delta: -480 },
		{ type: "key", key: "Enter" },
		{ type: "text", text: "远程输入" },
	]);
	await assert.rejects(rpc("desktop.input", { event: { type: "mouse_move", x: 2, y: 0 } }), /范围/);
	await assert.rejects(rpc("desktop.input", { event: { type: "key", key: "UnknownKey" } }), /不支持/);
	await manager.updateDevice(state.devices[0].id, { allowDesktop: false });
	await waitPush((push) => push.type === "desktop_stopped", "撤回授权后未停止画面");
	await assert.rejects(rpc("desktop.start"), /尚未被允许/);
	await assert.rejects(rpc("desktop.input", { event: { type: "wheel", delta: 1 } }), /尚未被允许/);
	ws.close();
	await manager.removeDevice(state.devices[0].id);
	await manager.enable(false);
	console.log("✓ 远程桌面核心：按设备授权、画面帧、输入校验与转发、撤回授权立即停止");
} finally {
	try { ws?.close(); } catch { /* ignore */ }
	manager?.dispose();
	rmSync(temp, { recursive: true, force: true });
	rmSync(bundle, { force: true });
}
