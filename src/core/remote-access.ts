import { createCipheriv, createDecipheriv, createHash, createHmac, pbkdf2Sync, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, basename } from "node:path";
import { WebSocketServer, WebSocket as WsWebSocket, type WebSocketLike } from "ws";
import QRCode from "qrcode";
import type { RemoteAccessState, RemoteDeviceInfo, RemoteInputEvent, RemotePairingInfo, RemoteScreenFrame } from "@shared/remote";
import type { BackendPush, SessionState } from "@shared/protocol";
import { imageMimeType } from "@shared/image";
import { listWorkspaceDir, readWorkspaceBytes, readWorkspaceFile, readWorkspaceImage, writeWorkspaceBytes } from "./workspace-fs";
import { getFloworkDataDir } from "./paths";

export interface RemoteProjectInfo { id: string; name: string; path: string }
export interface RemoteOpenSession { handleId: string; state: SessionState }
export interface RemoteAccessHost {
	version: string;
	staticDir: string;
	projects(): Promise<RemoteProjectInfo[]>;
	openSessions(): Promise<RemoteOpenSession[]>;
	dispatch(method: string, params: unknown, clientId: string): Promise<unknown>;
	push(listener: (push: BackendPush) => void): () => void;
	releaseClient(clientId: string): Promise<void>;
	changed(): void;
	/** Windows 桌面版注入：屏幕抓取与键鼠输入；其他平台或测试不提供。 */
	desktopSupported?: boolean;
	captureScreen?: () => Promise<RemoteScreenFrame>;
	injectInput?: (event: RemoteInputEvent) => Promise<void>;
}

interface StoredDevice {
	id: string;
	name: string;
	hash: string;
	createdAt: number;
	lastSeenAt?: number;
	allowDesktop: boolean;
	/** 中继端到端加密的设备密钥（base64url 32 字节）；旧设备没有则为明文局域网模式。 */
	e2eKey?: string;
}
interface StoredState {
	enabled: boolean;
	port: number;
	devices: StoredDevice[];
	relayEnabled?: boolean;
	relayUrl?: string;
	relayRoom?: string;
	relaySecret?: string;
}
interface Invite {
	token: string;
	code: string;
	password: string;
	expiresAt: number;
}
interface SocketEntry { deviceId: string; ws: WebSocketLike; send: (payload: unknown) => void }

const DEFAULT_PORT = 47820;
const INVITE_TTL_MS = 10 * 60_000;
const SOCKET_IDLE_RELEASE_MS = 10_000;
const MAX_BODY = 8 * 1024;
const MAX_WS_MESSAGE = 20 * 1024 * 1024;
const E2E_HANDSHAKE_TIMEOUT_MS = 10_000;
const E2E_PBKDF2_ITERATIONS = 120_000;
const PAIR_AAD = Buffer.from("flowork-pair-v1", "utf8");
const PAIR_SALT = Buffer.from("flowork-pair-code-v1", "utf8");
const MAX_REMOTE_FILE_BYTES = 8 * 1024 * 1024;
const REMOTE_KEYS = new Set(["Enter", "Backspace", "Tab", "Escape", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Space"]);
const ALLOWED_COMMANDS = new Set([
	"get_state", "get_messages", "get_tree", "get_commands", "prompt", "abort",
	"respond_approval", "respond_ext_ui", "stop_subagent", "set_model", "set_thinking_level",
]);

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function hashToken(token: string): string {
	return createHash("sha256").update(token, "utf8").digest("hex");
}

function safeEqual(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && timingSafeEqual(left, right);
}
function validE2eKey(value: unknown): value is string {
	if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
	const raw = Buffer.from(value, "base64url");
	return raw.length === 32 && raw.toString("base64url") === value;
}

function pairTokenKey(token: string): Buffer {
	return createHash("sha256").update(["flowork-pair", "token", "v1"].join("-") + ":" + token, "utf8").digest();
}

function pairCodeKey(code: string, password: string): Buffer {
	return pbkdf2Sync(`${code}|${password}`, PAIR_SALT, E2E_PBKDF2_ITERATIONS, 32, "sha256");
}

function sealJsonBox(key: Buffer, value: unknown): string {
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(PAIR_AAD);
	const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
	return Buffer.concat([nonce, body, cipher.getAuthTag()]).toString("base64url");
}

function openJsonBox(key: Buffer, box: unknown): Record<string, unknown> | null {
	if (typeof box !== "string" || box.length < 32 || box.length > 200_000 || !/^[A-Za-z0-9_-]+$/.test(box)) return null;
	try {
		const raw = Buffer.from(box, "base64url");
		if (raw.length < 28) return null;
		const nonce = raw.subarray(0, 12);
		const tag = raw.subarray(raw.length - 16);
		const body = raw.subarray(12, raw.length - 16);
		const decipher = createDecipheriv("aes-256-gcm", key, nonce);
		decipher.setAAD(PAIR_AAD);
		decipher.setAuthTag(tag);
		const parsed: unknown = JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
	} catch { return null; }
}

function hmacProof(key: Buffer, text: string): Buffer {
	return createHmac("sha256", key).update(text, "utf8").digest();
}

function e2eDirectionKey(key: Buffer, direction: "c2s" | "s2c", clientNonce: string, serverNonce: string): Buffer {
	return hmacProof(key, `flowork-e2e-v1|${direction}|${clientNonce}|${serverNonce}`);
}

function sealE2eFrame(key: Buffer, seq: number, payload: unknown): string {
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from(`s2c:${seq}`, "utf8"));
	const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
	return JSON.stringify({ type: "e2e", seq, data: Buffer.concat([nonce, body, cipher.getAuthTag()]).toString("base64url") });
}

function openE2eFrame(key: Buffer, raw: string, seq: number): Record<string, unknown> | null {
	try {
		const envelope: unknown = JSON.parse(raw);
		if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return null;
		const frame = envelope as Record<string, unknown>;
		if (frame.type !== "e2e" || frame.seq !== seq || typeof frame.data !== "string" || frame.data.length > MAX_WS_MESSAGE * 2) return null;
		const data = Buffer.from(frame.data, "base64url");
		if (data.length < 28) return null;
		const nonce = data.subarray(0, 12);
		const tag = data.subarray(data.length - 16);
		const body = data.subarray(12, data.length - 16);
		const decipher = createDecipheriv("aes-256-gcm", key, nonce);
		decipher.setAAD(Buffer.from(`c2s:${seq}`, "utf8"));
		decipher.setAuthTag(tag);
		const parsed: unknown = JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
	} catch { return null; }
}

function samePath(a: string, b: string): boolean {
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function deviceCode(): string {
	return String(randomInt(10_000_000, 100_000_000));
}

function passwordCode(): string {
	return String(randomInt(100_000, 1_000_000));
}

function sanitizeDeviceName(raw: unknown): string {
	if (typeof raw !== "string") return "手机浏览器";
	const value = raw.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 60);
	return value || "手机浏览器";
}

function validateRemoteInput(raw: unknown): RemoteInputEvent {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("无效的远程输入事件。");
	const event = raw as Record<string, unknown>;
	const unit = (value: unknown): number => {
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) throw new Error("坐标超出屏幕范围。");
		return value;
	};
	if (event.type === "mouse_move") return { type: "mouse_move", x: unit(event.x), y: unit(event.y) };
	if (event.type === "mouse_click") {
		if (event.button !== "left" && event.button !== "right") throw new Error("无效的鼠标按键。");
		return { type: "mouse_click", x: unit(event.x), y: unit(event.y), button: event.button, count: event.count === 2 ? 2 : 1 };
	}
	if (event.type === "wheel") {
		if (typeof event.delta !== "number" || !Number.isFinite(event.delta)) throw new Error("无效的滚轮输入。");
		return { type: "wheel", delta: Math.max(-1200, Math.min(1200, Math.round(event.delta))) };
	}
	if (event.type === "key") {
		if (typeof event.key !== "string" || !REMOTE_KEYS.has(event.key)) throw new Error("不支持的按键。");
		return { type: "key", key: event.key };
	}
	if (event.type === "text") {
		if (typeof event.text !== "string" || !event.text || event.text.length > 2000) throw new Error("文本输入需为 1–2000 个字符。");
		return { type: "text", text: event.text };
	}
	throw new Error("不支持的远程输入类型。");
}

