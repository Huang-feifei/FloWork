import { randomUUID } from "node:crypto";
import { type BrowserWindow, dialog, protocol, session, type Session, WebContentsView } from "electron";
import type { BrowserBounds } from "@shared/browser";
import { DESIGN_PREVIEW_CHANNELS, type DesignElementPick, type DesignPreviewCommand, type DesignPreviewImage, type DesignPreviewState, type DesignTarget } from "@shared/design";
import { type ElementBounds, inspectDesignElement, markDesignElement, waitForDesignClick } from "./design-element-pick";
import { compileDesignFrame, type CompiledDesignFrame } from "../core/design-compiler";
import { designProjectRoot, readDesignFrameTarget } from "../core/design-documents";
import type { ProjectStore } from "../core/projects";

const SCHEME = "flowork-design";
const POLL_MS = 1600;
const MAX_CAPTURE_EDGE = 1600;
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const CSP = [
	"default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src data: blob:",
	"font-src data:", "media-src data: blob:", "connect-src 'none'", "frame-src 'none'", "worker-src 'none'",
	"base-uri 'none'", "object-src 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join("; ");
const HTML = '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="./frame.css"><script defer src="./frame.js"></script></head><body><div id="root"></div></body></html>';

export function registerDesignPreviewScheme(): void {
	protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true } }]);
}

interface Preview {
	owner: string;
	target: DesignTarget;
	root?: string;
	origin: string;
	page?: string;
	compiled?: CompiledDesignFrame;
	bounds: BrowserBounds | null;
	phase: DesignPreviewState["phase"];
	queued: boolean;
	failed: boolean;
	view?: WebContentsView;
}

type ConfirmDesign = (target: DesignTarget) => Promise<boolean>;

function errorText(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 3000);
}

function validatedCommand(input: unknown): DesignPreviewCommand {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("无效的设计预览请求。");
	const value = input as Record<string, unknown>;
	const text = (field: unknown) => typeof field === "string" && field.length > 0 && field.length <= 256;
	if (value.type === "occlusion" && typeof value.blocked === "boolean") return input as DesignPreviewCommand;
	if (!text(value.owner)) throw new Error("无效的设计预览所有者。");
	switch (value.type) {
		case "open": {
			const target = value.target as Record<string, unknown> | null;
			if (!target || typeof target !== "object" || ![target.projectId, target.name, target.frameId].every(text)) break;
			return input as DesignPreviewCommand;
		}
		case "close": case "refresh": case "cancel-pick": return input as DesignPreviewCommand;
		case "bounds": {
			if (value.bounds === null) return input as DesignPreviewCommand;
			const bounds = value.bounds as Record<string, unknown> | null;
			if (!bounds || typeof bounds !== "object") break;
			if ([bounds.x, bounds.y, bounds.width, bounds.height].every(v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 100_000)) {
				return input as DesignPreviewCommand;
			}
			break;
		}
	}
	throw new Error("无效的设计预览请求。");
}

/** A single guest surface per application window. Never serves the workspace over a network port. */
export class DesignPreviewManager {
	private readonly partition: Session;
	private readonly authorized = new Set<string>();
	private readonly timer: ReturnType<typeof setInterval>;
	private active?: Preview;
	private busy = false;
	private checking = false;
	private blocked = false;
	private disposed = false;
	private revision = 0;
	private capturing = false;
	private elementPick?: ReturnType<typeof waitForDesignClick>;

