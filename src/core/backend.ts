/**
 * 后端核心：处理来自界面的请求，管理 worker，向界面推送事件。
 * 由 Electron 主进程承载，通过 IPC 服务桌面界面；测试可注入隔离的宿主能力。
 */
import {
	type AppInfo,
	type DiscoveredProject,
	type ProjectsState,
	type SessionSummary,
	type BackendMethod,
	type BackendMethods,
	type BackendPush,
	CONFIG_MUTATING_COMMANDS,
	RESOURCE_MUTATING_COMMANDS,
	type ServiceCommand,
	type SshHost,
	type SshTestResult,
} from "@shared/protocol";
import { imageMimeType, MAX_MARKDOWN_IMAGE_BYTES } from "@shared/image";
import { attachLocalFiles } from "./attachments";
import { isDirectory } from "./fs";
import { DatabaseManager } from "./database";
import type { DatabaseBrowseParams, DatabaseInput, DatabaseQueryParams } from "@shared/database";
import { addDesignAnnotation, applyDesignSystem, createDesignDocument, designProjectRoot, exportDesignArchive, getDesignSystemState, importDesignArchive, listDesignAnnotations, listDesignDocuments, listDesignVersions, readDesignDocument, readDesignFrameTarget, readDesignThumbnail, removeDesignAnnotation, restoreDesignSystemBackup, restoreDesignVersion, saveDesignVersion, updateDesignAnnotation } from "./design-documents";
import { HostMonitorScheduler } from "./host-monitor-scheduler";
import { REMOTE_MONITOR_HOST_LIMIT } from "@shared/remote-monitor";
import { PortForwardManager } from "./port-forward";
import { SftpSubsystemUnavailableError } from "./sftp-client";
import { SftpTransferManager } from "./sftp-transfer";
import { TerminalExtrasManager } from "./terminal-extras";
import { clearImages, generateImages, listImageModels, listImages, readImage, removeImage } from "./image-gen";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { acceptHostKey, inspectHostKey } from "./host-key";
import { OpsPathMap } from "./ops-paths";
import { HostStore, type SecretCodec } from "./hosts";
import { getPiAgentDir, getPiCliSessionsDir } from "./paths";
import { PreviewServer } from "./preview-server";
import { ProjectStore, samePath } from "./projects";
import { ProjectMemoryStore } from "./project-memory";
import * as remoteFs from "./remote-fs";
import { probeHost, sshBinary, sshRun } from "./ssh";
import { ProjectServiceManager } from "./project-services";
import { BrowserUseRuntime } from "./browser-use";
import { GitService } from "./git";
import { listCheckpoints, restoreCheckpoint } from "./checkpoints";
import { KnowledgeStore } from "./knowledge";
import { AgentCenterStore } from "./agents";
import { TeamStore } from "./teams";
import { AutomationManager } from "./automation";
import { RemoteAccessManager } from "./remote-access";
import { GithubService } from "./github";
import { ReleaseService } from "./release";
import type { RemoteInputEvent, RemoteScreenFrame } from "@shared/remote";
import { validateProjectServiceCommand } from "../worker/project-service-command";
import { TerminalManager } from "./terminal";
import {
	createWorkspaceEntry,
	deleteWorkspaceEntry,
	listWorkspaceDir,
	moveWorkspaceEntry,
	readWorkspaceFile,
	readWorkspaceImage,
	renameWorkspaceEntry,
	resolveInside,
	searchWorkspaceFiles,
	writeWorkspaceFile,
} from "./workspace-fs";
import { WorkerManager } from "./worker-manager";
import type { WorkerSpawner } from "./worker-process";

export interface BackendHost {
	shell: AppInfo["shell"];
	version: string;
	spawnWorker: WorkerSpawner;
	/** 桌面应用内置的 Pi 版本。 */
	piVersion?: string;
	/** 系统原生文件夹对话框 */
	pickFolder?: () => Promise<string | null>;
	/** 系统原生文件夹对话框（多选） */
	pickFolders?: () => Promise<string[]>;
	/** 把文件 / 文件夹移入系统回收站；隔离测试可不提供 */
	trashItem?: (absPath: string) => Promise<void>;
	/** 在系统文件管理器中定位 */
	revealItem?: (absPath: string) => void;
	/** 在系统终端中打开目录 */
	openTerminal?: (absDir: string) => void;
	/** 系统原生文件选择对话框（挑选 SSH 私钥） */
	pickFile?: () => Promise<string | null>;
	/** 系统原生文件选择对话框（多选，用于输入框附件引用） */
	pickFiles?: () => Promise<string[]>;
	/** 远程访问静态页面目录（打包后位于 app.asar/resources/remote-pwa）。 */
	remoteStaticDir?: string;
	/** 桌面版远程画面与键鼠输入；测试或非 Windows 环境可不提供。 */
	remoteDesktop?: {
		supported: boolean;
		captureScreen: () => Promise<RemoteScreenFrame>;
		injectInput: (event: RemoteInputEvent) => Promise<void>;
		dispose: () => void;
	};
	/** SFTP 上传的本地来源由系统对话框选定。 */
	pickTransferFile?: () => Promise<string | null>;
	/** SQLite 文件选择，与 SSH 私钥过滤器分开。 */
	pickDatabaseFile?: () => Promise<string | null>;
	/** 系统「保存到」对话框（下载远端文件用） */
	pickSavePath?: (defaultName?: string) => Promise<string | null>;
	/** 系统级加密（Windows DPAPI / macOS 钥匙串 / libsecret），用于落盘的 SSH 密码 */
	secrets?: SecretCodec;
}

type PushListener = (push: BackendPush) => void;

export class Backend {
	readonly workers: WorkerManager;
	readonly projects = new ProjectStore();
	private readonly memory = new ProjectMemoryStore();
	readonly hosts: HostStore;
	readonly databases: DatabaseManager;
	/** 默认终端随项目保留；显式独立窗格在渲染器断开时回收。 */
	readonly terminals: TerminalManager;
	private readonly monitor: HostMonitorScheduler;
	private readonly transfers: SftpTransferManager;
	private readonly forwards: PortForwardManager;
	private readonly terminalExtras: TerminalExtrasManager;
	private readonly listeners = new Set<PushListener>();
	/** clientId → 该客户端打开的会话，客户端断开时一并关闭 */
	private readonly clientSessions = new Map<string, Set<string>>();
	/** `${clientId}\0${requestId}` → 正在等待的图片生成请求，支持并发与单独取消 */
	private readonly imageGenerations = new Map<string, AbortController>();
	/** 运维会话：本地占位目录 ⇄ 远程路径 */
	private readonly opsPaths = new OpsPathMap();
	/** handleId → 运维会话（用于把 worker 返回的状态里的路径换回远程路径） */
	private readonly opsHandles = new Set<string>();
	/** 本地预览服务：把项目根以只读 HTTP 暴露给内置浏览器 */
	private readonly preview = new PreviewServer();
	private readonly browserUse = new BrowserUseRuntime();
	private readonly git: GitService;
	private readonly knowledge: KnowledgeStore;
	private readonly agents: AgentCenterStore;
	private readonly teams: TeamStore;
	private readonly automation: AutomationManager;
	private readonly remote: RemoteAccessManager;
	private readonly github: GithubService;
	private readonly release: ReleaseService;
	private readonly projectServices = new ProjectServiceManager((projectId) => this.push({ type: "project_services_changed", projectId }));
	private readonly removingProjects = new Set<string>();

