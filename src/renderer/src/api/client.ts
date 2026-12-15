/** 基于 Transport 的类型化 API，界面只通过这里访问后端 */
import type {
	ApprovalMode,
	ProjectPatch,
	BackendMethod,
	BackendMethods,
	BackendPush,
	CommandResult,
	ServiceCommand,
	SessionCommand,
	SshHostInput,
} from "@shared/protocol";
import type { PortForwardInput } from "@shared/port-forward";
import { transport } from "./transport";

function call<M extends BackendMethod>(method: M, params: BackendMethods[M]["params"]): Promise<BackendMethods[M]["result"]> {
	return transport.request(method, params) as Promise<BackendMethods[M]["result"]>;
}

export const api = {
	memory: {
		get: (root: string) => call("memory.get", { root }),
		save: (root: string, content: string, expectedRevision: string) => call("memory.save", { root, content, expectedRevision }),
	},
	info: () => call("app.info", undefined),
	database: {
		list: () => call("database.list", undefined),
		save: (input: import("@shared/database").DatabaseInput, id?: string) => call("database.save", { input, id }),
		remove: (id: string) => call("database.remove", { id }),
		test: (input: import("@shared/database").DatabaseInput, id?: string) => call("database.test", { input, id }),
		pickFile: () => call("database.pickFile", undefined),
		tables: (connectionId: string) => call("database.tables", { connectionId }),
		browse: (params: import("@shared/database").DatabaseBrowseParams) => call("database.browse", params),
		query: (params: import("@shared/database").DatabaseQueryParams) => call("database.query", params),
		prepareWrite: (connectionId: string, sql: string) => call("database.prepareWrite", { connectionId, sql }),
		cancel: () => call("database.cancel", undefined),
		history: (connectionId: string) => call("database.history", { connectionId }),
		clearHistory: (connectionId: string) => call("database.clearHistory", { connectionId }),
		saved: (connectionId: string) => call("database.saved", { connectionId }),
		saveQuery: (connectionId: string, name: string, sql: string) => call("database.saveQuery", { connectionId, name, sql }),
		removeQuery: (id: string) => call("database.removeQuery", { id }),
	},
	pickFolder: () => call("app.pickFolder", undefined),
	pickFolders: () => call("app.pickFolders", undefined),
	projects: {
		get: () => call("projects.get", undefined),
		add: (paths: string[], groupId?: string) => call("projects.add", { paths, groupId }),
		update: (id: string, patch: ProjectPatch) => call("projects.update", { id, patch }),
		remove: (id: string) => call("projects.remove", { id }),
		touch: (id: string) => call("projects.touch", { id }),
		move: (ids: string[], pinned: boolean, groupId: string | null) => call("projects.move", { ids, pinned, groupId }),
		groupCreate: (name: string) => call("projects.groupCreate", { name }),
		groupUpdate: (id: string, patch: { name?: string; collapsed?: boolean }) => call("projects.groupUpdate", { id, ...patch }),
		groupRemove: (id: string) => call("projects.groupRemove", { id }),
		discover: () => call("projects.discover", undefined),
		addRemote: (hostId: string, path: string, name?: string) => call("projects.addRemote", { hostId, path, name }),
	},
	/** SSH 主机管理 */
	hosts: {
		list: () => call("hosts.get", undefined),
		add: (input: SshHostInput) => call("hosts.add", input),
		update: (id: string, patch: Partial<SshHostInput>) => call("hosts.update", { id, patch }),
		remove: (id: string) => call("hosts.remove", { id }),
		test: (id: string) => call("hosts.test", { id }),
		listDirs: (id: string, path?: string) => call("hosts.listDirs", { id, path }),
		pickKey: () => call("hosts.pickKey", undefined),
		inspectKey: (id: string) => call("hosts.inspectKey", { id }),
		acceptKey: (id: string, fingerprints: string[]) => call("hosts.acceptKey", { id, fingerprints }),
	},
	/** 服务器目录：按主机 + 绝对路径操作，不受项目根限制 */
	server: {
		list: (hostId: string, path?: string) => call("server.list", { hostId, path }),
		read: (hostId: string, path: string) => call("server.read", { hostId, path }),
		write: (hostId: string, path: string, content: string, expectedMtime?: number) => call("server.write", { hostId, path, content, expectedMtime }),
		create: (hostId: string, path: string, type: "file" | "dir") => call("server.create", { hostId, path, type }),
		rename: (hostId: string, path: string, name: string) => call("server.rename", { hostId, path, name }),
		remove: (hostId: string, path: string) => call("server.delete", { hostId, path }),
		move: (hostId: string, path: string, targetDir: string) => call("server.move", { hostId, path, targetDir }),
		upload: (hostId: string, dir: string, name: string, dataBase64: string) => call("server.upload", { hostId, dir, name, dataBase64 }),
		download: (hostId: string, path: string) => call("server.download", { hostId, path }),
		exportToLocal: (hostId: string, path: string, targetPath: string) => call("server.exportToLocal", { hostId, path, targetPath }),
		monitor: (hostId: string) => call("server.monitor", { hostId }),
	},
	transfers: {
		list: () => call("transfers.list", undefined),
		pickUpload: (hostId: string, remoteDir: string) => call("transfers.pickUpload", { hostId, remoteDir }),
		pickDownload: (hostId: string, remotePath: string) => call("transfers.pickDownload", { hostId, remotePath }),
		copy: (hostId: string, source: string, targetDir: string) => call("transfers.copy", { hostId, source, targetDir }),
		cancel: (id: string) => call("transfers.cancel", { id }),
		retry: (id: string) => call("transfers.retry", { id }),
	},
	forwards: {
		list: () => call("forwards.list", undefined),
		create: (input: PortForwardInput) => call("forwards.create", { input }),
		remove: (id: string) => call("forwards.remove", { id }),
		start: (id: string) => call("forwards.start", { id }),
		stop: (id: string) => call("forwards.stop", { id }),
	},
	monitor: {
		snapshots: (hostIds: string[]) => call("monitor.snapshots", { hostIds }),
	},
	pickSavePath: (defaultName?: string) => call("app.pickSavePath", { defaultName }),
	listWorkspace: (root: string, path?: string) => call("workspace.list", { root, path }),
	readWorkspaceFile: (root: string, path: string) => call("workspace.read", { root, path }),
	readWorkspaceImage: (root: string, path: string) => call("workspace.image", { root, path }),
	writeWorkspaceFile: (root: string, path: string, content: string, expectedMtime?: number) =>
		call("workspace.write", { root, path, content, expectedMtime }),
	searchWorkspace: (root: string, query: string, options: { limit?: number; fresh?: boolean } = {}) =>
		call("workspace.search", { root, query, ...options }),
	renameWorkspaceEntry: (root: string, path: string, name: string) => call("workspace.rename", { root, path, name }),
	createWorkspaceEntry: (root: string, path: string, type: "file" | "dir") => call("workspace.create", { root, path, type }),
	deleteWorkspaceEntry: (root: string, path: string) => call("workspace.delete", { root, path }),
	moveWorkspaceEntry: (root: string, path: string, targetDir: string) => call("workspace.move", { root, path, targetDir }),
	revealWorkspaceEntry: (root: string, path: string) => call("workspace.reveal", { root, path }),
	openTerminalAt: (root: string, path: string) => call("workspace.openTerminal", { root, path }),
	servePreview: (root: string) => call("preview.serve", { root }),
	design: {
		list: (projectId: string) => call("design.list", { projectId }),
		templates: () => call("design.templates", undefined),
		create: (projectId: string, name: string, templateId?: string) => call("design.create", { projectId, name, ...(templateId === undefined ? {} : { templateId }) }),
		system: (projectId: string, name: string) => call("design.system", { projectId, name }),
		applyTemplate: (projectId: string, name: string, templateId: string) => call("design.applyTemplate", { projectId, name, templateId }),
		restoreBackup: (projectId: string, name: string) => call("design.restoreBackup", { projectId, name }),
		target: (projectId: string, name: string, frameId: string) => call("design.target", { projectId, name, frameId }),
		read: (projectId: string, name: string) => call("design.read", { projectId, name }),
		thumbnail: (projectId: string, name: string, snapshot: string) => call("design.thumbnail", { projectId, name, snapshot }),
	},

	services: {
		list: (projectId: string) => call("services.list", { projectId }),
		start: (projectId: string, command: string) => call("services.start", { projectId, command }),
		stop: (projectId: string, id: string) => call("services.stop", { projectId, id }),
		log: (projectId: string, id: string) => call("services.log", { projectId, id }),
	},
	service: <C extends ServiceCommand>(command: C) => call("service.send", command) as Promise<CommandResult<C>>,

	openSession: (cwd: string, approvalMode?: ApprovalMode, sessionPath?: string) =>
		call("session.open", { cwd, approvalMode, sessionPath }),
	session: <C extends SessionCommand>(handleId: string, command: C) =>
		call("session.send", { handleId, command }) as Promise<CommandResult<C>>,
	closeSession: (handleId: string) => call("session.close", { handleId }),
	sessions: {
		rename: (cwd: string, path: string, name: string) => call("sessions.rename", { cwd, path, name }),
		delete: (cwd: string, path: string) => call("sessions.delete", { cwd, path }),
	},

	/** 项目默认窗格可重连已有 PTY；独立窗格始终有各自的 PTY。 */
	terminal: {
		shells: () => call("terminal.shells", undefined),
		open: (cwd: string, cols: number, rows: number, hostId?: string, isolated?: boolean, shell?: BackendMethods["terminal.open"]["params"]["shell"]) =>
			call("terminal.open", { cwd, cols, rows, hostId: hostId ?? null, isolated, ...(shell ? { shell } : {}) }),
		write: (terminalId: string, data: string) => call("terminal.write", { terminalId, data }),
		resize: (terminalId: string, cols: number, rows: number) => call("terminal.resize", { terminalId, cols, rows }),
		close: (terminalId: string) => call("terminal.close", { terminalId }),
	},

	authAnswer: (flowId: string, promptId: string, value?: string, cancel?: boolean) =>
		call("auth.answer", { flowId, promptId, value, cancel }),
	authCancel: (flowId: string) => call("auth.cancel", { flowId }),

	onPush: (listener: (push: BackendPush) => void) => transport.onPush(listener),
	/** 图片生成：模型来自 models.json 里各供应商声明的 imageModels */
	images: {
		models: () => call("images.models", undefined),
		generate: (params: BackendMethods["images.generate"]["params"]) => call("images.generate", params),
		list: () => call("images.list", undefined),
		read: (id: string) => call("images.read", { id }),
		remove: (id: string) => call("images.remove", { id }),
		clear: () => call("images.clear", undefined),
	},
};

/** 主机密钥变化的错误：返回 hostId（错误文本以内部前缀开头） */
export function hostKeyErrorHost(error: unknown): string | null {
	const text = error instanceof Error ? error.message : String(error);
	const m = /FLOWORK_HOST_KEY_CHANGED:([\w-]+)/.exec(text);
	return m ? (m[1] ?? null) : null;
}

let onHostKeyChanged: ((hostId: string) => void) | undefined;
/** store 注册：任何地方格式化到主机密钥错误时，弹出处理对话框 */
export function setHostKeyChangedHandler(handler: (hostId: string) => void): void {
	onHostKeyChanged = handler;
}

export function errorText(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	const hostId = hostKeyErrorHost(raw);
	if (hostId) {
		onHostKeyChanged?.(hostId);
		return "服务器的主机密钥与本机记录不一致，请在弹出的对话框中核对指纹";
	}
	const text = raw;
	// 去掉 Electron IPC 的包装前缀
	return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}