	constructor(private readonly win: BrowserWindow, private readonly projects: Pick<ProjectStore, "findById">,
		private readonly confirm: ConfirmDesign = async (target) => {
			const answer = await dialog.showMessageBox(win, {
				type: "warning", buttons: ["保持快照模式", "启用实时预览"], defaultId: 0, cancelId: 0, noLink: true,
				message: `运行「${target.name}」的实时预览？`,
				detail: "将离线编译设计目录内的 TSX / CSS，并在独立沙箱中显示结果。预览没有 FloWork API 或 Node.js 权限，不会安装依赖。只为本次打开的应用窗口授权；可以随时关闭预览。",
			});
			return answer.response === 1;
		}) {
		this.partition = session.fromPartition(`flowork-design-${randomUUID()}`, { cache: false });
		this.partition.enableNetworkEmulation({ offline: true });
		this.partition.setPermissionRequestHandler((_contents, _permission, cb) => cb(false));
		this.partition.setPermissionCheckHandler(() => false);
		this.partition.setDevicePermissionHandler(() => false);
		this.partition.setDisplayMediaRequestHandler((_request, cb) => cb(null));
		this.partition.on("will-download", this.denyDownload);
		this.partition.webRequest.onBeforeRequest((details, cb) => cb({ cancel: this.resource(details.url) === null }));
		this.partition.protocol.handle(SCHEME, (request) => {
			const resource = this.resource(request.url);
			if (request.method !== "GET" || !resource) return new Response(null, { status: 404 });
			return new Response(resource.body, { headers: {
				"Content-Type": resource.type, "Cache-Control": "no-store", "Content-Security-Policy": CSP,
				"X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
				"Permissions-Policy": "camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), serial=(), bluetooth=()",
			} });
		});
		this.timer = setInterval(() => void this.checkUpdates(), POLL_MS);
		this.timer.unref();
		win.on("resize", () => this.layout());
		win.webContents.on("zoom-changed", () => this.layout());
		win.webContents.on("did-start-navigation", (event) => {
			if (event.isMainFrame && !event.isSameDocument) this.reset();
		});
		win.webContents.on("render-process-gone", () => this.reset());
		win.on("closed", () => this.dispose());
	}

	async command(input: unknown): Promise<void> {
		if (this.disposed) throw new Error("设计预览窗口不可用。");
		const command = validatedCommand(input);
		if (command.type === "occlusion") {
			this.blocked = command.blocked;
			this.layout();
			return;
		}
		if (command.type === "open") return this.open(command.owner, command.target);
		const active = this.active;
		if (!active || active.owner !== command.owner) return;
		switch (command.type) {
			case "close": this.close(); break;
			case "refresh": if (active.root) this.enqueue(active); break;
			case "cancel-pick": this.cancelPick(); break;
			case "bounds": active.bounds = command.bounds; this.layout(); break;
		}
	}

	private currentSurface(owner: unknown) {
		const active = this.active;
		const view = active?.view;
		const page = active?.page;
		if (typeof owner !== "string" || !active || active.owner !== owner || !view || !page
			|| active.phase !== "ready" || !view.getVisible() || view.webContents.isDestroyed()) {
			throw new Error("当前画框尚不可截图，请等实时预览显示后重试。");
		}
		return { active, view, page };
	}

	/** Only the current, visible sandboxed frame can be captured. Never capture the application window. */
	async capture(owner: unknown): Promise<DesignPreviewImage> {
		const surface = this.currentSurface(owner);
		if (this.elementPick) throw new Error("正在点选元素，请先结束选取。");
		return this.captureSurface(surface);
	}

	async pickElement(owner: unknown): Promise<DesignElementPick | null> {
		const surface = this.currentSurface(owner);
		const { view } = surface;
		if (this.elementPick || this.capturing) throw new Error("已有截图或点选正在进行。");
		const pick = waitForDesignClick(view.webContents, () => this.cancelPick());
		this.elementPick = pick;
		try {
			const point = await pick.result;
			if (!point || this.elementPick !== pick) return null;
			const size = view.getBounds();
			const { element, bounds } = await inspectDesignElement(view.webContents, point, size);
			if (this.elementPick !== pick) return null;
			const resized = () => view.getBounds().width !== size.width || view.getBounds().height !== size.height;
			if (resized()) throw new Error("画框尺寸已变化，请重新点选。");
			const image = await this.captureSurface(surface, bounds);
			if (this.elementPick !== pick) return null;
			if (resized()) throw new Error("画框尺寸已变化，请重新点选。");
			return { element, image };
		} catch (error) {
			if (this.elementPick !== pick) return null;
			throw error;
		} finally {
			if (this.elementPick === pick) this.cancelPick();
		}
	}

	private cancelPick(): void {
		const pick = this.elementPick;
		this.elementPick = undefined;
		pick?.cancel();
	}