	constructor(private readonly host: BackendHost) {
		this.hosts = new HostStore(undefined, host.secrets);
		this.databases = new DatabaseManager(this.hosts, host.secrets);
		this.git = new GitService((id) => this.projects.findById(id));
		this.knowledge = new KnowledgeStore((id) => this.projects.findById(id));
		this.agents = new AgentCenterStore((id) => this.projects.findById(id));
		this.teams = new TeamStore();
		this.workers = new WorkerManager(host.spawnWorker, (event) => this.push({ type: "auth", event }));
		this.automation = new AutomationManager({
			lookupProject: async (id) => {
				const project = await this.projects.findById(id);
				return project ? { id: project.id, name: project.name ?? project.path, path: project.path, hostId: project.hostId, missing: project.missing } : undefined;
			},
			workers: this.workers,
			changed: () => this.push({ type: "automation_changed" }),
			notice: (level, text) => this.push({ type: "automation_notice", level, text }),
		});
		this.github = new GithubService((id) => this.projects.findById(id), host.secrets);
		this.release = new ReleaseService((id) => this.projects.findById(id), this.github);
		this.remote = new RemoteAccessManager({
			version: host.version,
			staticDir: host.remoteStaticDir ?? join(import.meta.dirname, "../../resources/remote-pwa"),
			projects: async () => (await this.projects.get()).projects.filter((project) => !project.hostId && !project.missing).map((project) => ({ id: project.id, name: project.name ?? project.path, path: project.path })),
			openSessions: async () => this.workers.openSessionStates(),
			dispatch: (method, params, clientId) => this.handle(method as BackendMethod, params as never, clientId),
			push: (listener) => this.onPush(listener),
			releaseClient: (clientId) => this.releaseClient(clientId),
			changed: () => this.push({ type: "remote_changed" }),
			desktopSupported: !!host.remoteDesktop?.supported,
			captureScreen: host.remoteDesktop ? () => host.remoteDesktop!.captureScreen() : undefined,
			injectInput: host.remoteDesktop ? (event) => host.remoteDesktop!.injectInput(event) : undefined,
		});
		this.monitor = new HostMonitorScheduler((id) => this.hosts.require(id));
		this.transfers = new SftpTransferManager({ resolveHost: (id) => this.hosts.require(id) });
		this.forwards = new PortForwardManager(this.hosts);
		this.terminalExtras = new TerminalExtrasManager({ isTerminalActive: (id) => this.terminals.has(id) });
		this.terminals = new TerminalManager(
			(push) => {
				if (push.type === "terminal_data") this.terminalExtras.output(push.terminalId, push.data);
				this.push(push);
			},
			(id) => this.hosts.require(id),
			(id) => void this.terminalExtras.terminalEnded(id).catch(() => console.error("[flowork] 终端日志无法完成关闭")),
		);
	}

	/**
	 * 界面传来的 cwd（远程项目即服务器路径）→ worker 使用的 cwd。
	 * 远程项目返回本地占位目录与主机；本地项目原样返回。
	 */
	private async workerCwd(cwd: string): Promise<{ cwd: string; host?: SshHost }> {
		const host = await this.hostOf(cwd);
		if (!host) return { cwd };
		return { cwd: this.opsPaths.register(host.id, cwd), host };
	}

	/** worker 返回的结果里如有 SessionState，把占位目录换回远程路径 */
	private fromWorker(handleId: string, result: unknown): unknown {
		if (!this.opsHandles.has(handleId) || !result || typeof result !== "object") return result;
		const r = result as { cwd?: unknown; ops?: unknown; state?: unknown };
		if (r.ops && typeof r.cwd === "string") return this.opsPaths.state(result as never);
		if (r.state && typeof r.state === "object") return { ...r, state: this.opsPaths.state(r.state as never) };
		return result;
	}

	/** 项目根路径 → 所属 SSH 主机；本地项目返回 undefined */
	private async hostOf(root: string): Promise<SshHost | undefined> {
		const project = await this.projects.findByPath(root);
		if (!project?.hostId) return undefined;
		return this.hosts.require(project.hostId);
	}

	private async startProjectService(projectId: string, command: string, source: "agent" | "user") {
		validateProjectServiceCommand(command);
		const { projects } = await this.projects.get();
		const project = projects.find((item) => item.id === projectId);
		if (!project || project.hostId || project.missing || this.removingProjects.has(projectId)) throw new Error("仅支持已导入、未移除的本地项目");
		return this.projectServices.start(project.id, project.path, command, source);
	}

