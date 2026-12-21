import { app, type BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent, nativeTheme, net, Notification, shell } from "electron";
import { join } from "node:path";
import { APP_UPDATE_CHANNELS, type AppUpdateResult } from "@shared/app-update";
import { appReleasePage, createAppUpdateChecker } from "./app-update";
import { AppUpdateDownload } from "./app-update-download";
import { logError } from "./log";
import { BROWSER_CHANNELS } from "@shared/browser";
import { DESIGN_PREVIEW_CHANNELS, type DesignTarget } from "@shared/design";
import { type BackendMethod, ELECTRON_CHANNELS } from "@shared/protocol";
// 窗口背景色只在页面渲染前可见，必须与 styles.css 的 --color-window 一致；三处取值统一从这里来。
import { windowColor } from "@shared/window-colors";
import type { Backend } from "../core/backend";
import type { BrowserManager } from "./browser";
import { DesignPreviewManager } from "./design-preview";

/**
 * 渲染进程的后端客户端标识。
 *
 * 界面只有一个窗口，所有请求都挂在同一个 clientId 下；页面重载 / 渲染进程崩溃时
 * 主进程调 backend.releaseClient() 回收它名下的会话，避免 worker 跑着却再没人能连上。
 */
export const RENDERER_CLIENT_ID = "renderer";

