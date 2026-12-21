/** 局域网远程访问：HTTP 静态页、一次性配对、WS 会话命令、审批转发与设备解除。 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import WebSocket from "ws";
import { connect, startIsolatedBackend } from "./lib/isolated-backend.mjs";
import { startMockOpenAI } from "./lib/mock-openai.mjs";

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

const mock = await startMockOpenAI([
	{ text: "远程回复完成" },
	{ toolCalls: [{ name: "write", arguments: { path: "blocked-remote.txt", content: "x" } }] }, { text: "不应执行" },
]);
let backend, client, ws;
try {
	backend = await startIsolatedBackend({ label: "remote-access" });
	const project = join(backend.root, "project");
	mkdirSync(project);
	writeFileSync(join(project, "hello.txt"), "hello remote\n");
	const agent = process.env.FLOWORK_PI_AGENT_DIR;
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { mock: {
		baseUrl: mock.url, api: "openai-completions", apiKey: "offline-mock-only",
		models: [{ id: "mock-1", contextWindow: 32000, maxTokens: 2000 }],
	} } }));
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "mock", defaultModel: "mock-1", packages: [], skills: [], prompts: [], extensions: [] }));
	client = await connect(await backend.waitReady());
	const added = await client.call("projects.add", { paths: [project] });
	const projectId = added.added[0].id;
	const port = await freePort();
	let state = await client.call("remote.enable", { enabled: true, port });
	assert.equal(state.enabled, true);
	assert.equal(state.port, port);
	assert.ok(state.pairing?.code && state.pairing.password);
	assert.ok((state.pairing.qrDataUrl ?? "").startsWith("data:image/png;base64,"));
	const base = `http://127.0.0.1:${port}`;
	const index = await fetch(`${base}/`);
	assert.equal(index.status, 200);
	assert.match(await index.text(), /FloWork 远程/);
	assert.match(index.headers.get("content-security-policy") ?? "", /default-src 'self'/);
	const appJs = await fetch(`${base}/app.js`);
	assert.equal(appJs.status, 200);
	assert.match(await appJs.text(), /pairByRequest/);
	const manifest = await fetch(`${base}/manifest.webmanifest`);
	assert.equal(manifest.status, 200);
	assert.equal((await fetch(`${base}/sw.js`)).status, 200);
	assert.equal((await fetch(`${base}/../package.json`)).status, 404);
	const wrong = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: "00000000", password: "000000", name: "手机" }) });
	assert.equal(wrong.status, 401);
	const pair = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: state.pairing.code, password: state.pairing.password, name: "测试手机" }) });
	assert.equal(pair.status, 200);
	const paired = await pair.json();
	assert.ok(paired.token);
	const reuse = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: state.pairing.code, password: state.pairing.password, name: "第二台" }) });
	assert.equal(reuse.status, 401);
	state = await client.call("remote.status");
	assert.equal(state.devices.length, 1);
	assert.equal(state.devices[0].name, "测试手机");
	assert.notEqual(state.pairing.code, paired.code);

	ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(paired.token)}`);
	await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
	const pushes = [];
	ws.on("message", (raw) => { try { const data = JSON.parse(raw.toString()); if (data.push) pushes.push(data.push); } catch { /* ignore */ } });
	let seq = 0;
	const pending = new Map();
	ws.on("message", (raw) => {
		try {
			const data = JSON.parse(raw.toString());
			if (data.id !== undefined && pending.has(String(data.id))) {
				const item = pending.get(String(data.id)); pending.delete(String(data.id));
				data.ok ? item.resolve(data.result) : item.reject(new Error(data.error));
			}
		} catch { /* ignore */ }
	});
	const rpc = (method, params) => new Promise((resolve, reject) => {
		const id = String(++seq);
		pending.set(id, { resolve, reject });
		ws.send(JSON.stringify({ id, method, params }));
		setTimeout(() => { if (pending.delete(id)) reject(new Error(`RPC 超时：${method}`)); }, 15_000);
	});
	const hello = await rpc("hello");
	assert.equal(hello.device.name, "测试手机");
	const projects = await rpc("projects.list");
	assert.equal(projects[0].id, projectId);
	const opened = await rpc("session.open", { cwd: project });
	const handleId = opened.handleId;
	const commands = await rpc("session.command", { handleId, command: { type: "get_commands" } });
	assert.ok(Array.isArray(commands));
	await rpc("session.command", { handleId, command: { type: "prompt", message: "你好，远程" } });
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline && !pushes.some((push) => push.type === "session_event" && push.event?.type === "agent_settled")) await new Promise((resolve) => setTimeout(resolve, 80));
	assert.ok(pushes.some((push) => push.type === "session_event" && push.event?.type === "message_end"));
	const messages = await rpc("session.command", { handleId, command: { type: "get_messages" } });
	assert.match(JSON.stringify(messages), /远程回复完成/);
	const listed = await rpc("sessions.list");
	assert.ok(listed.some((session) => session.handleId === handleId && session.projectId === projectId));
	const fileList = await rpc("files.list", { cwd: project });
	assert.ok(fileList.entries.some((entry) => entry.name === "hello.txt"));
	const filePreview = await rpc("files.read", { cwd: project, path: "hello.txt" });
	assert.match(filePreview.text, /hello remote/);
	const downloaded = await rpc("files.download", { cwd: project, path: "hello.txt" });
	assert.equal(Buffer.from(downloaded.dataBase64, "base64").toString("utf8"), "hello remote\n");
	await rpc("files.upload", { cwd: project, path: "uploaded.txt", dataBase64: Buffer.from("uploaded from phone").toString("base64") });
	assert.equal(readFileSync(join(project, "uploaded.txt"), "utf8"), "uploaded from phone");
	await assert.rejects(rpc("files.read", { cwd: project, path: "../outside.txt" }), /工作区/);
	await assert.rejects(rpc("files.list", { cwd: backend.root }), /可访问范围/);
	// 远程会话的命令审批请求会经 WS 推送，由手机明确回答；不会自动批准。
	await rpc("session.command", { handleId, command: { type: "prompt", message: "请写文件" } });
	const approvalDeadline = Date.now() + 15_000;
	let approval = null;
	while (Date.now() < approvalDeadline && !approval) {
		approval = pushes.find((push) => push.type === "session_event" && push.event?.type === "approval_request")?.event ?? null;
		if (!approval) await new Promise((resolve) => setTimeout(resolve, 80));
	}
	assert.ok(approval?.toolCallId, "未收到远程审批事件");
	await rpc("session.command", { handleId, command: { type: "respond_approval", toolCallId: approval.toolCallId, decision: "deny" } });
	await assert.rejects(rpc("session.command", { handleId, command: { type: "new_session" } }), /不允许/);
	await assert.rejects(rpc("session.open", { cwd: backend.root }), /不在可访问范围/);

	const closed = new Promise((resolve) => ws.once("close", resolve));
	state = await client.call("remote.device.remove", { id: state.devices[0].id });
	assert.equal(state.devices.length, 0);
	await closed;
	await new Promise((resolve) => setTimeout(resolve, 100));
	state = await client.call("remote.enable", { enabled: false });
	assert.equal(state.enabled, false);
	await assert.rejects(fetch(`${base}/api/ping`));
	console.log("✓ 远程访问：PWA 静态页与 CSP、一次性配对、WS 会话收发、审批转发、范围校验、解除设备与关闭服务");
} finally {
	try { ws?.close(); } catch { /* ignore */ }
	await client?.close().catch(() => undefined);
	await backend?.stop();
	await mock.close();
}