function validatePort(raw: unknown): number {
	if (raw === undefined) return DEFAULT_PORT;
	const port = Number(raw);
	if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("端口需为 1024–65535 的整数。");
	return port;
}

function normalizeRelayBase(raw: string): string {
	let url: URL;
	try { url = new URL(raw.trim()); } catch { throw new Error("中继地址无效，请填写 http:// 或 https:// 开头的地址。"); }
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("中继地址仅支持 http:// 或 https://，推荐部署 HTTPS / WSS。");
	if (url.username || url.password || url.search || url.hash) throw new Error("中继地址不能包含凭据、查询参数或锚点。");
	const path = url.pathname.replace(/\/+$/, "");
	return `${url.protocol}//${url.host}${path === "/" ? "" : path}`;
}

/** 有界读取 JSON 请求体。 */
function readJson(req: IncomingMessage, limit = MAX_BODY): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > limit) {
				reject(new Error("请求体过大"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			try {
				const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) reject(new Error("请求格式无效"));
				else resolve(parsed as Record<string, unknown>);
			} catch { reject(new Error("请求格式无效")); }
		});
		req.on("error", () => reject(new Error("读取请求失败")));
	});
}

export class RemoteAccessManager {
	readonly ready: Promise<void>;
	private enabled = false;
	private port = DEFAULT_PORT;
	private devices: StoredDevice[] = [];
	private invite: Invite | null = null;
	private server: HttpServer | undefined;
	private wss: WebSocketServer | undefined;
	private readonly sockets = new Map<WebSocketLike, SocketEntry>();
	private readonly offlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly desktopStreams = new Map<WebSocketLike, { timer: ReturnType<typeof setTimeout> | undefined; busy: boolean; stopped: boolean }>();
	private readonly file = join(getFloworkDataDir(), "remote-access.json");
	private saveChain: Promise<void> = Promise.resolve();
	private unsubscribe: (() => void) | undefined;
	private error: string | undefined;
	private disposed = false;
	private pairAttempts = new Map<string, { count: number; resetAt: number }>();
	private lastSeenSave = 0;
	private relayEnabled = false;
	private relayUrl = "";
	private relayRoom = "";
	private relaySecret = "";
	private relaySocket: WsWebSocket | undefined;
	private relayReconnect: ReturnType<typeof setTimeout> | undefined;
	private relayConnected = false;
	private relayError: string | undefined;
	private readonly relayLocalSockets = new Map<string, { ws: WsWebSocket; queue: string[]; open: boolean }>();
	private readonly qrCache = new Map<string, { qr?: string; relayQr?: string }>();

	constructor(private readonly host: RemoteAccessHost) {
		this.ready = this.load().then(async () => {
			if (this.enabled && !this.disposed) {
				await this.startServer().catch((cause) => { this.error = errorText(cause); });
				if (this.shouldRelay()) this.connectRelay();
			}
		});
		this.unsubscribe = host.push((push) => this.forwardPush(push));
		void this.ready.catch((cause) => console.error("[flowork] 远程访问初始化失败", errorText(cause)));
	}

