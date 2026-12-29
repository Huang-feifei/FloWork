import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, nativeTheme, safeStorage, shell } from "electron";
import appPackage from "../../package.json";
import { windowColor } from "@shared/window-colors";
import { Backend } from "../core/backend";
import { BrowserManager } from "./browser";
import { RemoteDesktopController } from "./remote-desktop";
import { registerDesignPreviewScheme } from "./design-preview";
import { registerIpc, RENDERER_CLIENT_ID } from "./ipc";
import { logError, logLine, currentLogFile } from "./log";
import { runSmokeTest } from "./smoke";
import { runUIScreenshot } from "./screenshot";
import { spawnUtilityWorker } from "./spawn";

const isSmoke = process.argv.includes("--smoke");
const isUIShot = process.argv.includes("--ui-screenshot");
// 测试和截图隔离 Electron 自身的数据，不读取真实用户的缓存。
if (process.env.FLOWORK_DATA_DIR) app.setPath("userData", join(process.env.FLOWORK_DATA_DIR, "electron"));
if (isUIShot && (app.isPackaged || !process.env.FLOWORK_DATA_DIR)) throw new Error("界面截图仅支持隔离数据目录下的未打包应用");

// 主进程的未捕获异常必须留痕：默认行为会直接弹崩溃框或静默退出，用户拿不到任何线索。
process.on("uncaughtException", (error) => logError("main", error));
process.on("unhandledRejection", (reason) => logError("main", reason));

// 单实例：projects.json / hosts.json / databases.json 的写入队列都在进程内，两个实例会互相覆盖。
// smoke / 截图模式要能与已打开的正式实例并存，因此跳过锁。
const primaryInstance = isSmoke || isUIShot ? true : app.requestSingleInstanceLock();
if (!primaryInstance) {
	// app.exit 会立即终止进程；下面的初始化不会再执行，这里只留一行日志便于排查。
	logLine("main", "已有 FloWork 实例在运行，本次启动退出");
	app.exit(0);
}
registerDesignPreviewScheme();

let mainWindow: BrowserWindow | undefined;
/** 渲染进程连续崩溃次数：只用于阻止「重载→再崩」的无限弹框循环 */
let rendererCrashes = 0;
const browsers = new WeakMap<BrowserWindow, BrowserManager>();

/** 开发模式下的窗口图标；打包后 exe 图标由 electron-builder 从 build/icon.ico 设置，窗口自动沿用 */
const windowIcon = (() => {
	const candidate = join(import.meta.dirname, "../../build/icon.ico");
	return existsSync(candidate) ? candidate : undefined;
})();

/** 应用自身地址：开发模式是 Vite dev server，生产是打包进 asar 的 index.html */
const devUrl = process.env.ELECTRON_RENDERER_URL;
const appUrl = devUrl ?? pathToFileURL(join(import.meta.dirname, "../renderer/index.html")).href;

/** 只允许 http/https 交给系统浏览器：页面里的链接与 OAuth 跳转都可能带 file:、自定义 scheme 等协议 */
function openExternalIfAllowed(url: string): void {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		console.warn(`[flowork] 已拒绝打开无法解析的链接：${url}`);
		return;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		console.warn(`[flowork] 已拒绝打开非 http(s) 链接：${url}`);
		return;
	}
	void shell.openExternal(parsed.toString());
}

/** 页面导航是否留在应用自身：生产只认那一个本地文件，开发认 Vite dev server 的同源地址 */
function isAppUrl(url: string): boolean {
	try {
		const target = new URL(url);
		const self = new URL(appUrl);
		if (self.protocol === "file:") return target.protocol === "file:" && target.pathname === self.pathname;
		return target.origin === self.origin;
	} catch {
		return false;
	}
}

// 不让旧版的独立内核发布凭据继承到 Pi / 数据库等子进程。
delete process.env.FLOWORK_KERNEL_GITHUB_TOKEN;