	onPush(listener: PushListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private push(push: BackendPush): void {
		for (const listener of this.listeners) listener(push);
	}

	async handle<M extends BackendMethod>(
		method: M,
		params: BackendMethods[M]["params"],
		clientId = "default",
	): Promise<BackendMethods[M]["result"]> {
		return (await this.dispatch(method, params, clientId)) as BackendMethods[M]["result"];
	}

	private async dispatch(method: BackendMethod, rawParams: unknown, clientId: string): Promise<unknown> {
		switch (method) {
			case "browserUse.runtime": {
				const params = rawParams as BackendMethods["browserUse.runtime"]["params"];
				return this.browserUse.request(params?.action);
			}
			case "app.info":
				return {
					version: this.host.version,
					versions: { ...process.versions, pi: this.host.piVersion },
					agentDir: getPiAgentDir(),
					shell: this.host.shell,
					ssh: sshBinary(),
				} satisfies AppInfo;
			case "app.pickFiles":
				if (!this.host.pickFiles) throw new Error("当前外壳不支持系统文件对话框");
				return this.host.pickFiles();
			case "app.pickFolder":
				if (!this.host.pickFolder) throw new Error("当前外壳不支持系统文件夹对话框");
				return this.host.pickFolder();
			case "app.pickFolders":
				if (!this.host.pickFolders) throw new Error("当前外壳不支持系统文件夹对话框");
				return this.host.pickFolders();
			case "app.pickSavePath":
				if (!this.host.pickSavePath) throw new Error("当前外壳不支持系统保存对话框");
				return this.host.pickSavePath((rawParams as BackendMethods["app.pickSavePath"]["params"]).defaultName);
			case "memory.get":
			case "memory.save": {
				const params = rawParams as BackendMethods["memory.save"]["params"];
				if (await this.hostOf(params.root)) throw new Error("首版项目记忆仅支持本地项目");
				return method === "memory.get" ? this.memory.get(params.root) : this.memory.save(params.root, params.content, params.expectedRevision);
			}
			case "projects.get":
				return this.projects.get();
			case "projects.add": {
				const params = rawParams as BackendMethods["projects.add"]["params"];
				const r = await this.projects.add(params.paths, params.groupId);
				this.projectsChanged(r.state);
				return { state: r.state, ...r.result };
			}
			case "projects.update": {
				const params = rawParams as BackendMethods["projects.update"]["params"];
				return this.projectsChanged(await this.projects.update(params.id, params.patch));
			}
			case "projects.remove": {
				const params = rawParams as BackendMethods["projects.remove"]["params"];
				if (this.removingProjects.has(params.id)) throw new Error("项目正在移除");
				this.removingProjects.add(params.id);
				try {
					const { projects } = await this.projects.get();
					const removed = projects.find((p) => p.id === params.id);
					await this.projectServices.removeProject(params.id);
					const state = this.projectsChanged(await this.projects.remove(params.id));
					if (removed) this.terminals.closeByCwd(removed.path, removed.hostId);
					return state;
				} finally { this.removingProjects.delete(params.id); }
			}
			case "projects.touch": {
				const params = rawParams as BackendMethods["projects.touch"]["params"];
				return this.projectsChanged(await this.projects.touch(params.id));
			}
			case "projects.move": {
				const params = rawParams as BackendMethods["projects.move"]["params"];
				return this.projectsChanged(await this.projects.move(params.ids, params.pinned, params.groupId));
			}
			case "projects.groupCreate": {
				const params = rawParams as BackendMethods["projects.groupCreate"]["params"];
				const r = await this.projects.createGroup(params.name);
				this.projectsChanged(r.state);
				return { state: r.state, group: r.result };
			}
			case "projects.groupUpdate": {
				const params = rawParams as BackendMethods["projects.groupUpdate"]["params"];
				return this.projectsChanged(await this.projects.updateGroup(params.id, params));
			}
			case "projects.groupRemove": {
				const params = rawParams as BackendMethods["projects.groupRemove"]["params"];
				return this.projectsChanged(await this.projects.removeGroup(params.id));
			}
			case "projects.discover":
				return this.discoverProjects();
			case "release.inspect": return this.release.inspect((rawParams as { projectId: string }).projectId);
			case "release.bump": {
				const params = rawParams as BackendMethods["release.bump"]["params"];
				return this.release.bump(params.projectId, params.version, params.notes ?? "");
			}
			case "release.start": {
				const params = rawParams as BackendMethods["release.start"]["params"];
				return this.release.start(params.input);
			}
			case "release.status": return this.release.status((rawParams as { projectId: string }).projectId);
			case "github.status": return this.github.status((rawParams as { projectId: string }).projectId);
			case "github.saveToken": {
				const params = rawParams as BackendMethods["github.saveToken"]["params"];
				return this.github.saveToken(params.projectId, params.token);
			}
			case "github.clearToken": return this.github.clearToken();
			case "github.issues": {
				const params = rawParams as BackendMethods["github.issues"]["params"];
				return this.github.issues(params.projectId, params.state);
			}
			case "github.issue": {
				const params = rawParams as BackendMethods["github.issue"]["params"];
				return this.github.issue(params.projectId, params.number);
			}
			case "github.pulls": {
				const params = rawParams as BackendMethods["github.pulls"]["params"];
				return this.github.pulls(params.projectId, params.state);
			}
			case "github.pull": {
				const params = rawParams as BackendMethods["github.pull"]["params"];
				return this.github.pull(params.projectId, params.number);
			}
			case "github.comment": {
				const params = rawParams as BackendMethods["github.comment"]["params"];
				return this.github.comment(params.projectId, params.number, params.body);
			}
			case "github.updateIssue": {
				const params = rawParams as BackendMethods["github.updateIssue"]["params"];
				return this.github.updateIssue(params.projectId, params.number, params.state);
			}
			case "github.addLabels": {
				const params = rawParams as BackendMethods["github.addLabels"]["params"];
				return this.github.addLabels(params.projectId, params.number, params.labels);
			}
			case "github.reviewPull": {
				const params = rawParams as BackendMethods["github.reviewPull"]["params"];
				return this.github.reviewPull(params.projectId, params.number, params.event, params.body);
			}
			case "github.mergePull": {
				const params = rawParams as BackendMethods["github.mergePull"]["params"];
				return this.github.mergePull(params.projectId, params.number, params.method);
			}
			case "remote.status": return this.remote.status();
			case "remote.enable": {
				const params = rawParams as BackendMethods["remote.enable"]["params"];
				return this.remote.enable(params.enabled, params.port);
			}
			case "remote.pairing.refresh": return this.remote.refreshPairing();
			case "remote.device.update": {
				const params = rawParams as BackendMethods["remote.device.update"]["params"];
				return this.remote.updateDevice(params.id, { name: params.name, allowDesktop: params.allowDesktop });
			}
			case "remote.device.remove": return this.remote.removeDevice((rawParams as BackendMethods["remote.device.remove"]["params"]).id);
			case "remote.relay.configure": {
				const params = rawParams as BackendMethods["remote.relay.configure"]["params"];
				return this.remote.configureRelay(params.enabled, params.url);
			}
			case "automation.state": return this.automation.stateSnapshot();
			case "automation.saveSchedule": {
				const params = rawParams as BackendMethods["automation.saveSchedule"]["params"];
				return this.automation.saveSchedule(params.id, params.input);
			}
			case "automation.removeSchedule": return this.automation.removeSchedule((rawParams as BackendMethods["automation.removeSchedule"]["params"]).id);
			case "automation.runSchedule": return this.automation.runSchedule((rawParams as BackendMethods["automation.runSchedule"]["params"]).id);
			case "automation.saveBatch": {
				const params = rawParams as BackendMethods["automation.saveBatch"]["params"];
				return this.automation.saveBatch(params.id, params.input);
			}
			case "automation.removeBatch": return this.automation.removeBatch((rawParams as BackendMethods["automation.removeBatch"]["params"]).id);
			case "automation.startBatch": return this.automation.startBatch((rawParams as BackendMethods["automation.startBatch"]["params"]).id);
			case "automation.cancelBatchRun": return this.automation.cancelBatchRun((rawParams as BackendMethods["automation.cancelBatchRun"]["params"]).runId);
			case "automation.clearRuns": return this.automation.clearRuns((rawParams as BackendMethods["automation.clearRuns"]["params"]).kind);
			case "teams.list": return this.teams.list();
			case "teams.save": {
				const params = rawParams as BackendMethods["teams.save"]["params"];
				return this.teams.save(params.id, params.input);
			}
			case "teams.remove": return this.teams.remove((rawParams as BackendMethods["teams.remove"]["params"]).id);
			case "agents.list": return this.agents.list((rawParams as { projectId?: string } | undefined)?.projectId);
			case "agents.create": {
				const params = rawParams as BackendMethods["agents.create"]["params"];
				return this.agents.create(params.projectId, params.source, params.input);
			}
			case "agents.update": {
				const params = rawParams as BackendMethods["agents.update"]["params"];
				return this.agents.update(params.projectId, params.source, params.id, params.input);
			}
			case "agents.remove": {
				const params = rawParams as BackendMethods["agents.remove"]["params"];
				return this.agents.remove(params.projectId, params.source, params.id);
			}
			case "knowledge.list": return this.knowledge.list((rawParams as { projectId: string }).projectId);
			case "knowledge.read": {
				const params = rawParams as BackendMethods["knowledge.read"]["params"];
				return this.knowledge.read(params.projectId, params.name);
			}
			case "knowledge.create": {
				const params = rawParams as BackendMethods["knowledge.create"]["params"];
				return this.knowledge.create(params.projectId, params.name, params.content ?? "");
			}
			case "knowledge.save": {
				const params = rawParams as BackendMethods["knowledge.save"]["params"];
				return this.knowledge.save(params.projectId, params.name, params.content);
			}
			case "knowledge.remove": {
				const params = rawParams as BackendMethods["knowledge.remove"]["params"];
				return this.knowledge.remove(params.projectId, params.name);
			}
			case "knowledge.search": {
				const params = rawParams as BackendMethods["knowledge.search"]["params"];
				return this.knowledge.search(params.projectId, params.query, params.limit);
			}
			case "checkpoints.list": {
				const params = rawParams as BackendMethods["checkpoints.list"]["params"];
				return listCheckpoints(params.sessionId);
			}
			case "checkpoints.restore": {
				const params = rawParams as BackendMethods["checkpoints.restore"]["params"];
				const project = await this.projects.findById(params.projectId);
				if (!project) throw new Error("未找到项目。");
				if (project.hostId) throw new Error("检查点仅支持本地项目。");
				if (project.missing) throw new Error("项目目录不存在。");
				return restoreCheckpoint(params.sessionId, params.checkpointId, project.path);
			}
			case "git.status": return this.git.status((rawParams as { projectId: string }).projectId);
			case "git.log": {
				const params = rawParams as BackendMethods["git.log"]["params"];
				return this.git.log(params.projectId, params.limit);
			}
			case "git.diff": return this.git.diff((rawParams as { projectId: string }).projectId, rawParams as { path?: string; staged?: boolean; commit?: string });
			case "git.stage": {
				const params = rawParams as BackendMethods["git.stage"]["params"];
				return this.git.stage(params.projectId, params.paths);
			}
			case "git.unstage": {
				const params = rawParams as BackendMethods["git.unstage"]["params"];
				return this.git.unstage(params.projectId, params.paths);
			}
			case "git.discard": {
				const params = rawParams as BackendMethods["git.discard"]["params"];
				return this.git.discard(params.projectId, params.paths);
			}
			case "git.commit": {
				const params = rawParams as BackendMethods["git.commit"]["params"];
				return this.git.commit(params.projectId, params.message);
			}
			case "git.checkout": {
				const params = rawParams as BackendMethods["git.checkout"]["params"];
				return this.git.checkout(params.projectId, params.branch);
			}
			case "git.fetch": return this.git.remote((rawParams as { projectId: string }).projectId, "fetch");
			case "git.pull": return this.git.remote((rawParams as { projectId: string }).projectId, "pull");
			case "git.push": return this.git.remote((rawParams as { projectId: string }).projectId, "push");
			case "git.worktrees": return this.git.worktrees((rawParams as { projectId: string }).projectId);
			case "git.worktreeCreate": {
				const params = rawParams as BackendMethods["git.worktreeCreate"]["params"];
				const worktree = await this.git.worktreeCreate(params.projectId, params.branch);
				const existing = await this.projects.findByPath(worktree.path);
				if (!existing) {
					await this.projects.add([worktree.path]);
					this.projectsChanged(await this.projects.get());
				}
				return worktree;
			}
			case "git.worktreeRemove": {
				const params = rawParams as BackendMethods["git.worktreeRemove"]["params"];
				const worktrees = await this.git.worktreeRemove(params.projectId, params.path, params.force === true);
				const existing = await this.projects.findByPath(params.path);
				if (existing && !existing.hostId) this.projectsChanged(await this.projects.remove(existing.id));
				return worktrees;
			}
			case "workspace.list": {
				const params = rawParams as BackendMethods["workspace.list"]["params"];
				const host = await this.hostOf(params.root);
				return host ? remoteFs.listWorkspaceDir(host, params.root, params.path) : listWorkspaceDir(params.root, params.path);
			}
			case "workspace.read": {
				const params = rawParams as BackendMethods["workspace.read"]["params"];
				const host = await this.hostOf(params.root);
				return host ? remoteFs.readWorkspaceFile(host, params.root, params.path) : readWorkspaceFile(params.root, params.path);
			}
			case "workspace.image": {
				const params = rawParams as BackendMethods["workspace.image"]["params"];
				const mime = imageMimeType(params.path);
				if (!mime) throw new Error("不支持的图片格式");
				const host = await this.hostOf(params.root);
				if (!host) return readWorkspaceImage(params.root, params.path);
				const { abs } = remoteFs.remoteResolve(params.root, params.path);
				const { dataBase64 } = await remoteFs.downloadServerFile(host, abs, MAX_MARKDOWN_IMAGE_BYTES);
				return { dataUrl: `data:${mime};base64,${dataBase64}` };
			}
			case "workspace.write": {
				const params = rawParams as BackendMethods["workspace.write"]["params"];
				const host = await this.hostOf(params.root);
				return host
					? remoteFs.writeWorkspaceFile(host, params.root, params.path, params.content, params.expectedMtime)
					: writeWorkspaceFile(params.root, params.path, params.content, params.expectedMtime);
			}
			case "workspace.search": {
				const params = rawParams as BackendMethods["workspace.search"]["params"];
				const host = await this.hostOf(params.root);
				return host
					? remoteFs.searchWorkspaceFiles(host, params.root, params.query, params.limit, params.fresh)
					: searchWorkspaceFiles(params.root, params.query, params.limit, params.fresh);
			}
			case "workspace.rename": {
				const params = rawParams as BackendMethods["workspace.rename"]["params"];
				const host = await this.hostOf(params.root);
				return host ? remoteFs.renameWorkspaceEntry(host, params.root, params.path, params.name) : renameWorkspaceEntry(params.root, params.path, params.name);
			}
			case "workspace.create": {
				const params = rawParams as BackendMethods["workspace.create"]["params"];
				const host = await this.hostOf(params.root);
				return host ? remoteFs.createWorkspaceEntry(host, params.root, params.path, params.type) : createWorkspaceEntry(params.root, params.path, params.type);
			}
			case "workspace.delete": {
				const params = rawParams as BackendMethods["workspace.delete"]["params"];
				const host = await this.hostOf(params.root);
				// 远程没有回收站，一律永久删除
				return host
					? remoteFs.deleteWorkspaceEntry(host, params.root, params.path)
					: deleteWorkspaceEntry(params.root, params.path, this.host.trashItem?.bind(this.host));
			}
			case "workspace.move": {
				const params = rawParams as BackendMethods["workspace.move"]["params"];
				const host = await this.hostOf(params.root);
				return host ? remoteFs.moveWorkspaceEntry(host, params.root, params.path, params.targetDir) : moveWorkspaceEntry(params.root, params.path, params.targetDir);
			}
			case "workspace.reveal": {
				const params = rawParams as BackendMethods["workspace.reveal"]["params"];
				if (await this.hostOf(params.root)) throw new Error("远程文件无法在本地文件管理器中显示");
				if (!this.host.revealItem) throw new Error("当前外壳不支持在文件管理器中显示");
				this.host.revealItem(resolveInside(params.root, params.path).abs);
				return null;
			}
			case "workspace.openTerminal": {
				const params = rawParams as BackendMethods["workspace.openTerminal"]["params"];
				if (await this.hostOf(params.root)) throw new Error("远程项目请在应用内的终端标签中打开");
				if (!this.host.openTerminal) throw new Error("当前外壳不支持在终端中打开");
				this.host.openTerminal(resolveInside(params.root, params.path).abs);
				return null;
			}
			case "preview.serve": {
				const params = rawParams as BackendMethods["preview.serve"]["params"];
				if (await this.hostOf(params.root)) throw new Error("远程项目暂不支持在浏览器中预览");
				return this.preview.serve(params.root);
			}
			case "files.attach": {
				const params = rawParams as BackendMethods["files.attach"]["params"];
				if (await this.hostOf(params.root)) throw new Error("附件引用仅支持本地项目会话");
				return attachLocalFiles(params.root, params.sessionId, params.paths);
			}
			// ----- .vetd 设计画布：项目根来自已登记的本地项目 ID -----
			case "design.list": {
				const params = (rawParams ?? {}) as BackendMethods["design.list"]["params"];
				return listDesignDocuments(await designProjectRoot(this.projects, params.projectId));
			}
			case "design.read": {
				const params = (rawParams ?? {}) as BackendMethods["design.read"]["params"];
				const root = await designProjectRoot(this.projects, params.projectId);
				return readDesignDocument(root, params.name);
			}
			case "design.thumbnail": {
				const params = (rawParams ?? {}) as BackendMethods["design.thumbnail"]["params"];
				const root = await designProjectRoot(this.projects, params.projectId);
				return readDesignThumbnail(root, params.name, params.snapshot);
			}
			case "design.templates":
				return (await import("./design-templates")).listDesignTemplates();
			case "design.create": {
				const params = (rawParams ?? {}) as BackendMethods["design.create"]["params"];
				const root = await designProjectRoot(this.projects, params.projectId);
				const template = params.templateId === undefined ? undefined : (await import("./design-templates")).resolveDesignTemplate(params.templateId);
				return createDesignDocument(root, params.name, template);
			}
			case "design.system": {
				const params = (rawParams ?? {}) as BackendMethods["design.system"]["params"];
				return getDesignSystemState(await designProjectRoot(this.projects, params.projectId), params.name);
			}
			case "design.applyTemplate": {
				const params = (rawParams ?? {}) as BackendMethods["design.applyTemplate"]["params"];
				const root = await designProjectRoot(this.projects, params.projectId);
				const { designTemplateById, templateDesignMarkdown } = await import("./design-templates");
				const item = designTemplateById(params.templateId);
				return applyDesignSystem(root, params.name, { id: item.id, name: item.name, designMd: templateDesignMarkdown(item), themeCss: item.themeCss });
			}
			case "design.restoreBackup": {
				const params = (rawParams ?? {}) as BackendMethods["design.restoreBackup"]["params"];
				return restoreDesignSystemBackup(await designProjectRoot(this.projects, params.projectId), params.name);
			}
			case "design.versions.list": {
				const params = rawParams as BackendMethods["design.versions.list"]["params"];
				return listDesignVersions(await designProjectRoot(this.projects, params.projectId), params.name);
			}
			case "design.versions.save": {
				const params = rawParams as BackendMethods["design.versions.save"]["params"];
				return saveDesignVersion(await designProjectRoot(this.projects, params.projectId), params.name, params.label);
			}
			case "design.versions.restore": {
				const params = rawParams as BackendMethods["design.versions.restore"]["params"];
				return restoreDesignVersion(await designProjectRoot(this.projects, params.projectId), params.name, params.id);
			}
			case "design.annotations.list": {
				const params = rawParams as BackendMethods["design.annotations.list"]["params"];
				return listDesignAnnotations(await designProjectRoot(this.projects, params.projectId), params.name);
			}
			case "design.annotations.add": {
				const params = rawParams as BackendMethods["design.annotations.add"]["params"];
				return addDesignAnnotation(await designProjectRoot(this.projects, params.projectId), params.name, params.input);
			}
			case "design.annotations.update": {
				const params = rawParams as BackendMethods["design.annotations.update"]["params"];
				return updateDesignAnnotation(await designProjectRoot(this.projects, params.projectId), params.name, params.id, params.patch);
			}
			case "design.annotations.remove": {
				const params = rawParams as BackendMethods["design.annotations.remove"]["params"];
				return removeDesignAnnotation(await designProjectRoot(this.projects, params.projectId), params.name, params.id);
			}
			case "design.export": {
				const params = rawParams as BackendMethods["design.export"]["params"];
				return exportDesignArchive(await designProjectRoot(this.projects, params.projectId), params.name);
			}
			case "design.import": {
				const params = rawParams as BackendMethods["design.import"]["params"];
				return importDesignArchive(await designProjectRoot(this.projects, params.projectId), params.name, params.dataBase64);
			}
			case "design.target": {
				const params = (rawParams ?? {}) as BackendMethods["design.target"]["params"];
				const root = await designProjectRoot(this.projects, params.projectId);
				const { frame } = await readDesignFrameTarget(root, params.name, params.frameId);
				return { file: `${params.name}/${frame.file}`, title: frame.title };
			}
			// ----- 服务器目录：按 hostId + 绝对路径操作 -----
			case "server.list": {
				const params = rawParams as BackendMethods["server.list"]["params"];
				try {
					return await this.transfers.listDir(params.hostId, params.path);
				} catch (error) {
					// A policy/credential rejection is not a reason to retry the same target through a less constrained shell.
					if (!(error instanceof SftpSubsystemUnavailableError)) throw error;
					const host = await this.hosts.require(params.hostId);
					const path = params.path === "." ? (await remoteFs.listRemoteDirs(host)).home : params.path;
					return remoteFs.listServerDir(host, path);
				}
			}
			case "server.read": {
				const params = rawParams as BackendMethods["server.read"]["params"];
				return remoteFs.readServerFile(await this.hosts.require(params.hostId), params.path);
			}
			case "server.write": {
				const params = rawParams as BackendMethods["server.write"]["params"];
				return remoteFs.writeServerFile(await this.hosts.require(params.hostId), params.path, params.content, params.expectedMtime);
			}
			case "server.create": {
				const params = rawParams as BackendMethods["server.create"]["params"];
				return remoteFs.createServerEntry(await this.hosts.require(params.hostId), params.path, params.type);
			}
			case "server.rename": {
				const params = rawParams as BackendMethods["server.rename"]["params"];
				return remoteFs.renameServerEntry(await this.hosts.require(params.hostId), params.path, params.name);
			}
			case "server.delete": {
				const params = rawParams as BackendMethods["server.delete"]["params"];
				return remoteFs.deleteServerEntry(await this.hosts.require(params.hostId), params.path);
			}
			case "server.move": {
				const params = rawParams as BackendMethods["server.move"]["params"];
				return remoteFs.moveServerEntry(await this.hosts.require(params.hostId), params.path, params.targetDir);
			}
			case "server.upload": {
				const params = rawParams as BackendMethods["server.upload"]["params"];
				return remoteFs.uploadServerFile(await this.hosts.require(params.hostId), params.dir, params.name, Buffer.from(params.dataBase64, "base64"));
			}
			case "server.download": {
				const params = rawParams as BackendMethods["server.download"]["params"];
				return remoteFs.downloadServerFile(await this.hosts.require(params.hostId), params.path);
			}
			case "server.exportToLocal": {
				const params = rawParams as BackendMethods["server.exportToLocal"]["params"];
				const file = await remoteFs.downloadServerFile(await this.hosts.require(params.hostId), params.path);
				await mkdir(dirname(params.targetPath), { recursive: true });
				await writeFile(params.targetPath, Buffer.from(file.dataBase64, "base64"));
				return { size: file.size };
			}
			case "server.monitor": {
				const params = rawParams as BackendMethods["server.monitor"]["params"];
				await this.hosts.require(params.hostId);
				return this.monitor.snapshot(params.hostId);
			}
			case "monitor.snapshots": {
				const { hostIds } = rawParams as BackendMethods["monitor.snapshots"]["params"];
				if (!Array.isArray(hostIds) || hostIds.length > REMOTE_MONITOR_HOST_LIMIT || hostIds.some((id) => typeof id !== "string" || !id || id.length > 128)) throw new Error(`监控主机列表无效（最多 ${REMOTE_MONITOR_HOST_LIMIT} 台）`);
				return this.monitor.snapshots(hostIds);
			}
			case "transfers.list": return this.transfers.list();
			case "transfers.pickUpload": {
				const { hostId, remoteDir } = rawParams as BackendMethods["transfers.pickUpload"]["params"];
				if (!this.host.pickTransferFile) throw new Error("当前外壳不支持系统文件对话框");
				const local = await this.host.pickTransferFile();
				return local ? this.transfers.enqueueUpload(hostId, remoteDir, local) : null;
			}
			case "transfers.pickDownload": {
				const { hostId, remotePath } = rawParams as BackendMethods["transfers.pickDownload"]["params"];
				if (!this.host.pickSavePath) throw new Error("当前外壳不支持系统保存对话框");
				if (typeof remotePath !== "string" || !remotePath.startsWith("/") || remotePath.length > 4096) throw new Error("无效的远程路径");
				const name = posix.basename(remotePath).replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_");
				const local = await this.host.pickSavePath(name === "." || name === ".." ? "download" : name || "download");
				return local ? this.transfers.enqueueDownload(hostId, remotePath, local) : null;
			}
			case "transfers.copy": {
				const { hostId, source, targetDir } = rawParams as BackendMethods["transfers.copy"]["params"];
				return this.transfers.enqueueCopy(hostId, source, targetDir);
			}
			case "transfers.cancel": return this.transfers.cancel((rawParams as BackendMethods["transfers.cancel"]["params"]).id);
			case "transfers.retry": return this.transfers.retry((rawParams as BackendMethods["transfers.retry"]["params"]).id);
			case "forwards.list": return this.forwards.list();
			case "forwards.create": return this.forwards.create((rawParams as BackendMethods["forwards.create"]["params"]).input);
			case "forwards.remove": return this.forwards.remove((rawParams as BackendMethods["forwards.remove"]["params"]).id);
			case "forwards.start": return this.forwards.start((rawParams as BackendMethods["forwards.start"]["params"]).id);
			case "forwards.stop": return this.forwards.stop((rawParams as BackendMethods["forwards.stop"]["params"]).id);
			case "hosts.get":
				return this.hosts.list();
			case "hosts.add": {
				const params = rawParams as BackendMethods["hosts.add"]["params"];
				const host = await this.hosts.add(params);
				return { hosts: this.hostsChanged(await this.hosts.list()), host };
			}
			case "hosts.update": {
				const params = rawParams as BackendMethods["hosts.update"]["params"];
				const previous = await this.hosts.get(params.id);
				await this.hosts.update(params.id, params.patch);
				this.monitor.invalidate(params.id);
				const current = await this.hosts.get(params.id);
				const connectionChanged = previous && current && (["host", "port", "user", "auth", "keyPath", "password"] as const).some((key) => previous[key] !== current[key]);
				if (connectionChanged) {
					this.terminals.closeByHost(params.id);
					this.push({ type: "terminal_host_reset", hostId: params.id });
					await Promise.all([this.transfers.invalidateHost(params.id), this.forwards.stopHost(params.id)]);
				}
				return this.hostsChanged(await this.hosts.list());
			}
			case "hosts.remove": {
				const params = rawParams as BackendMethods["hosts.remove"]["params"];
				await this.hosts.remove(params.id);
				this.terminals.closeByHost(params.id);
				this.monitor.invalidate(params.id);
				// start cleanup before publishing; a failure to persist forward definitions does not undelete the host.
				const cleanup = Promise.allSettled([this.transfers.cancelHost(params.id), this.forwards.removeHost(params.id)]);
				const hosts = this.hostsChanged(await this.hosts.list());
				if ((await cleanup).some((result) => result.status === "rejected")) console.error("[flowork] 删除主机后未能完全清理传输或转发");
				return hosts;
			}
			case "hosts.test": {
				const params = rawParams as BackendMethods["hosts.test"]["params"];
				return this.testHost(params.id);
			}
			case "hosts.listDirs": {
				const params = rawParams as BackendMethods["hosts.listDirs"]["params"];
				return remoteFs.listRemoteDirs(await this.hosts.require(params.id), params.path);
			}
			case "hosts.inspectKey": {
				const params = rawParams as BackendMethods["hosts.inspectKey"]["params"];
				return inspectHostKey(await this.hosts.require(params.id));
			}
			case "hosts.acceptKey": {
				const params = rawParams as BackendMethods["hosts.acceptKey"]["params"];
				return acceptHostKey(await this.hosts.require(params.id), params.fingerprints);
			}
			case "hosts.pickKey": {
				if (!this.host.pickFile) throw new Error("当前外壳不支持系统文件对话框");
				return this.host.pickFile();
			}
			case "projects.addRemote": {
				const params = rawParams as BackendMethods["projects.addRemote"]["params"];
				await this.hosts.require(params.hostId);
				// ProjectStore.mutate 返回 { state, result }，result 才是项目本身
				const { result: project } = await this.projects.addRemote(params.hostId, params.path, params.name);
				const state = this.projectsChanged(await this.projects.get());
				return { state, project };
			}
			case "service.send": {
				const command = rawParams as ServiceCommand;
				if (["validate_session", "rename_session", "delete_session"].includes(command.type)) {
					throw new Error("历史会话操作必须通过 sessions.rename/delete 协调");
				}
				const service = await this.workers.getService();
				// 远程项目的会话按本地占位目录归档
				if (command.type === "list_sessions" && command.cwd) {
					const { cwd, host } = await this.workerCwd(command.cwd);
					if (host) {
						const list = (await service.send({ ...command, cwd })) as SessionSummary[];
						return this.opsPaths.summaries(list, command.cwd);
					}
				}
				const result = await service.send(command);
				if (CONFIG_MUTATING_COMMANDS.has(command.type)) {
					await this.workers.broadcastToSessions({ type: "refresh_config" });
					this.push({ type: "config_changed" });
				}
				if (RESOURCE_MUTATING_COMMANDS.has(command.type)) {
					await this.workers.broadcastToSessions({ type: "reload_resources" });
					this.push({ type: "resources_changed" });
				}
				return result;
			}
			case "session.open": {
				const params = rawParams as BackendMethods["session.open"]["params"];
				const { cwd, host } = await this.workerCwd(params.cwd);
				if (host) {
					// 运维会话：先确认能连上，错误信息比 worker 里冒出来的更直接
					if (host.auth === "password" && !host.password) throw new Error("该主机的密码未保存或无法解密，请在主机设置里重新填写");
					await sshRun(host, "true", { timeoutMs: 20_000 });
				} else if (!(await isDirectory(cwd))) throw new Error(`工作区不存在或不是文件夹：${cwd}`);
				const project = !host ? await this.projects.findByPath(cwd) : undefined;
				const opened = await this.workers.openSession(
					{ ...params, cwd, ops: host ? { host, remoteCwd: params.cwd } : undefined },
					{
						onStartProjectService: project && !project.hostId ? (command) => this.startProjectService(project.id, command, "agent") : undefined,
						onEvent: (handleId, event) => {
							const out = this.opsHandles.has(handleId) && event.type === "session_changed" ? { ...event, state: this.opsPaths.state(event.state) } : event;
							this.push({ type: "session_event", handleId, event: out });
						},
						onExit: (handleId, code, expected) => {
							this.clientSessions.get(clientId)?.delete(handleId);
							this.opsHandles.delete(handleId);
							this.push({ type: "session_exit", handleId, code, expected });
						},
					},
				);
				if (host) this.opsHandles.add(opened.handleId);
				let owned = this.clientSessions.get(clientId);
				if (!owned) {
					owned = new Set();
					this.clientSessions.set(clientId, owned);
				}
				owned.add(opened.handleId);
				return { handleId: opened.handleId, state: this.opsPaths.state(opened.state) };
			}
			case "session.send": {
				const params = rawParams as BackendMethods["session.send"]["params"];
				const result = await this.workers.sendToSession(params.handleId, params.command);
				if (params.command.type === "set_session_name") {
					const state = await this.workers.sendToSession(params.handleId, { type: "get_state" }) as { cwd: string };
					this.push({ type: "sessions_changed", cwd: this.opsPaths.remoteOf(state.cwd) });
				}
				return this.fromWorker(params.handleId, result);
			}
			case "session.close": {
				const params = rawParams as BackendMethods["session.close"]["params"];
				await this.workers.closeSession(params.handleId);
				this.clientSessions.get(clientId)?.delete(params.handleId);
				return null;
			}
			case "sessions.rename": {
				const params = rawParams as BackendMethods["sessions.rename"]["params"];
				await this.workers.renameSession((await this.workerCwd(params.cwd)).cwd, params.path, params.name);
				this.push({ type: "sessions_changed", cwd: params.cwd });
				return null;
			}
			case "sessions.delete": {
				const params = rawParams as BackendMethods["sessions.delete"]["params"];
				await this.workers.deleteSession((await this.workerCwd(params.cwd)).cwd, params.path);
				this.push({ type: "sessions_changed", cwd: params.cwd });
				return null;
			}
			case "auth.answer": {
				const params = rawParams as BackendMethods["auth.answer"]["params"];
				(await this.workers.getService()).post({ kind: "auth_answer", ...params });
				return null;
			}
			case "auth.cancel": {
				const params = rawParams as BackendMethods["auth.cancel"]["params"];
				(await this.workers.getService()).post({ kind: "auth_cancel", flowId: params.flowId });
				return null;
			}
			case "services.list": {
				const { projectId } = rawParams as BackendMethods["services.list"]["params"];
				return this.projectServices.list(projectId);
			}
			case "services.start": {
				const { projectId, command } = rawParams as BackendMethods["services.start"]["params"];
				return this.startProjectService(projectId, command, "user");
			}
			case "services.stop":
			case "services.log": {
				const { projectId, id } = rawParams as BackendMethods["services.stop"]["params"];
				if (method === "services.log") return this.projectServices.log(projectId, id);
				await this.projectServices.stop(projectId, id);
				return null;
			}
			case "terminal.shells": return this.terminals.listShells();
			case "terminal.open": {
				const params = rawParams as BackendMethods["terminal.open"]["params"];
				// 新客户端能明确指定本地；仅旧调用省略 hostId 时才按项目推断。
				const hostId = params.hostId === undefined && params.cwd ? (await this.hostOf(params.cwd))?.id : params.hostId;
				return this.terminals.open({ ...params, hostId });
			}
			case "terminal.write": {
				const params = rawParams as BackendMethods["terminal.write"]["params"];
				return this.terminals.write(params);
			}
			case "terminal.resize": {
				const params = rawParams as BackendMethods["terminal.resize"]["params"];
				return this.terminals.resize(params);
			}
			case "terminal.close": {
				const params = rawParams as BackendMethods["terminal.close"]["params"];
				return this.terminals.close(params);
			}
			case "terminalExtras.listSnippets": return this.terminalExtras.listSnippets();
			case "terminalExtras.createSnippet": return this.terminalExtras.createSnippet((rawParams as BackendMethods["terminalExtras.createSnippet"]["params"]).input);
			case "terminalExtras.updateSnippet": {
				const { id, input } = rawParams as BackendMethods["terminalExtras.updateSnippet"]["params"];
				return this.terminalExtras.updateSnippet(id, input);
			}
			case "terminalExtras.removeSnippet": return this.terminalExtras.removeSnippet((rawParams as BackendMethods["terminalExtras.removeSnippet"]["params"]).id);
			case "terminalExtras.listLogs": return this.terminalExtras.listLogs((rawParams as BackendMethods["terminalExtras.listLogs"]["params"]).terminalId);
			case "terminalExtras.startLog": return this.terminalExtras.startLog((rawParams as BackendMethods["terminalExtras.startLog"]["params"]).terminalId);
			case "terminalExtras.stopLog": return this.terminalExtras.stopLog((rawParams as BackendMethods["terminalExtras.stopLog"]["params"]).terminalId);
			case "terminalExtras.revealLog": {
				const { terminalId, id } = rawParams as BackendMethods["terminalExtras.revealLog"]["params"];
				if (!this.host.revealItem) throw new Error("当前外壳无法打开系统文件管理器");
				this.host.revealItem(await this.terminalExtras.resolveLogPath(terminalId, id));
				return null;
			}
			case "terminalExtras.removeLog": {
				const { terminalId, id } = rawParams as BackendMethods["terminalExtras.removeLog"]["params"];
				return this.terminalExtras.removeLog(terminalId, id);
			}
			case "database.list": return this.databases.list();
			case "database.save": { const p = rawParams as { id?: string; input: DatabaseInput }; return this.databases.save(p.id, p.input); }
			case "database.remove": return this.databases.remove((rawParams as { id: string }).id);
			case "database.test": { const p = rawParams as { id?: string; input: DatabaseInput }; return this.databases.test(p.id, p.input, clientId); }
			case "database.pickFile":
				if (!this.host.pickDatabaseFile) throw new Error("当前外壳不支持文件选择，请填写服务器上的 SQLite 绝对路径");
				return this.host.pickDatabaseFile();
			case "database.tables": return this.databases.tables((rawParams as { connectionId: string }).connectionId, clientId);
			case "database.browse": return this.databases.browse(rawParams as DatabaseBrowseParams, clientId);
			case "database.query": return this.databases.query(rawParams as DatabaseQueryParams, clientId);
			case "database.prepareWrite": return this.databases.prepareWrite(rawParams as { connectionId: string; sql: string }, clientId);
			case "database.cancel": return this.databases.cancel(clientId);
			case "database.history": return this.databases.history((rawParams as { connectionId: string }).connectionId);
			case "database.clearHistory": return this.databases.clearHistory((rawParams as { connectionId: string }).connectionId);
			case "database.saved": return this.databases.saved((rawParams as { connectionId: string }).connectionId);
			case "database.saveQuery": { const p = rawParams as { connectionId: string; name: string; sql: string }; return this.databases.saveQuery(p.connectionId, p.name, p.sql); }
			case "database.removeQuery": return this.databases.removeQuery((rawParams as { id: string }).id);
			case "images.models":
				return listImageModels();
			case "images.generate": {
				const params = rawParams as BackendMethods["images.generate"]["params"];
				const requestId = typeof params.requestId === "string" && params.requestId.trim()
					? params.requestId.trim()
					: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
				const key = `${clientId}\0${requestId}`;
				this.imageGenerations.get(key)?.abort();
				const controller = new AbortController();
				this.imageGenerations.set(key, controller);
				try {
					return await generateImages(params, { signal: controller.signal });
				} finally {
					if (this.imageGenerations.get(key) === controller) this.imageGenerations.delete(key);
				}
			}
			case "images.cancel": {
				const params = (rawParams ?? {}) as { requestId?: unknown };
				const requestId = typeof params.requestId === "string" ? params.requestId.trim() : "";
				if (requestId) {
					this.imageGenerations.get(`${clientId}\0${requestId}`)?.abort();
				} else {
					this.imageGenerations.get(clientId)?.abort();
					const prefix = `${clientId}\0`;
					for (const [key, controller] of this.imageGenerations) if (key.startsWith(prefix)) controller.abort();
				}
				return null;
			}
			case "images.list":
				return listImages();
			case "images.read": {
				const params = rawParams as BackendMethods["images.read"]["params"];
				return readImage(params.id);
			}
			case "images.remove": {
				const params = rawParams as BackendMethods["images.remove"]["params"];
				await removeImage(params.id);
				return null;
			}
			case "images.clear":
				return clearImages();
		}
	}

	private projectsChanged(state: ProjectsState): ProjectsState {
		this.push({ type: "projects_changed", state });
		return state;
	}

	/** 主机列表变更：广播给所有客户端并返回列表 */
	private hostsChanged(hosts: SshHost[]): SshHost[] {
		this.push({ type: "hosts_changed", hosts });
		return hosts;
	}

	/** 连接测试：探测远程环境，并把平台记录到主机上（失败也返回结构化结果，不抛错） */
	private async testHost(id: string): Promise<SshTestResult> {
		const target = await this.hosts.require(id);
		const startedAt = Date.now();
		try {
			const probe = await probeHost(target);
			if (probe.platform !== target.platform) {
				await this.hosts.setPlatform(id, probe.platform as SshHost["platform"]);
				this.push({ type: "hosts_changed", hosts: await this.hosts.list() });
			}
			return { ok: true, latencyMs: Date.now() - startedAt, ...probe };
		} catch (error) {
			return { ok: false, latencyMs: Date.now() - startedAt, error: error instanceof Error ? error.message : String(error) };
		}
	}

	/** 从 FloWork 与 pi CLI 的已有会话中找出涉及的目录，排除已导入的项目 */
	private async discoverProjects(): Promise<DiscoveredProject[]> {
		const service = await this.workers.getService();
		const [own, cli] = await Promise.all([
			service.send({ type: "list_sessions" }) as Promise<SessionSummary[]>,
			service.send({ type: "list_sessions", sessionDir: getPiCliSessionsDir() }).catch(() => []) as Promise<SessionSummary[]>,
		]);
		const { projects } = await this.projects.get();
		const found = new Map<string, DiscoveredProject>();
		const collect = (sessions: SessionSummary[], source: "flowork" | "pi-cli") => {
			for (const s of sessions) {
				if (!s.cwd || projects.some((p) => samePath(p.path, s.cwd))) continue;
				const key = process.platform === "win32" ? s.cwd.toLowerCase() : s.cwd;
				const entry = found.get(key) ?? { path: s.cwd, sessionCount: 0, lastModified: 0, sources: [], exists: false };
				entry.sessionCount++;
				entry.lastModified = Math.max(entry.lastModified, s.modified);
				if (!entry.sources.includes(source)) entry.sources.push(source);
				found.set(key, entry);
			}
		};
		collect(own, "flowork");
		collect(cli, "pi-cli");
		const list = [...found.values()];
		await Promise.all(list.map(async (d) => (d.exists = await isDirectory(d.path))));
		return list.sort((a, b) => b.lastModified - a.lastModified);
	}

	/** 回收没有界面可重新挂接的会话和独立终端；项目默认终端继续运行。 */
	async releaseClient(clientId: string): Promise<void> {
		const imagePrefix = `${clientId}\0`;
		for (const [key, controller] of this.imageGenerations) {
			if (!key.startsWith(imagePrefix)) continue;
			controller.abort();
			this.imageGenerations.delete(key);
		}
		this.databases.releaseClient(clientId);
		this.terminals.closeIsolated();
		const owned = this.clientSessions.get(clientId);
		this.clientSessions.delete(clientId);
		if (!owned) return;
		// 断线清理不能让单个无法确认退出的 worker 拖垮后端进程
		const results = await Promise.allSettled([...owned].map((handleId) => this.workers.closeSession(handleId)));
		for (const result of results) {
			if (result.status === "rejected") console.error(`[flowork] 断开连接时关闭会话失败：${result.reason}`);
		}
	}

	async shutdown(): Promise<void> {
		this.databases.dispose();
		this.monitor.dispose();
		this.terminals.closeAll();
		this.preview.closeAll();
		this.automation.dispose();
		this.remote.dispose();
		this.host.remoteDesktop?.dispose();
		await Promise.all([this.projectServices.shutdown(), this.workers.shutdownAll(), this.terminalExtras.dispose(), this.transfers.dispose(), this.forwards.dispose()]);
	}
}
