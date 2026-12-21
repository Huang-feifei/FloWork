#!/usr/bin/env node
/**
 * FloWork 自托管远程中继（最小可用实现）。
 *
 * 部署：把 relay/ 与 resources/remote-pwa/ 放到同一父目录，配置 TLS 证书或放在 Caddy/Nginx HTTPS 反代后运行：
 *   RELAY_PORT=8787 RELAY_TLS_CERT=/path/cert.pem RELAY_TLS_KEY=/path/key.pem node relay/server.mjs
 *
 * 中继只做反向转发：桌面端通过 /relay-host 主动连出，手机通过同一域名加载 PWA 并通过 /api/* 与 /ws 访问桌面。
 * 支持应用层端到端加密：通过 HTTPS 打开的 PWA 与桌面端使用设备密钥加密 WS 消息与配对响应，中继只转发密文。请使用可信 HTTPS（或本地测试）部署。
 */
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
const staticDir = process.env.RELAY_PWA_DIR || resolve(here, "../resources/remote-pwa");
const port = Number(process.env.RELAY_PORT || 8787);
const host = process.env.RELAY_HOST || "0.0.0.0";
const certPath = process.env.RELAY_TLS_CERT;
const keyPath = process.env.RELAY_TLS_KEY;
const MAX_BODY = 32 * 1024;
const MAX_GUESTS = 100;
const ROOM_RE = /^[A-Za-z0-9_-]{8,80}$/;

const rooms = new Map();
let totalGuests = 0;

const STATIC = {
	"/": ["index.html", "text/html; charset=utf-8"],
	"/index.html": ["index.html", "text/html; charset=utf-8"],
	"/e2e.js": ["e2e.js", "text/javascript; charset=utf-8"],
	"/app.js": ["app.js", "text/javascript; charset=utf-8"],
	"/style.css": ["style.css", "text/css; charset=utf-8"],
	"/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json; charset=utf-8"],
	"/sw.js": ["sw.js", "text/javascript; charset=utf-8"],
};
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'";

function json(res, status, body) {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
	res.end(JSON.stringify(body));
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > MAX_BODY) { reject(new Error("请求体过大")); req.destroy(); return; }
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

function hostReady(room) {
	return room?.host && room.host.readyState === 1;
}

async function handleHttp(req, res) {
	const method = req.method || "GET";
	let url;
	try { url = new URL(req.url || "/", "http://localhost"); } catch { json(res, 400, { error: "bad request" }); return; }
	if (method === "GET" && url.pathname === "/health") { json(res, 200, { ok: true, service: "flowork-relay", rooms: [...rooms.values()].filter((room) => hostReady(room)).length }); return; }
	if (method === "GET") {
		const file = STATIC[url.pathname];
		if (!file) { json(res, 404, { error: "Not found" }); return; }
		try {
			const data = await readFile(join(staticDir, file[0]));
			res.writeHead(200, {
				"Content-Type": file[1], "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
				...(file[1].startsWith("text/html") ? { "Content-Security-Policy": CSP } : {}),
			});
			res.end(data);
		} catch { json(res, 404, { error: "Not found" }); }
		return;
	}
	if ((method === "POST" || method === "GET") && url.pathname.startsWith("/api/")) {
		const roomId = url.searchParams.get("room") || "";
		const room = rooms.get(roomId);
		if (!ROOM_RE.test(roomId)) { json(res, 400, { error: "缺少有效的中继房间标识。" }); return; }
		if (!room || !hostReady(room)) { json(res, 502, { error: "电脑不在线，请确认 FloWork 正在运行并已连接中继。" }); return; }
		let body = Buffer.alloc(0);
		if (method === "POST") {
			try { body = await readBody(req); } catch (error) { json(res, 413, { error: error.message }); return; }
		}
		const forwarded = new URL(url.toString());
		forwarded.searchParams.delete("room");
		const id = randomUUID();
		const response = new Promise((resolve) => {
			const timer = setTimeout(() => { room.pending.delete(id); resolve({ status: 504, headers: { "content-type": "application/json" }, bodyBase64: Buffer.from(JSON.stringify({ error: "电脑响应超时" })).toString("base64") }); }, 20_000);
			room.pending.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); } });
		});
		res.on("close", () => { if (!res.writableEnded) room.pending.delete(id); });
		try {
			room.host.send(JSON.stringify({
				type: "http_request", id, method, path: `${forwarded.pathname}${forwarded.search}`,
				headers: { "content-type": req.headers["content-type"] || "application/json" },
				bodyBase64: body.length ? body.toString("base64") : "",
			}));
		} catch {
			room.pending.delete(id);
			json(res, 502, { error: "电脑连接已断开。" });
			return;
		}
		const result = await response;
		if (res.writableEnded) return;
		let payload = Buffer.from("", "base64");
		try { payload = Buffer.from(result.bodyBase64 || "", "base64"); } catch { /* ignore */ }
		res.writeHead(result.status || 502, { "Content-Type": result.headers?.["content-type"] || "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
		res.end(payload);
		return;
	}
	json(res, 405, { error: "Method not allowed" });
}