	private async captureSurface({ active, view, page }: ReturnType<DesignPreviewManager["currentSurface"]>, mark?: ElementBounds): Promise<DesignPreviewImage> {
		if (this.capturing) throw new Error("正在截取画框，请稍后再试。");
		this.capturing = true;
		try {
			const image = await view.webContents.capturePage();
			if (this.active !== active || active.view !== view || active.phase !== "ready" || active.page !== page || !view.getVisible()) {
				throw new Error("画框已切换或正在更新，请重新截图。");
			}
			if (image.isEmpty()) throw new Error("未能截取画框，请重试。");
			const { width, height } = image.getSize();
			const scaled = Math.max(width, height) <= MAX_CAPTURE_EDGE ? image
				: image.resize(width >= height ? { width: MAX_CAPTURE_EDGE } : { height: MAX_CAPTURE_EDGE });
			const result = mark ? markDesignElement(scaled, mark) : scaled;
			let data = result.toPNG();
			if (data.length > 0 && data.length <= MAX_CAPTURE_BYTES) return { type: "image", mimeType: "image/png", data: data.toString("base64") };
			data = result.toJPEG(86);
			if (data.length === 0 || data.length > MAX_CAPTURE_BYTES) throw new Error("截图过大或无法编码，请缩小预览后重试。");
			return { type: "image", mimeType: "image/jpeg", data: data.toString("base64") };
		} finally { this.capturing = false; }
	}

	private async open(owner: string, target: DesignTarget): Promise<void> {
		this.close();
		const active: Preview = { owner, target, origin: `${SCHEME}://${randomUUID()}`, phase: "authorizing", queued: false, failed: false, bounds: null };
		this.active = active;
		this.publish(active, { owner, phase: "authorizing" });
		try {
			const root = await designProjectRoot(this.projects, target.projectId);
			const document = await readDesignFrameTarget(root, target.name, target.frameId);
			if (this.active !== active) return;
			if (!this.authorized.has(document.directory)) {
				const ok = await this.confirm(target);
				if (this.active !== active) return;
				if (!ok) {
					this.publish(active, { owner, phase: "denied", message: "未启用实时预览；仍可使用快照。" });
					return;
				}
				this.authorized.add(document.directory);
			}
			active.root = root;
			this.enqueue(active);
		} catch (error) {
			this.fail(active, error);
		}
	}

	private enqueue(active: Preview): void {
		if (this.active !== active) return;
		active.queued = true;
		this.publish(active, { owner: active.owner, phase: "building" });
		void this.build();
	}

	private async build(): Promise<void> {
		const active = this.active;
		if (this.busy || !active?.queued || !active.root) return;
		active.queued = false;
		active.failed = false;
		this.busy = true;
		try {
			const { target } = active;
			// Resolve the registered root again; unregistering a project must stop new builds.
			const root = await designProjectRoot(this.projects, target.projectId);
			if (root !== active.root) throw new Error("设计所属项目已改变，请重新打开文档。");
			const targetOnDisk = await readDesignFrameTarget(root, target.name, target.frameId);
			if (!this.authorized.has(targetOnDisk.directory)) throw new Error("设计目录已改变，请重新启用实时预览。");
			const result = await compileDesignFrame(root, target.name, target.frameId);
			if (this.active !== active || active.queued) return;
			active.compiled = result;
			active.page = `${active.origin}/${++this.revision}/index.html`;
			if (active.view?.webContents.isDestroyed()) this.destroyGuest(active);
			if (!active.view) this.createGuest(active);
			await active.view?.webContents.loadURL(active.page);
			if (this.active === active && !active.queued && !active.failed) this.publish(active, { owner: active.owner, phase: "ready" });
		} catch (error) {
			if (!active.queued) this.fail(active, error);
		} finally {
			this.busy = false;
			if (this.active?.queued) void this.build();
		}
	}

	private createGuest(active: Preview): void {
		const view = new WebContentsView({ webPreferences: { session: this.partition, sandbox: true, contextIsolation: true,
			nodeIntegration: false, nodeIntegrationInSubFrames: false, webviewTag: false, webSecurity: true, spellcheck: false, devTools: false } });
		active.view = view;
		view.setVisible(false);
		this.win.contentView.addChildView(view);
		const contents = view.webContents;
		contents.setAudioMuted(true);
		contents.setWindowOpenHandler(() => ({ action: "deny" }));
		contents.on("will-frame-navigate", event => event.preventDefault());
		contents.on("will-redirect", event => event.preventDefault());
		contents.on("will-attach-webview", event => event.preventDefault());
		contents.on("console-message", (event) => {
			if (this.active !== active || active.view !== view || event.level !== "error" || !/^Uncaught\b/.test(event.message)) return;
			this.fail(active, `画框运行失败：${event.message}`);
		});
		contents.on("render-process-gone", (_event, detail) => {
			if (this.active !== active || active.view !== view) return;
			this.destroyGuest(active);
			this.fail(active, `画框预览已停止（${detail.reason}），请修改设计后重试。`);
		});
		contents.on("unresponsive", () => {
			if (this.active !== active || active.view !== view) return;
			this.destroyGuest(active);
			this.fail(active, "画框无响应，预览已停止。请修改设计后重试。");
		});
	}