const remoteDesktop = new RemoteDesktopController();
const backend = new Backend({
	shell: "electron",
	version: app.getVersion(),
	spawnWorker: spawnUtilityWorker,
	remoteStaticDir: join(app.getAppPath(), "resources/remote-pwa"),
	remoteDesktop: {
		supported: remoteDesktop.supported,
		captureScreen: () => remoteDesktop.capture(),
		injectInput: (event) => remoteDesktop.inject(event),
		dispose: () => remoteDesktop.dispose(),
	},
	piVersion: appPackage.dependencies["@earendil-works/pi-coding-agent"],
	pickFolder: async () => {
		const options = { properties: ["openDirectory" as const] };
		const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
		return result.canceled ? null : (result.filePaths[0] ?? null);
	},
	pickFolders: async () => {
		const options = { properties: ["openDirectory" as const, "multiSelections" as const] };
		const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
		return result.canceled ? [] : result.filePaths;
	},
	// 挑选 SSH 私钥文件
	pickFile: async () => {
		const options = {
			properties: ["openFile" as const],
			filters: [{ name: "私钥", extensions: ["pem", "key", "ppk", "*"] }],
		};
		const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
		return result.canceled ? null : (result.filePaths[0] ?? null);
	},
	// 输入框添加附件：多选文件并返回本地路径
	pickFiles: async () => {
		const options = { title: "选择要引用的文件", properties: ["openFile" as const, "multiSelections" as const] };
		const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
		return result.canceled ? [] : result.filePaths;
	},
	pickTransferFile: async () => {
		const options = { title: "选择要上传的文件", properties: ["openFile" as const] };
		const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
		return result.canceled ? null : result.filePaths[0] ?? null;
	},
	pickDatabaseFile: async () => {
		const options = { properties: ["openFile" as const], filters: [{ name: "SQLite 数据库", extensions: ["db", "sqlite", "sqlite3", "db3"] }, { name: "所有文件", extensions: ["*"] }] };
		const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
		return result.canceled ? null : (result.filePaths[0] ?? null);
	},
	// 下载远端文件时选保存位置
	pickSavePath: async (defaultName?: string) => {
		const options = { defaultPath: defaultName };
		const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
		return result.canceled || !result.filePath ? null : result.filePath;
	},
	// SSH 密码落盘前用系统加密（Windows 上是 DPAPI，绑定当前系统用户）
	secrets: {
		available: () => app.isReady() && safeStorage.isEncryptionAvailable(),
		encrypt: (plain) => safeStorage.encryptString(plain).toString("base64"),
		decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, "base64")),
	},
	// 删除走系统回收站，可恢复
	trashItem: (abs) => shell.trashItem(abs),
	// 在资源管理器中定位
	revealItem: (abs) => shell.showItemInFolder(abs),
	// 在系统终端中打开所在目录（文件则用其父目录）
	openTerminal: (abs) => {
		let dir = abs;
		try {
			if (!statSync(abs).isDirectory()) dir = dirname(abs);
		} catch {
			dir = dirname(abs);
		}
		const command = process.platform === "win32" ? "cmd.exe" : (process.env.TERMINAL ?? "x-terminal-emulator");
		const args = process.platform === "win32" ? ["/c", "start", "cmd.exe"] : [];
		spawn(command, args, { cwd: dir, detached: true, stdio: "ignore" }).unref();
	},
});

/**
 * 回收渲染进程名下的会话。
 *
 * 界面重载或崩溃后，渲染进程里的 handleId 全部作废；不释放的话 worker 会一直在后台跑，
 * 用户再也看不到它、也不能中断它。独立终端一并回收，项目默认终端仍保留。
 */
async function releaseRendererClient(reason: string): Promise<void> {
	try {
		await backend.releaseClient(RENDERER_CLIENT_ID);
		logLine("renderer", `已回收会话：${reason}`);
	} catch (error) {
		logError("renderer", error);
	}
}