/** 桌面版传输层：渲染进程的 request 走 ipcMain.handle，推送走 webContents.send */
export function registerIpc(
	backend: Backend,
	getWindow: () => BrowserWindow | undefined,
	getBrowser: (win: BrowserWindow) => BrowserManager | undefined,
	isAppUrl: (url: string) => boolean,
	restartForAppUpdate: (installer: string) => void,
	confirmDesignPreview?: (target: DesignTarget) => Promise<boolean>,
): void {
	const requireAppFrame = (event: IpcMainInvokeEvent): BrowserWindow => {
		const win = getWindow();
		if (!win || win.isDestroyed() || event.sender !== win.webContents ||
			event.senderFrame !== win.webContents.mainFrame || !isAppUrl(event.senderFrame.url)) {
			throw new Error("IPC 请求必须来自 FloWork 应用主框架。");
		}
		return win;
	};

	const checkAppUpdate = createAppUpdateChecker(app.getVersion(), net.fetch);
	const supportsAppUpdate = app.isPackaged && process.platform === "win32" && process.arch === "x64" && !process.argv.includes("--smoke");
	const updates = new AppUpdateDownload({
		directory: join(app.getPath("userData"), "app-update-cache"),
		publish: (state) => {
			const win = getWindow();
			if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(APP_UPDATE_CHANNELS.changed, state);
		},
		logError: (error) => logError("app-update", error),
	});
	ipcMain.handle(APP_UPDATE_CHANNELS.check, async (event, manual: unknown): Promise<AppUpdateResult> => {
		requireAppFrame(event);
		if (!supportsAppUpdate) return { status: "unsupported" };
		const result = await checkAppUpdate(manual === true);
		void updates.prepare(result, manual === true).catch((error) => logError("app-update", error));
		return result.status === "available" ? { status: "available", version: result.version, current: result.current } : result;
	});
	ipcMain.handle(APP_UPDATE_CHANNELS.status, (event) => {
		requireAppFrame(event);
		return updates.status();
	});
	ipcMain.handle(APP_UPDATE_CHANNELS.open, (event, version: unknown) => {
		requireAppFrame(event);
		return shell.openExternal(appReleasePage(version));
	});
	ipcMain.handle(APP_UPDATE_CHANNELS.install, (event) => {
		const win = requireAppFrame(event);
		if (!supportsAppUpdate) throw new Error("当前客户端不支持在应用内安装更新。");
		if (backend.workers.hasBusySessions()) throw new Error("有会话正在运行或等待交互，请先结束任务再重启安装。");
		return updates.install(async (version) => {
			const answer = await dialog.showMessageBox(win, {
				type: "question", buttons: ["稍后", "重启安装"], defaultId: 0, cancelId: 0,
				message: `重启 FloWork 并安装 v${version}？`,
				detail: "终端连接会关闭，请先保存尚未提交的输入和编辑。FloWork 关闭后，Windows 安装器会显示进度，安装完成后会重新打开 FloWork。",
			});
			return answer.response === 1 && !win.isDestroyed();
		}, restartForAppUpdate);
	});

	// 请求与推送都先序列化成字符串再跨进程：contextBridge 只允许 1000 层嵌套，
	// 而会话树这种「每多一条记录就深一层」的数据很容易越界（实测 330 层左右就报错）。
	// 将结果序列化后跨 contextBridge，避免长会话树触发对象嵌套深度限制。
	ipcMain.handle(ELECTRON_CHANNELS.request, async (event, method: BackendMethod, params: unknown) => {
		requireAppFrame(event);
		if (typeof method !== "string") throw new Error("无效后端请求。");
		return JSON.stringify(await backend.handle(method, params as never, RENDERER_CLIENT_ID));
	});

	ipcMain.handle(BROWSER_CHANNELS.command, (event, command: unknown) => {
		const manager = getBrowser(requireAppFrame(event));
		if (!manager) throw new Error("浏览器窗口不可用。");
		return manager.command(command);
	});

	const designs = new WeakMap<BrowserWindow, DesignPreviewManager>();
	ipcMain.handle(DESIGN_PREVIEW_CHANNELS.command, (event, command: unknown) => {
		const win = requireAppFrame(event);
		let manager = designs.get(win);
		if (!manager) {
			// 遮挡通知与历史预览的清理不应启动新访客会话。
			if (!command || typeof command !== "object" || (command as { type?: unknown }).type !== "open") return;
			manager = new DesignPreviewManager(win, backend.projects, confirmDesignPreview);
			designs.set(win, manager);
		}
		return manager.command(command);
	});
	ipcMain.handle(DESIGN_PREVIEW_CHANNELS.capture, (event, owner: unknown) => {
		const manager = designs.get(requireAppFrame(event));
		if (!manager) throw new Error("请先启用设计实时预览。");
		return manager.capture(owner);
	});
	ipcMain.handle(DESIGN_PREVIEW_CHANNELS.exportPdf, (event, owner: unknown) => {
		const manager = designs.get(requireAppFrame(event));
		if (!manager) throw new Error("请先启用设计实时预览。");
		return manager.exportPdf(owner);
	});
	ipcMain.handle(DESIGN_PREVIEW_CHANNELS.pickElement, (event, owner: unknown) => {
		const manager = designs.get(requireAppFrame(event));
		if (!manager) throw new Error("请先启用设计实时预览。");
		return manager.pickElement(owner);
	});

	// 自绘标题栏的窗口按钮（Windows / Linux 上标题栏里是自绘按钮）
	ipcMain.handle(ELECTRON_CHANNELS.windowControl, (event, action: string) => {
		const win = requireAppFrame(event);
		if (action === "minimize") win.minimize();
		else if (action === "toggleMaximize") (win.isMaximized() ? win.unmaximize() : win.maximize());
		else if (action === "close") win.close();
	});

	// 界面主题：同步 nativeTheme（影响原生控件与系统深浅色判断）并更新窗口背景色
	ipcMain.handle(ELECTRON_CHANNELS.theme, (event, mode: unknown) => {
		if (mode !== "dark" && mode !== "light" && mode !== "system") throw new Error("无效主题。");
		const win = requireAppFrame(event);
		nativeTheme.themeSource = mode;
		win.setBackgroundColor(windowColor(nativeTheme.shouldUseDarkColors));
	});

	ipcMain.handle("flowork:notify:show", (event, payload: unknown) => {
		requireAppFrame(event);
		if (!Notification.isSupported() || !payload || typeof payload !== "object") return;
		const { title, body } = payload as { title?: unknown; body?: unknown };
		if (typeof title !== "string" || typeof body !== "string" || !title.trim() || !body.trim() || title.length > 120 || body.length > 1000) return;
		new Notification({ title: title.trim(), body: body.trim() }).show();
	});

	backend.onPush((push) => {
		const win = getWindow();
		if (win && !win.isDestroyed()) win.webContents.send(ELECTRON_CHANNELS.push, JSON.stringify(push));
	});
}