	private async load(): Promise<void> {
		try {
			const raw = JSON.parse(await readFile(this.file, "utf8")) as Partial<StoredState>;
			this.enabled = raw.enabled === true;
			this.port = Number.isInteger(raw.port) && Number(raw.port) >= 1024 && Number(raw.port) <= 65535 ? Number(raw.port) : DEFAULT_PORT;
			this.devices = Array.isArray(raw.devices) ? raw.devices.filter((item): item is StoredDevice =>
				!!item && typeof item.id === "string" && typeof item.name === "string" && typeof item.hash === "string" && typeof item.createdAt === "number",
			).map((item) => ({ ...item, allowDesktop: item.allowDesktop === true, ...(validE2eKey(item.e2eKey) ? { e2eKey: item.e2eKey } : { e2eKey: undefined }) })) : [];
			this.relayEnabled = raw.relayEnabled === true;
			this.relayUrl = typeof raw.relayUrl === "string" ? (raw.relayUrl.trim() ? normalizeRelayBase(raw.relayUrl) : "") : "";
			this.relayRoom = typeof raw.relayRoom === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(raw.relayRoom) ? raw.relayRoom : "";
			this.relaySecret = typeof raw.relaySecret === "string" && raw.relaySecret.length >= 16 && raw.relaySecret.length <= 200 ? raw.relaySecret : "";
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("[flowork] 远程访问配置读取失败", errorText(error));
		}
		let changed = false;
		if (!this.relayRoom) { this.relayRoom = randomBytes(12).toString("hex"); changed = true; }
		if (!this.relaySecret) { this.relaySecret = randomBytes(24).toString("base64url"); changed = true; }
		if (this.relayEnabled && !this.relayUrl) { this.relayEnabled = false; changed = true; }
		if (changed) await this.persist().catch(() => undefined);
	}

	private persist(): Promise<void> {
		const data = `${JSON.stringify({ enabled: this.enabled, port: this.port, devices: this.devices, relayEnabled: this.relayEnabled, relayUrl: this.relayUrl, relayRoom: this.relayRoom, relaySecret: this.relaySecret }, null, "\t")}\n`;
		const run = async () => {
			await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
			await writeFile(this.file, data, { encoding: "utf8", mode: 0o600 });
		};
		const next = this.saveChain.then(run, run);
		this.saveChain = next.catch(() => undefined);
		return next;
	}

	private online(deviceId: string): boolean {
		for (const entry of this.sockets.values()) if (entry.deviceId === deviceId) return true;
		return false;
	}

	private deviceInfo(device: StoredDevice): RemoteDeviceInfo {
		return { id: device.id, name: device.name, createdAt: device.createdAt, lastSeenAt: device.lastSeenAt, online: this.online(device.id), allowDesktop: device.allowDesktop };
	}

	private lanUrls(): string[] {
		const urls: string[] = [];
		const interfaces = networkInterfaces();
		for (const entries of Object.values(interfaces)) {
			for (const item of entries ?? []) {
				if (item.family !== "IPv4" || item.internal) continue;
				urls.push(`http://${item.address}:${this.port}`);
			}
		}
		return [...new Set(urls)].sort((a, b) => Number(b.startsWith("http://192.")) - Number(a.startsWith("http://192.")) || a.localeCompare(b));
	}

	private newInvite(): Invite {
		const invite: Invite = { token: randomBytes(24).toString("base64url"), code: deviceCode(), password: passwordCode(), expiresAt: Date.now() + INVITE_TTL_MS };
		this.invite = invite;
		return invite;
	}

	private ensureInvite(): Invite {
		if (!this.invite || this.invite.expiresAt <= Date.now()) return this.newInvite();
		return this.invite;
	}

	private async pairingInfo(invite: Invite): Promise<RemotePairingInfo> {
		const base = this.lanUrls()[0] ?? `http://127.0.0.1:${this.port}`;
		const pairingUrl = `${base}/#pair=${encodeURIComponent(invite.token)}`;
		const relayPairingUrl = this.relayEnabled && this.relayUrl ? `${this.relayUrl}/#room=${encodeURIComponent(this.relayRoom)}&pair=${encodeURIComponent(invite.token)}` : undefined;
		const key = `${invite.token}|${pairingUrl}|${relayPairingUrl ?? ""}`;
		let cached = this.qrCache.get(key);
		if (!cached) {
			const options = { width: 260, margin: 1, errorCorrectionLevel: "M" as const };
			const qr = await QRCode.toDataURL(pairingUrl, options).catch(() => undefined);
			const relayQr = relayPairingUrl ? await QRCode.toDataURL(relayPairingUrl, options).catch(() => undefined) : undefined;
			cached = { qr, relayQr };
			if (this.qrCache.size > 4) this.qrCache.clear();
			this.qrCache.set(key, cached);
		}
		return {
			code: invite.code, password: invite.password, expiresAt: invite.expiresAt, pairingUrl,
			...(relayPairingUrl ? { relayPairingUrl } : {}),
			...(cached.qr ? { qrDataUrl: cached.qr } : {}),
			...(cached.relayQr ? { relayQrDataUrl: cached.relayQr } : {}),
		};
	}

	private async state(): Promise<RemoteAccessState> {
		await this.ready.catch(() => undefined);
		const invite = this.enabled && this.server ? this.ensureInvite() : null;
		const pairing = invite ? await this.pairingInfo(invite) : null;
		return {
			enabled: this.enabled,
			port: this.port,
			lanUrls: this.enabled && this.server ? this.lanUrls() : [],
			pairing,
			devices: this.devices.map((device) => this.deviceInfo(device)),
			desktopSupported: !!this.host.desktopSupported && !!this.host.captureScreen && !!this.host.injectInput,
			relayEnabled: this.relayEnabled,
			relayUrl: this.relayUrl,
			relayRoom: this.relayRoom,
			relayConnected: this.relayConnected,
			...(this.relayError ? { relayError: this.relayError } : {}),
			...(this.error ? { error: this.error } : {}),
		};
	}

	async status(): Promise<RemoteAccessState> {
		return this.state();
	}

	async enable(enabled: boolean, port?: number): Promise<RemoteAccessState> {
		await this.ready;
		if (enabled) {
			const nextPort = validatePort(port ?? this.port);
			if (nextPort !== this.port && this.server) await this.stopServer();
			this.port = nextPort;
			this.error = undefined;
			await this.startServer();
			if (this.shouldRelay()) this.connectRelay();
			else this.stopRelay();
		} else {
			this.stopRelay();
			await this.stopServer();
			this.enabled = false;
			this.error = undefined;
		}
		await this.persist();
		this.host.changed();
		return this.state();
	}

	async configureRelay(enabled: boolean, rawUrl?: string): Promise<RemoteAccessState> {
		await this.ready;
		const url = rawUrl === undefined ? this.relayUrl : (rawUrl.trim() ? normalizeRelayBase(rawUrl) : "");
		if (enabled && !url) throw new Error("请先填写中继地址（例如 https://relay.example.com）。");
		this.relayEnabled = enabled;
		this.relayUrl = url;
		this.relayError = undefined;
		this.stopRelay();
		if (enabled && this.enabled && this.server) this.connectRelay();
		await this.persist();
		this.host.changed();
		return this.state();
	}