function createWindow(show = true): BrowserWindow {
	const isMac = process.platform === "darwin";
	const win = new BrowserWindow({
		width: 1440,
		height: 900,
		minWidth: 1000,
		minHeight: 640,
		show: false,
		title: "FloWork",
		...(windowIcon ? { icon: windowIcon } : {}),
		// 页面渲染前可见的窗口底色，需与 styles.css 的 --color-window 一致
		backgroundColor: windowColor(nativeTheme.shouldUseDarkColors),
		autoHideMenuBar: true,
		// 自绘标题栏：整条栏为拖拽区，最小化 / 最大化 / 关闭由界面自绘（与设计稿一致），
		// 因此 Windows / Linux 不再使用系统 titleBarOverlay；macOS 保留红绿灯。
		titleBarStyle: "hidden",
		...(isMac ? { trafficLightPosition: { x: 14, y: 13 } } : {}),
		webPreferences: {
			preload: join(import.meta.dirname, "../preload/index.cjs"),
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			additionalArguments: isUIShot ? ["--flowork-ui-screenshot"] : [],
			// 隐藏的截图窗口也要提交 React 的异步视图，不能被后台帧率限制挂起。
			backgroundThrottling: !isUIShot,
		},
	});

	if (show) win.once("ready-to-show", () => win.show());

	// 一次加载完成后，任何再次触发的主动导航都等于「页面重载」：渲染进程内存里的会话句柄会全部丢失，
	// 此时必须释放它名下的会话，否则后台 worker 会一直跑着却再也无人能连上。
	let loadedOnce = false;
	win.webContents.on("did-finish-load", () => {
		loadedOnce = true;
		// 能完整加载说明界面是健康的，清零崩溃计数
		rendererCrashes = 0;
	});
	win.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
		if (!isMainFrame || isInPlace || !loadedOnce) return;
		void releaseRendererClient("页面重载");
	});

	// 渲染进程崩溃 / 被杀：先释放会话，再问用户要不要重载。
	// 连续崩溃（重载后立刻又崩）不再弹框，直接退出，避免无限循环。
	win.webContents.on("render-process-gone", async (_event, details) => {
		if (details.reason === "clean-exit") return;
		logLine("renderer", `渲染进程已退出：${details.reason}（exitCode ${details.exitCode}）`);
		await releaseRendererClient("渲染进程退出");
		if (win.isDestroyed()) return;
		rendererCrashes++;
		if (rendererCrashes > 2) {
			logLine("renderer", `连续崩溃 ${rendererCrashes} 次，退出应用`);
			app.quit();
			return;
		}
		const options = {
			type: "error" as const,
			buttons: ["退出", "重新加载界面"], defaultId: 1, cancelId: 0,
			message: "界面进程意外退出",
			detail: `原因：${details.reason}。重新加载只恢复界面，正在运行的会话已经被关闭；可从会话历史里重新打开。日志：${currentLogFile()}`,
		};
		const result = await dialog.showMessageBox(win, options);
		if (result.response === 1 && !win.isDestroyed()) win.webContents.reload();
		else app.quit();
	});

	// 外部链接（包括 OAuth 授权页）用系统浏览器打开，其它协议一律拒绝
	win.webContents.setWindowOpenHandler(({ url }) => {
		openExternalIfAllowed(url);
		return { action: "deny" };
	});

	// 页面内跳转只允许留在应用自身；其余一律拦下，能开就交给系统浏览器（避免应用窗口被导航到外部页面）
	win.webContents.on("will-navigate", (event, url) => {
		if (isAppUrl(url)) return;
		event.preventDefault();
		openExternalIfAllowed(url);
	});

	browsers.set(win, new BrowserManager(win, appUrl));
	if (devUrl) void win.loadURL(devUrl);
	else void win.loadFile(join(import.meta.dirname, "../renderer/index.html"));

	win.on("closed", () => {
		browsers.delete(win);
		if (mainWindow === win) {
			mainWindow = undefined;
			// macOS may keep the backend alive and reopen a fresh renderer later.
			void releaseRendererClient("窗口已关闭");
		}
	});
	return win;
}

app.whenReady().then(async () => {
	if (!primaryInstance) return;
	logLine("main", `启动 FloWork ${app.getVersion()}（Electron ${process.versions.electron}）`);
	registerIpc(backend, () => mainWindow, (win) => browsers.get(win), isAppUrl, restartForAppUpdate);
	mainWindow = createWindow(!isSmoke && !isUIShot);

	if (isSmoke || isUIShot) {
		const code = isUIShot ? await runUIScreenshot(mainWindow) : await runSmokeTest(backend, mainWindow);
		await backend.shutdown();
		app.exit(code);
		return;
	}

	app.on("activate", () => {
		if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
	});
});

// 第二个实例被拦住时，把已有窗口叫到前台（而不是什么都不发生）
app.on("second-instance", () => {
	const win = mainWindow;
	if (!win || win.isDestroyed()) return;
	if (win.isMinimized()) win.restore();
	win.show();
	win.focus();
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});

let quitting = false;
let installerOnQuit: string | undefined;

function restartForAppUpdate(installer: string) {
	if (quitting || installerOnQuit) throw new Error("FloWork 正在退出。");
	if (backend.workers.hasBusySessions()) throw new Error("有会话正在运行或等待交互，请先结束任务再重启安装。");
	installerOnQuit = installer;
	app.quit();
}

app.on("will-quit", (event) => {
	const installer = installerOnQuit;
	if (!installer) return;
	installerOnQuit = undefined;
	event.preventDefault();
	// 此时窗口与后端已关闭；安装器负责在安装完成后启动新版本。
	const failed = (error: unknown) => {
		logError("app-update", error);
		dialog.showErrorBox("无法启动 FloWork 更新", "请重新打开 FloWork 重试，或从 GitHub 发布页手动安装。");
		app.quit();
	};
	try {
		const child = spawn(installer, ["--updated", "--force-run"], { detached: true, stdio: "ignore", shell: false });
		child.once("error", failed);
		child.once("spawn", () => { child.unref(); app.quit(); });
	} catch (error) { failed(error); }
});
app.on("before-quit", (event) => {
	if (quitting) return;
	quitting = true;
	event.preventDefault();
	void backend.shutdown().finally(() => app.quit());
});
