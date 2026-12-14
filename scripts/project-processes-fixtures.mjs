import { copyFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const projectId = "project-processes-fixture";
const name = "本地进程验收";
const serviceFile = "project-process-service.cjs";
const windows = process.platform === "win32";

export function seedProjectProcesses(temp) {
	for (const dir of ["project", "appdata", "localappdata", "tmp"]) mkdirSync(join(temp, dir));
	const cwd = realpathSync(join(temp, "project"));
	copyFileSync(new URL(`./fixtures/${serviceFile}`, import.meta.url), join(cwd, serviceFile));
	writeFileSync(join(temp, "data", "projects.json"), JSON.stringify({ version: 1, groups: [], projects: [
		{ id: projectId, path: cwd, name, order: 0, addedAt: 1 },
	] }));
	return cwd;
}

export function projectProcessesEnvironment(temp) {
	// Retain desktop and system executable discovery, not credentials, proxies or shell hooks.
	const systemKeys = new Set([
		"path", "pathext", "systemroot", "windir", "comspec", "systemdrive", "programfiles", "programfiles(x86)", "programw6432",
		"display", "wayland_display", "xauthority", "xdg_runtime_dir", "dbus_session_bus_address", "lang", "lc_all",
	]);
	return {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => systemKeys.has(key.toLowerCase()))),
		APPDATA: join(temp, "appdata"), LOCALAPPDATA: join(temp, "localappdata"),
		TEMP: join(temp, "tmp"), TMP: join(temp, "tmp"), TMPDIR: join(temp, "tmp"),
		PI_OFFLINE: "1", FLOWORK_UI_SERVICE_NODE: process.execPath,
	};
}