	private shouldRelay(): boolean {
		return !this.disposed && this.enabled && !!this.server && this.relayEnabled && !!this.relayUrl;
	}

	private connectRelay(): void {
		if (!this.shouldRelay()) return;
		if (this.relaySocket && (this.relaySocket.readyState === 0 || this.relaySocket.readyState === 1)) return;
		if (this.relayReconnect) { clearTimeout(this.relayReconnect); this.relayReconnect = undefined; }
		let base: string;
		try { base = normalizeRelayBase(this.relayUrl); } catch (error) { this.relayError = errorText(error); return; }
		const wsBase = base.replace(/^http/i, "ws");
		const url = `${wsBase}/relay-host?room=${encodeURIComponent(this.relayRoom)}&secret=${encodeURIComponent(this.relaySecret)}`;
		let socket: WsWebSocket;
		try { socket = new WsWebSocket(url); } catch (error) { this.relayError = `无法发起中继连接：${errorText(error)}`; this.scheduleRelayReconnect(); return; }
		this.relaySocket = socket;
		this.relayConnected = false;
		socket.on("open", () => {
			if (this.relaySocket !== socket) return;
			this.relayConnected = true;
			this.relayError = undefined;
			this.host.changed();
		});
		socket.on("message", (raw: unknown) => {
			if (this.relaySocket !== socket) return;
			void this.handleRelayMessage(raw).catch((error) => console.error("[flowork] 中继消息处理失败", errorText(error)));
		});
		socket.on("close", () => {
			if (this.relaySocket !== socket) return;
			this.relaySocket = undefined;
			this.relayConnected = false;
			this.closeRelayLocalSockets();
			this.host.changed();
			this.scheduleRelayReconnect();
		});
		socket.on("error", () => {
			if (this.relaySocket !== socket) return;
			this.relayError = "中继连接失败或已断开，正在尝试重连…";
			this.host.changed();
		});
	}

	private scheduleRelayReconnect(): void {
		if (!this.shouldRelay() || this.relayReconnect) return;
		this.relayReconnect = setTimeout(() => { this.relayReconnect = undefined; this.connectRelay(); }, 5000);
	}

	private stopRelay(): void {
		if (this.relayReconnect) { clearTimeout(this.relayReconnect); this.relayReconnect = undefined; }
		this.relayConnected = false;
		const socket = this.relaySocket;
		this.relaySocket = undefined;
		if (socket) { try { socket.close(); } catch { /* 已断开 */ } }
		this.closeRelayLocalSockets();
	}

	private closeRelayLocalSockets(): void {
		for (const { ws } of this.relayLocalSockets.values()) { try { ws.close(); } catch { /* 已断开 */ } }
		this.relayLocalSockets.clear();
	}

	private relaySend(payload: unknown): void {
		const socket = this.relaySocket;
		if (!socket || socket.readyState !== WsWebSocket.OPEN) return;
		try { socket.send(JSON.stringify(payload)); } catch { /* 连接已断开 */ }
	}

	/** 中继端只转发 HTTP（/api/*）和本地 WS；本地服务器继续负责令牌校验与业务。 */
	private async handleRelayMessage(raw: unknown): Promise<void> {
		let message: Record<string, unknown>;
		try {
			const text = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
			const parsed: unknown = JSON.parse(text);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
			message = parsed as Record<string, unknown>;
		} catch { return; }
		if (message.type === "host_rejected") {
			this.relayError = typeof message.error === "string" ? message.error : "中继拒绝了连接。";
			this.host.changed();
			return;
		}
		if (message.type === "http_request") {
			const id = typeof message.id === "string" ? message.id : "";
			const method = message.method === "POST" ? "POST" : message.method === "GET" ? "GET" : "";
			const path = typeof message.path === "string" ? message.path : "";
			if (!id || !method) return;
			try {
				const parsed = new URL(path, "http://127.0.0.1");
				if (!parsed.pathname.startsWith("/api/")) throw new Error("中继只转发 /api/ 请求。");
				const body = typeof message.bodyBase64 === "string" && message.bodyBase64 ? Buffer.from(message.bodyBase64, "base64") : undefined;
				const response = await fetch(`http://127.0.0.1:${this.port}${parsed.pathname}${parsed.search}`, {
					method, body, headers: { "content-type": "application/json", "cache-control": "no-store" }, signal: AbortSignal.timeout(15_000),
				});
				const buffer = Buffer.from(await response.arrayBuffer());
				this.relaySend({ type: "http_response", id, status: response.status, headers: { "content-type": response.headers.get("content-type") || "application/json" }, bodyBase64: buffer.toString("base64") });
			} catch (error) {
				this.relaySend({ type: "http_response", id, status: 502, headers: { "content-type": "application/json" }, bodyBase64: Buffer.from(JSON.stringify({ error: errorText(error) })).toString("base64") });
			}
			return;
		}
		if (message.type === "ws_open") {
			const guestId = typeof message.guestId === "string" ? message.guestId : "";
			const path = typeof message.path === "string" ? message.path : "";
			if (!guestId || !/^\/ws(?:\?|$)/.test(path)) return;
			this.closeRelayGuest(guestId);
			const ws = new WsWebSocket(`ws://127.0.0.1:${this.port}${path}`);
			const entry = { ws, queue: [] as string[], open: false };
			this.relayLocalSockets.set(guestId, entry);
			ws.on("open", () => { entry.open = true; for (const data of entry.queue.splice(0)) { try { ws.send(data); } catch { /* ignore */ } } });
			ws.on("message", (data: unknown) => {
				if (this.relayLocalSockets.get(guestId) !== entry) return;
				this.relaySend({ type: "ws_frame", guestId, data: Buffer.isBuffer(data) ? data.toString("utf8") : String(data) });
			});
			ws.on("close", (code?: number, reason?: unknown) => {
				if (this.relayLocalSockets.get(guestId) !== entry) return;
				this.relayLocalSockets.delete(guestId);
				this.relaySend({ type: "ws_close", guestId, code: code || 1000, reason: typeof reason === "string" ? reason : "" });
			});
			ws.on("error", () => undefined);
			return;
		}
		if (message.type === "ws_frame" || message.type === "ws_close") {
			const guestId = typeof message.guestId === "string" ? message.guestId : "";
			const entry = this.relayLocalSockets.get(guestId);
			if (!entry) return;
			if (message.type === "ws_close") { this.relayLocalSockets.delete(guestId); try { entry.ws.close(); } catch { /* ignore */ } return; }
			const data = typeof message.data === "string" ? message.data : "";
			if (!entry.open) { if (entry.queue.length < 80) entry.queue.push(data); return; }
			try { entry.ws.send(data); } catch { /* ignore */ }
		}
	}