	private resource(input: string): { type: string; body: string } | null {
		const active = this.active;
		if (!active?.compiled || !active.page) return null;
		if (input === active.page) return { type: "text/html; charset=utf-8", body: HTML };
		const base = active.page.slice(0, -"index.html".length);
		if (input === `${base}frame.js`) return { type: "text/javascript; charset=utf-8", body: active.compiled.js };
		if (input === `${base}frame.css`) return { type: "text/css; charset=utf-8", body: active.compiled.css };
		return null;
	}

	private async checkUpdates(): Promise<void> {
		const active = this.active;
		if (!active?.compiled || this.busy || this.checking || active.queued || active.phase !== "ready") return;
		this.checking = true;
		try {
			const current = await active.compiled.isCurrent();
			if (!current && this.active === active && !this.busy) this.enqueue(active);
		} catch (error) {
			this.fail(active, error);
		} finally { this.checking = false; }
	}

	private fail(active: Preview, error: unknown): void {
		if (this.active !== active) return;
		active.failed = true;
		this.publish(active, { owner: active.owner, phase: "error", message: errorText(error) });
	}

	private publish(active: Preview, state: DesignPreviewState): void {
		if (this.active !== active || this.win.isDestroyed() || this.win.webContents.isDestroyed()) return;
		active.phase = state.phase;
		this.layout();
		this.win.webContents.send(DESIGN_PREVIEW_CHANNELS.state, state);
	}

	private layout(): void {
		const active = this.active;
		const view = active?.view;
		if (!active || !view || view.webContents.isDestroyed() || this.win.isDestroyed()) return;
		const { bounds, compiled } = active;
		if (this.blocked || active.phase !== "ready" || !bounds || !compiled) { this.cancelPick(); view.setVisible(false); return; }
		const [width = 0, height = 0] = this.win.getContentSize();
		const hostZoom = this.win.webContents.getZoomFactor();
		const clamp = (value: number, max: number) => Math.max(0, Math.min(max, Math.round(value * hostZoom)));
		const left = clamp(bounds.x, width);
		const top = clamp(bounds.y, height);
		const availableWidth = clamp(bounds.x + bounds.width, width) - left;
		const availableHeight = clamp(bounds.y + bounds.height, height) - top;
		if (availableWidth <= 0 || availableHeight <= 0) { this.cancelPick(); view.setVisible(false); return; }
		const factor = Math.min(1, availableWidth / compiled.width, availableHeight / compiled.height);
		const zoom = Math.max(.01, factor);
		const w = Math.max(1, Math.min(availableWidth, Math.round(compiled.width * zoom)));
		const h = Math.max(1, Math.min(availableHeight, Math.round(compiled.height * zoom)));
		view.setBounds({ x: left + Math.round((availableWidth - w) / 2), y: top + Math.round((availableHeight - h) / 2), width: w, height: h });
		if (Math.abs(view.webContents.getZoomFactor() - zoom) > .001) view.webContents.setZoomFactor(zoom);
		view.setVisible(true);
	}

	private denyDownload(event: Electron.Event): void { event.preventDefault(); }

	private destroyGuest(active: Preview): void {
		this.cancelPick();
		const view = active.view;
		if (!view) return;
		active.view = undefined;
		view.setVisible(false);
		if (!this.win.isDestroyed()) this.win.contentView.removeChildView(view);
		if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
	}

	private close(): void {
		const active = this.active;
		this.active = undefined;
		if (active) this.destroyGuest(active);
	}

	private reset(): void { this.close(); this.authorized.clear(); this.blocked = false; }

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		clearInterval(this.timer);
		this.reset();
		this.partition.protocol.unhandle(SCHEME);
		this.partition.webRequest.onBeforeRequest(null);
		this.partition.removeListener("will-download", this.denyDownload);
		void this.partition.clearStorageData().catch(() => undefined);
	}
}