async function verifyProjectProcesses({ projectId, name, command, windows }) {
	const store = window.__floworkStore;
	const panel = () => document.getElementById("fw-terminal-panel");
	const visible = (node) => node?.getClientRects().length > 0;
	const button = (label, root = panel()) => [...(root?.querySelectorAll("button") ?? [])].find((node) => node.textContent.trim() === label && visible(node));
	const dialog = (title) => [...document.querySelectorAll('[role="dialog"]')].find((node) =>
		visible(node) && document.getElementById(node.getAttribute("aria-labelledby"))?.textContent === title);
	const assert = (ok, message) => { if (!ok) throw new Error(message); };
	const until = async (check, message) => {
		const deadline = Date.now() + 12_000;
		while (Date.now() < deadline) {
			const result = check();
			if (result) return result;
			const error = panel()?.querySelector('[role="alert"]');
			if (error) throw new Error(`${message}：${error.textContent}`);
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		throw new Error(`${message}；终端面板：${panel()?.innerText ?? "未显示"}`);
	};
	const click = async (label, root) => {
		const target = await until(() => {
			const node = button(label, root?.());
			return node && !node.disabled && node;
		}, `未找到可操作的「${label}」按钮`);
		target.click();
	};

	const project = await until(() => !document.hidden && store?.getState().projects.projects.find((item) =>
		item.id === projectId && !item.hostId && !item.missing), "未从隔离数据目录加载测试项目");
	// Restore a disconnected local pane so opening the panel never launches a user's shell profile.
	localStorage.setItem("fw-terminal-layout", JSON.stringify({ version: 1, active: { panel: "fixture-tab", remote: null }, tabs: [
		{ id: "fixture-tab", cwd: project.path, root: { paneId: "fixture-pane" }, activePaneId: "fixture-pane" },
	] }));
	// Select only the project context; do not start a pi session or replace any API/store actions.
	store.setState({ view: "chat", activeProjectId: projectId, cwd: project.path });
	const indicator = () => document.querySelector('.fw-statusbar button[title^="查看本项目的托管进程"]');
	(await until(() => indicator()?.textContent.includes("· 0") && indicator(), "状态栏未显示项目进程入口")).click();
	const list = () => panel()?.querySelector('[aria-label="进程列表"]');
	await until(() => list()?.textContent.includes("本项目暂无受管理的进程"), "没有通过 IPC 加载空进程列表");
	const input = panel().querySelector('input[aria-label="前台服务命令"]');
	assert(visible(input), "未显示前台服务命令输入框");
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, command);
	input.dispatchEvent(new Event("input", { bubbles: true }));
	await click("启动");

	const row = () => [...(list()?.querySelectorAll("button") ?? [])].find((node) =>
		node.querySelector("[title]")?.title === command && node.getAttribute("aria-pressed") === "true");
	const running = await until(() => row()?.textContent.includes("运行中") && row(), "手动启动的服务未显示为运行中");
	await until(() => indicator()?.textContent.includes("· 1"), "状态栏未显示运行中的项目进程");
	const pid = Number(/\bPID ([1-9]\d*)\b/.exec(running.textContent)?.[1]);
	assert(pid > 0 && running.textContent.includes("手动启动"), "未显示有效 PID 或手动启动标记");
	const log = () => panel()?.querySelector('pre[aria-label="进程日志"]');
	const hasMarkers = () => {
		const lines = log()?.textContent.split(/\r?\n/) ?? [];
		const cwdLine = `FLOWORK_UI_SERVICE_CWD=${project.path}`;
		return visible(log()) && lines.includes("FLOWORK_UI_SERVICE_STDOUT") && lines.includes("FLOWORK_UI_SERVICE_STDERR")
			&& lines.some((line) => windows ? line.toLowerCase() === cwdLine.toLowerCase() : line === cwdLine);
	};
	await until(hasMarkers, "未显示临时项目服务的 stdout、stderr 或工作目录标记");

	const confirm = () => dialog("停止项目进程？");
	await click("停止");
	const prompt = await until(confirm, "停止操作未弹出确认框");
	assert(prompt.textContent.includes(`${name}（${project.path}）`) && prompt.textContent.includes(`PID：${pid}`)
		&& prompt.textContent.includes(`命令：${command}`), "停止确认框没有标明项目、PID 和命令");
	await click("取消", confirm);
	await until(() => !confirm() && row()?.textContent.includes("运行中") && button("停止")?.disabled === false, "取消停止后服务没有保持运行");
	await click("停止");
	await until(confirm, "再次停止未弹出确认框");
	await click("停止进程", confirm);
	const exited = () => !confirm() && row()?.textContent.includes("已退出") && row().textContent.includes(`PID ${pid}`)
		&& row().textContent.includes("退出码 —") && !button("停止") && hasMarkers();
	await until(exited, "确认停止后未显示同一 PID 的退出状态，或历史日志丢失");
	await until(() => indicator()?.textContent.includes("· 0"), "停止后状态栏未刷新");

	// Compare the visible picker with the backend's actual local inventory; do not stub it or submit the dialog.
	const shells = JSON.parse(await window.floworkTransport.request("terminal.shells", undefined));
	assert(Array.isArray(shells) && shells[0] === "default" && (windows ? shells.includes("cmd") : shells.length === 1),
		"本地 terminal.shells IPC 返回了不符合平台的列表");
	await click("终端");
	const create = await until(() => panel()?.querySelector('button[aria-label="新建终端连接"]'), "未找到新建终端入口");
	create.click();
	const connection = () => dialog("新建终端连接");
	const modal = await until(connection, "未打开新建终端弹窗");
	assert(modal.querySelector('input')?.value === project.path, "新建终端弹窗未使用临时项目目录");
	const shellPicker = () => [...modal.querySelectorAll("select")].find((select) =>
		[...select.labels].some((label) => label.firstElementChild?.textContent === "Shell"));
	if (windows) {
		const select = await until(() => {
			const node = shellPicker();
			return visible(node) && !node.disabled && node;
		}, "新建终端弹窗中没有可用的 Shell 选择器");
		const options = [...select.options];
		assert(JSON.stringify(options.map((option) => option.value)) === JSON.stringify(shells)
			&& options.every((option) => !option.disabled && option.textContent.trim())
			&& select.value === "default", "Shell 选项与 IPC 列表不一致，或未默认选中「默认」");
		select.focus();
		assert(document.activeElement === select, "Shell 选择器无法获得键盘焦点");
	} else {
		assert(!shellPicker(), "仅支持默认 Shell 的平台不应显示 Shell 选择器");
	}
	await click("取消", connection);
	await until(() => !connection(), "取消后新建终端弹窗没有关闭");
	await click("项目进程");
	await until(exited, "重新打开项目进程页签后未保留最终状态和日志");
}

const node = windows ? "%FLOWORK_UI_SERVICE_NODE%" : "$FLOWORK_UI_SERVICE_NODE";
const command = `"${node}" "${serviceFile}"`;
export const projectProcessesRegression = `(${verifyProjectProcesses.toString()})(${JSON.stringify({ projectId, name, command, windows })})`;