	private closeRelayGuest(guestId: string): void {
		const existing = this.relayLocalSockets.get(guestId);
		if (!existing) return;
		this.relayLocalSockets.delete(guestId);
		try { existing.ws.close(); } catch { /* ignore */ }
	}

	async refreshPairing(): Promise<RemoteAccessState> {
		await this.ready;
		if (this.enabled && this.server) this.newInvite();
		this.host.changed();
		return this.state();
	}

	async updateDevice(id: string, patch: { name?: string; allowDesktop?: boolean }): Promise<RemoteAccessState> {
		await this.ready;
		const device = this.devices.find((item) => item.id === id);
		if (!device) throw new Error("远程设备不存在。");
		if (patch.name !== undefined) {
			if (typeof patch.name !== "string") throw new Error("无效的设备名称。");
			const name = patch.name.trim().slice(0, 60);
			if (!name) throw new Error("设备名称不能为空。");
			device.name = name;
		}
		if (patch.allowDesktop !== undefined) {
			device.allowDesktop = patch.allowDesktop === true;
			if (!device.allowDesktop) this.stopDeviceDesktop(id);
		}
		await this.persist();
		this.host.changed();
		for (const [, entry] of this.sockets) if (entry.deviceId === id) {
			entry.send({ push: { type: "device_changed", device: { id: device.id, name: device.name, allowDesktop: device.allowDesktop } } });
		}
		return this.state();
	}

	async removeDevice(id: string): Promise<RemoteAccessState> {
		await this.ready;
		const device = this.devices.find((item) => item.id === id);
		if (!device) throw new Error("远程设备不存在。");
		for (const [ws, entry] of this.sockets) if (entry.deviceId === id) {
			this.stopDesktopStream(ws);
			this.sockets.delete(ws);
			try { ws.close(4403, "device removed"); } catch { /* 连接已断开 */ }
		}
		const timer = this.offlineTimers.get(id);
		if (timer) clearTimeout(timer);
		this.offlineTimers.delete(id);
		this.devices = this.devices.filter((item) => item.id !== id);
		await this.persist();
		this.host.changed();
		await this.host.releaseClient(`remote:${id}`).catch(() => undefined);
		return this.state();
	}