const server = certPath && keyPath
	? createHttpsServer({ cert: await readFile(certPath), key: await readFile(keyPath) }, (req, res) => { void handleHttp(req, res).catch((error) => json(res, 500, { error: error.message })); })
	: createHttpServer((req, res) => { void handleHttp(req, res).catch((error) => json(res, 500, { error: error.message })); });

const wss = new WebSocketServer({ noServer: true, maxPayload: 20 * 1024 * 1024 });

function cleanupRoom(roomId, room) {
	if (rooms.get(roomId) !== room) return;
	rooms.delete(roomId);
	for (const pending of room.pending.values()) pending.resolve({ status: 502, headers: { "content-type": "application/json" }, bodyBase64: Buffer.from(JSON.stringify({ error: "电脑连接已断开" })).toString("base64") });
	room.pending.clear();
	for (const guest of room.guests.values()) { totalGuests = Math.max(0, totalGuests - 1); try { guest.ws.close(4000, "host offline"); } catch { /* ignore */ } }
	room.guests.clear();
}

function attachHost(ws, roomId, secret) {
	const existing = rooms.get(roomId);
	if (existing?.host && existing.host.readyState === 1) {
		if (existing.secret !== secret) { try { ws.send(JSON.stringify({ type: "host_rejected", error: "房间密钥不匹配，可能已有另一台电脑占用该房间。" })); } catch { /* ignore */ } ws.close(4409, "room conflict"); return; }
		try { existing.host.close(4001, "replaced"); } catch { /* ignore */ }
		cleanupRoom(roomId, existing);
	}
	const room = { host: ws, secret, pending: new Map(), guests: new Map() };
	rooms.set(roomId, room);
	ws.on("message", (raw) => {
		if (rooms.get(roomId) !== room) return;
		let message;
		try { message = JSON.parse(typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw)); } catch { return; }
		if (!message || typeof message !== "object") return;
		if (message.type === "http_response") {
			const pending = room.pending.get(message.id);
			if (pending) { room.pending.delete(message.id); pending.resolve(message); }
		} else if (message.type === "ws_frame" || message.type === "ws_close") {
			const guest = room.guests.get(message.guestId);
			if (!guest) return;
			try {
				if (message.type === "ws_close") { room.guests.delete(message.guestId); totalGuests = Math.max(0, totalGuests - 1); guest.ws.close(Number(message.code) || 1000, typeof message.reason === "string" ? message.reason.slice(0, 120) : ""); }
				else if (guest.ws.readyState === 1) guest.ws.send(String(message.data ?? ""));
			} catch { /* ignore */ }
		}
	});
	ws.on("close", () => cleanupRoom(roomId, room));
	ws.on("error", () => undefined);
}

function attachGuest(ws, roomId, token) {
	const room = rooms.get(roomId);
	if (!room || !hostReady(room)) { try { ws.close(4404, "desktop offline"); } catch { /* ignore */ } return; }
	if (totalGuests >= MAX_GUESTS) { try { ws.close(4429, "too many guests"); } catch { /* ignore */ } return; }
	const guestId = randomUUID();
	room.guests.set(guestId, { ws });
	totalGuests += 1;
	const path = `/ws?token=${encodeURIComponent(token)}`;
	try { room.host.send(JSON.stringify({ type: "ws_open", guestId, path })); } catch { try { ws.close(1011, "host unavailable"); } catch { /* ignore */ } return; }
	ws.on("message", (raw) => {
		if (rooms.get(roomId) !== room || room.guests.get(guestId)?.ws !== ws) return;
		const data = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
		try { if (hostReady(room)) room.host.send(JSON.stringify({ type: "ws_frame", guestId, data })); } catch { /* ignore */ }
	});
	const cleanup = () => {
		if (room.guests.get(guestId)?.ws !== ws) return;
		room.guests.delete(guestId);
		totalGuests = Math.max(0, totalGuests - 1);
		try { if (hostReady(room)) room.host.send(JSON.stringify({ type: "ws_close", guestId })); } catch { /* ignore */ }
	};
	ws.on("close", cleanup);
	ws.on("error", cleanup);
}

server.on("upgrade", (req, socket, head) => {
	let url;
	try { url = new URL(req.url || "/", "http://localhost"); } catch { socket.destroy(); return; }
	if (url.pathname === "/relay-host") {
		const roomId = url.searchParams.get("room") || "";
		const secret = url.searchParams.get("secret") || "";
		if (!ROOM_RE.test(roomId) || !secret || secret.length > 200) { socket.destroy(); return; }
		wss.handleUpgrade(req, socket, head, (ws) => attachHost(ws, roomId, secret));
		return;
	}
	if (url.pathname === "/ws") {
		const roomId = url.searchParams.get("room") || "";
		const token = url.searchParams.get("token") || "";
		if (!ROOM_RE.test(roomId) || !token) { socket.destroy(); return; }
		wss.handleUpgrade(req, socket, head, (ws) => attachGuest(ws, roomId, token));
		return;
	}
	socket.destroy();
});

server.on("error", (error) => {
	console.error(`[flowork-relay] 服务错误：${error.message}`);
});
server.listen(port, host, () => {
	console.log(`[flowork-relay] listening on ${certPath && keyPath ? "https" : "http"}://${host}:${port} (static: ${staticDir})`);
});

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { wss.close(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); });