	private async startServer(): Promise<void> {
		if (this.server) { this.enabled = true; return; }
		const server = createServer((req, res) => { void this.handleHttp(req, res).catch((error) => this.reply(res, 500, { error: errorText(error) })); });
		const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE });
		server.on("upgrade", (req, socket, head) => this.handleUpgrade(req, socket, head, wss));
		await new Promise<void>((resolve, reject) => {
			const onError = (error: NodeJS.ErrnoException) => {
				server.removeListener("listening", onListening);
				reject(new Error(error.code === "EADDRINUSE" ? `端口 ${this.port} 已被占用，请更换端口后重试。` : `远程访问服务启动失败：${error.message}`));
			};
			const onListening = () => {
				server.removeListener("error", onError);
				resolve();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(this.port, "0.0.0.0");
		});
		server.on("error", (error) => console.error("[flowork] 远程访问服务错误", errorText(error)));
		this.server = server;
		this.wss = wss;
		this.enabled = true;
		this.error = undefined;
		this.ensureInvite();
	}

	private async stopServer(): Promise<void> {
		this.stopRelay();
		for (const ws of [...this.sockets.keys()]) {
			this.stopDesktopStream(ws);
			this.sockets.delete(ws);
			try { ws.close(1001, "server stopped"); } catch { /* 已断开 */ }
		}
		for (const timer of this.offlineTimers.values()) clearTimeout(timer);
		this.offlineTimers.clear();
		const wss = this.wss;
		const server = this.server;
		this.wss = undefined;
		this.server = undefined;
		this.invite = null;
		if (wss) await new Promise<void>((resolve) => wss.close(() => resolve()));
		if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	private reply(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
		if (res.headersSent) return;
		const payload = JSON.stringify(body);
		res.writeHead(status, {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			...headers,
		});
		res.end(payload);
	}

	private async serveFile(res: ServerResponse, file: string, type: string): Promise<void> {
		try {
			const data = await readFile(file);
			res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...(type.startsWith("text/html") ? { "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'" } : {}) });
			res.end(data);
		} catch {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Not found");
		}
	}

	private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (!this.enabled) { this.reply(res, 404, { error: "远程访问未启用" }); return; }
		const method = req.method ?? "GET";
		const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
		if (method === "GET" && pathname === "/api/ping") { this.reply(res, 200, { ok: true, app: "FloWork" }); return; }
		if (method === "POST" && (pathname === "/api/pair" || pathname === "/api/pair-token")) {
			try { await this.handlePair(req, res, pathname === "/api/pair-token"); }
			catch (error) { this.reply(res, 400, { error: errorText(error) }); }
			return;
		}
		if (method !== "GET") { this.reply(res, 405, { error: "Method not allowed" }); return; }
		const staticFiles: Record<string, [string, string]> = {
			"/": ["index.html", "text/html; charset=utf-8"],
			"/index.html": ["index.html", "text/html; charset=utf-8"],
			"/e2e.js": ["e2e.js", "text/javascript; charset=utf-8"],
			"/app.js": ["app.js", "text/javascript; charset=utf-8"],
			"/style.css": ["style.css", "text/css; charset=utf-8"],
			"/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json; charset=utf-8"],
			"/sw.js": ["sw.js", "text/javascript; charset=utf-8"],
		};
		const entry = staticFiles[pathname];
		if (!entry) { this.reply(res, 404, { error: "Not found" }); return; }
		await this.serveFile(res, join(this.host.staticDir, entry[0]), entry[1]);
	}

	private rateLimited(req: IncomingMessage): boolean {
		const ip = req.socket.remoteAddress ?? "unknown";
		const now = Date.now();
		const entry = this.pairAttempts.get(ip);
		if (!entry || entry.resetAt <= now) { this.pairAttempts.set(ip, { count: 1, resetAt: now + 10 * 60_000 }); return false; }
		entry.count += 1;
		if (entry.count > 20) return true;
		return false;
	}

	private async handlePair(req: IncomingMessage, res: ServerResponse, byToken: boolean): Promise<void> {
		if (this.rateLimited(req)) { this.reply(res, 429, { error: "尝试次数过多，请稍后再试。" }); return; }
		const rawBody = await readJson(req);
		const invite = this.enabled && this.server ? this.ensureInvite() : null;
		if (!invite || invite.expiresAt <= Date.now()) { this.reply(res, 401, { error: "配对码已过期，请在电脑上刷新后重试。" }); return; }
		let body = rawBody;
		let responseKey: Buffer | null = null;
		if (rawBody.enc === "v1" && typeof rawBody.box === "string") {
			const candidates = [pairTokenKey(invite.token), pairCodeKey(invite.code, invite.password)];
			for (const key of candidates) {
				const opened = openJsonBox(key, rawBody.box);
				if (opened) { body = opened; responseKey = key; break; }
			}
			if (!responseKey) { this.reply(res, 401, { error: "连接码或密码不正确。" }); return; }
		} else if (rawBody.enc !== undefined) {
			this.reply(res, 400, { error: "不支持的加密配对格式。" }); return;
		}
		let valid = false;
		if (byToken) valid = typeof body.token === "string" && safeEqual(body.token, invite.token);
		else valid = typeof body.code === "string" && typeof body.password === "string" && safeEqual(body.code.replace(/[\s-]/g, ""), invite.code) && safeEqual(body.password, invite.password);
		if (!valid) { this.reply(res, 401, { error: "连接码或密码不正确。" }); return; }
		if (this.devices.length >= 20) { this.reply(res, 400, { error: "最多配对 20 台设备，请先解除不用的设备。" }); return; }
		const token = randomBytes(32).toString("base64url");
		const e2eKey = responseKey ? randomBytes(32).toString("base64url") : undefined;
		const device: StoredDevice = {
			id: randomBytes(12).toString("base64url"), name: sanitizeDeviceName(body.name), hash: hashToken(token),
			createdAt: Date.now(), allowDesktop: false, ...(e2eKey ? { e2eKey } : {}),
		};
		this.devices.push(device);
		// 一次性邀请：用掉后立即失效；设置页轮询会生成新的邀请。
		this.invite = null;
		await this.persist();
		this.host.changed();
		const payload = { token, device: { id: device.id, name: device.name }, app: "FloWork", ...(e2eKey ? { e2eKey } : {}) };
		if (responseKey) this.reply(res, 200, { enc: "v1", box: sealJsonBox(responseKey, payload) });
		else this.reply(res, 200, payload);
	}
	private handleUpgrade(req: IncomingMessage, socket: unknown, head: unknown, wss: WebSocketServer): void {
		const rawUrl = req.url ?? "/";
		const url = new URL(rawUrl, "http://localhost");
		const token = url.searchParams.get("token") ?? "";
		const device = token ? this.devices.find((item) => item.hash === hashToken(token)) : undefined;
		if (!this.enabled || url.pathname !== "/ws" || !device) {
			const destroyable = socket as { write?: (chunk: string) => void; destroy?: () => void };
			try { destroyable.write?.("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); destroyable.destroy?.(); } catch { /* 连接已关闭 */ }
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => this.handleSocket(ws, device));
	}

	private handleSocket(ws: WebSocketLike, device: StoredDevice): void {
		const e2eKey = validE2eKey(device.e2eKey) ? Buffer.from(device.e2eKey, "base64url") : null;
		const rawSend = (payload: unknown) => {
			if (ws.readyState !== 1) return;
			try { ws.send(JSON.stringify(payload)); } catch { /* 连接已断开 */ }
		};
		let send = rawSend;
		let mode: "plain" | "handshake" | "enc" = e2eKey ? "handshake" : "plain";
		let activated = false;
		let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
		let clientNonce = "";
		let serverNonce = "";
		let c2sKey: Buffer | null = null;
		let s2cKey: Buffer | null = null;
		let seqIn = 0;
		let seqOut = 0;

		const closeHandshake = (reason: string) => {
			if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = undefined; }
			try { ws.close(4401, reason.slice(0, 120)); } catch { /* 已断开 */ }
		};
		const parseMessage = (text: string): Record<string, unknown> | null => {
			try {
				const parsed: unknown = JSON.parse(text);
				return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
			} catch { return null; }
		};
		const encryptedSend = (payload: unknown) => {
			if (!s2cKey || ws.readyState !== 1) return;
			try { ws.send(sealE2eFrame(s2cKey, ++seqOut, payload)); } catch { /* 连接已断开 */ }
		};
		const processMessage = (message: Record<string, unknown>) => {
			void (async () => {
				const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : null;
				try {
					const result = await this.handleRemoteRequest(ws, device, message.method, message.params);
					send({ id, ok: true, result: result ?? null });
				} catch (error) { send({ id, ok: false, error: errorText(error) }); }
			})();
		};
		const activate = () => {
			if (activated) return;
			activated = true;
			const existingTimer = this.offlineTimers.get(device.id);
			if (existingTimer) clearTimeout(existingTimer);
			this.offlineTimers.delete(device.id);
			this.sockets.set(ws, { deviceId: device.id, ws, send });
			device.lastSeenAt = Date.now();
			const now = Date.now();
			if (now - this.lastSeenSave > 30_000) { this.lastSeenSave = now; void this.persist().catch(() => undefined); }
			this.host.changed();
			send({ push: { type: "remote_ready", app: this.host.version, desktopSupported: !!this.host.desktopSupported } });
			ws.on("close", () => {
				this.stopDesktopStream(ws);
				this.sockets.delete(ws);
				if (this.online(device.id)) { this.host.changed(); return; }
				const timer = setTimeout(() => {
					this.offlineTimers.delete(device.id);
					if (this.online(device.id)) return;
					void this.host.releaseClient(`remote:${device.id}`).catch(() => undefined);
					this.host.changed();
				}, SOCKET_IDLE_RELEASE_MS);
				this.offlineTimers.set(device.id, timer);
				this.host.changed();
			});
		};

		ws.on("message", (raw: unknown) => {
			const text = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
			if (mode === "handshake" && e2eKey) {
				const message = parseMessage(text);
				if (!message) { closeHandshake("invalid e2e handshake"); return; }
				if (!clientNonce) {
					if (message.type !== "e2e_hello" || typeof message.client !== "string" || message.client.length > 64) { closeHandshake("invalid e2e hello"); return; }
					const clientRaw = Buffer.from(message.client, "base64url");
					if (clientRaw.length !== 16 || clientRaw.toString("base64url") !== message.client) { closeHandshake("invalid e2e nonce"); return; }
					clientNonce = message.client;
					serverNonce = randomBytes(16).toString("base64url");
					const proof = hmacProof(e2eKey, `flowork-e2e-v1|server|${clientNonce}|${serverNonce}`);
					rawSend({ type: "e2e_challenge", server: serverNonce, proof: proof.toString("base64url") });
					return;
				}
				if (message.type !== "e2e_auth" || typeof message.proof !== "string") { closeHandshake("invalid e2e auth"); return; }
				const expected = hmacProof(e2eKey, `flowork-e2e-v1|client|${clientNonce}|${serverNonce}`);
				let given: Buffer;
				try { given = Buffer.from(message.proof, "base64url"); } catch { closeHandshake("invalid e2e proof"); return; }
				if (given.length !== expected.length || !timingSafeEqual(given, expected)) { closeHandshake("e2e auth failed"); return; }
				c2sKey = e2eDirectionKey(e2eKey, "c2s", clientNonce, serverNonce);
				s2cKey = e2eDirectionKey(e2eKey, "s2c", clientNonce, serverNonce);
				if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = undefined; }
				mode = "enc";
				send = encryptedSend;
				rawSend({ type: "e2e_ready" });
				activate();
				return;
			}
			if (mode === "enc" && c2sKey) {
				const envelope = parseMessage(text);
				if (!envelope || envelope.type !== "e2e") { closeHandshake("e2e required"); return; }
				const seq = envelope.seq;
				if (typeof seq !== "number" || !Number.isInteger(seq) || seq !== seqIn + 1) { closeHandshake("e2e sequence"); return; }
				const decrypted = openE2eFrame(c2sKey, text, seq);
				if (!decrypted) { closeHandshake("e2e decrypt failed"); return; }
				seqIn = seq;
				processMessage(decrypted);
				return;
			}
			const message = parseMessage(text);
			if (!message) { send({ id: null, ok: false, error: "无效的消息格式" }); return; }
			processMessage(message);
		});
		ws.on("close", () => { if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = undefined; } });
		ws.on("error", () => undefined);
		if (mode === "plain") activate();
		else handshakeTimer = setTimeout(() => { if (!activated) closeHandshake("e2e handshake timeout"); }, E2E_HANDSHAKE_TIMEOUT_MS);
	}

	private async handleRemoteRequest(ws: WebSocketLike, device: StoredDevice, method: unknown, params: unknown): Promise<unknown> {
		const clientId = `remote:${device.id}`;
		const name = typeof method === "string" ? method : "";
		const input = params && typeof params === "object" ? params as Record<string, unknown> : {};
		if (name === "hello") return { device: { id: device.id, name: device.name, allowDesktop: device.allowDesktop }, version: this.host.version, desktopSupported: !!this.host.desktopSupported && !!this.host.captureScreen && !!this.host.injectInput };
		if (name === "projects.list") return this.host.projects();
		if (name === "sessions.list") {
			const [projects, open] = await Promise.all([this.host.projects(), this.host.openSessions()]);
			return open.map(({ handleId, state }) => {
				const project = projects.find((item) => samePath(item.path, state.cwd));
				return {
					handleId, sessionId: state.sessionId, sessionFile: state.sessionFile, sessionName: state.sessionName,
					cwd: state.cwd, projectId: project?.id, projectName: project?.name ?? basename(state.cwd),
					messageCount: state.messageCount, isStreaming: state.isStreaming, model: state.model,
					workMode: state.workMode, ops: state.ops ? true : false,
				};
			});
		}
		if (name === "sessions.history") {
			const cwd = typeof input.cwd === "string" ? input.cwd : "";
			const projects = await this.host.projects();
			if (!projects.some((project) => samePath(project.path, cwd))) throw new Error("项目不在可访问范围内。");
			return this.host.dispatch("service.send", { type: "list_sessions", cwd }, clientId);
		}
		if (name.startsWith("files.")) {
			const cwd = typeof input.cwd === "string" ? input.cwd : "";
			const projects = await this.host.projects();
			if (!projects.some((project) => samePath(project.path, cwd))) throw new Error("项目不在可访问范围内。");
			const filePath = typeof input.path === "string" ? input.path : "";
			if (name === "files.list") return listWorkspaceDir(cwd, filePath || undefined);
			if (!filePath || filePath === ".") throw new Error("缺少文件路径。");
			if (name === "files.read") {
				const preview = await readWorkspaceFile(cwd, filePath);
				let imageDataUrl: string | undefined;
				if (preview.binary && imageMimeType(filePath)) {
					try { imageDataUrl = (await readWorkspaceImage(cwd, filePath)).dataUrl; } catch { /* 图片过大或不支持时保留二进制标记 */ }
				}
				return { path: preview.path, size: preview.size, mtime: preview.mtime, binary: preview.binary, truncated: preview.truncated, text: preview.text, ...(imageDataUrl ? { imageDataUrl } : {}) };
			}
			if (name === "files.download") {
				const file = await readWorkspaceBytes(cwd, filePath, MAX_REMOTE_FILE_BYTES);
				return { ...file, mimeType: imageMimeType(filePath) || "application/octet-stream", name: filePath.split("/").pop() || "download" };
			}
			if (name === "files.upload") {
				if (typeof input.dataBase64 !== "string") throw new Error("缺少上传内容。");
				const bytes = Buffer.from(input.dataBase64, "base64");
				if (bytes.length > MAX_REMOTE_FILE_BYTES) throw new Error("上传文件不能超过 8 MB。");
				return writeWorkspaceBytes(cwd, filePath, bytes);
			}
		}
		if (name === "session.open") {
			const cwd = typeof input.cwd === "string" ? input.cwd : "";
			const projects = await this.host.projects();
			if (!projects.some((project) => samePath(project.path, cwd))) throw new Error("项目不在可访问范围内。");
			const sessionPath = typeof input.sessionPath === "string" && input.sessionPath ? input.sessionPath : undefined;
			return this.host.dispatch("session.open", { cwd, sessionPath, approvalMode: "ask_writes" }, clientId);
		}
		if (name === "desktop.start") {
			if (!device.allowDesktop) throw new Error("这台设备尚未被允许查看和操作桌面。");
			if (!this.host.captureScreen || !this.host.injectInput || !this.host.desktopSupported) throw new Error("当前电脑平台暂不支持远程桌面画面。");
			await this.startDesktopStream(ws, device);
			return { started: true };
		}
		if (name === "desktop.stop") {
			this.stopDesktopStream(ws);
			return true;
		}
		if (name === "desktop.input") {
			if (!device.allowDesktop) throw new Error("这台设备尚未被允许操作桌面。");
			if (!this.host.injectInput || !this.host.desktopSupported) throw new Error("当前电脑平台暂不支持远程输入。");
			const event = validateRemoteInput(input.event);
			await this.host.injectInput(event);
			return true;
		}
		if (name === "session.command") {
			const handleId = typeof input.handleId === "string" ? input.handleId : "";
			if (!handleId) throw new Error("缺少会话标识。");
			const command = input.command;
			if (!command || typeof command !== "object" || Array.isArray(command)) throw new Error("无效的会话命令。");
			const type = (command as { type?: unknown }).type;
			if (typeof type !== "string" || !ALLOWED_COMMANDS.has(type)) throw new Error("远程控制不允许该会话命令。");
			let safeCommand = command as Record<string, unknown> & { type: string };
			if (type === "prompt") {
				const message = typeof safeCommand.message === "string" ? safeCommand.message : "";
				if (!message.trim() || message.length > 20_000) throw new Error("提示词不能为空且不能超过 20000 个字符。");
				safeCommand = { type: "prompt", message, ...(safeCommand.streamingBehavior === "steer" || safeCommand.streamingBehavior === "followUp" ? { streamingBehavior: safeCommand.streamingBehavior } : {}) };
			}
			return this.host.dispatch("session.send", { handleId, command: safeCommand }, clientId);
		}
		throw new Error(`不支持的远程方法：${name}`);
	}

	private async startDesktopStream(ws: WebSocketLike, device: StoredDevice): Promise<void> {
		this.stopDesktopStream(ws, false);
		const stream: { timer: ReturnType<typeof setTimeout> | undefined; busy: boolean; stopped: boolean } = { timer: undefined, busy: false, stopped: false };
		this.desktopStreams.set(ws, stream);
		const loop = async () => {
			if (stream.stopped || ws.readyState !== 1) { this.stopDesktopStream(ws, false); return; }
			if (!stream.busy && device.allowDesktop) {
				stream.busy = true;
				try {
					const frame = await this.host.captureScreen?.();
					if (!stream.stopped && ws.readyState === 1 && frame) {
						this.sockets.get(ws)?.send({ push: { type: "desktop_frame", frame } });
					}
				} catch (error) {
					if (!stream.stopped && ws.readyState === 1) {
						this.sockets.get(ws)?.send({ push: { type: "desktop_error", error: errorText(error) } });
					}
				} finally { stream.busy = false; }
			}
			if (!stream.stopped) stream.timer = setTimeout(() => void loop(), 450);
		};
		void loop();
	}

	private stopDesktopStream(ws: WebSocketLike, notify = true): void {
		const stream = this.desktopStreams.get(ws);
		if (!stream) return;
		stream.stopped = true;
		if (stream.timer) clearTimeout(stream.timer);
		this.desktopStreams.delete(ws);
		if (notify && ws.readyState === 1) {
			this.sockets.get(ws)?.send({ push: { type: "desktop_stopped" } });
		}
	}

	private stopDeviceDesktop(deviceId: string): void {
		for (const [ws, entry] of this.sockets) if (entry.deviceId === deviceId) this.stopDesktopStream(ws);
	}

	private forwardPush(push: BackendPush): void {
		if (!this.sockets.size) return;
		let message: unknown;
		if (push.type === "session_event") message = { push: { type: "session_event", handleId: push.handleId, event: push.event } };
		else if (push.type === "sessions_changed") message = { push: { type: "sessions_changed" } };
		else if (push.type === "projects_changed") message = { push: { type: "projects_changed" } };
		else return;
		for (const [, entry] of this.sockets) entry.send(message);
	}

	dispose(): void {
		this.disposed = true;
		this.stopRelay();
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		for (const timer of this.offlineTimers.values()) clearTimeout(timer);
		this.offlineTimers.clear();
		const server = this.server;
		const wss = this.wss;
		this.server = undefined;
		this.wss = undefined;
		for (const ws of [...this.desktopStreams.keys()]) this.stopDesktopStream(ws, false);
		for (const ws of [...this.sockets.keys()]) {
			this.sockets.delete(ws);
			try { ws.close(1001, "app closing"); } catch { /* 已断开 */ }
		}
		if (wss) void new Promise<void>((resolve) => wss.close(() => resolve()));
		if (server) void new Promise<void>((resolve) => server.close(() => resolve()));
	}
}
