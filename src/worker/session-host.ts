/**
 * 在 worker 内承载一个 pi 会话（AgentSessionRuntime），处理 SessionCommand 并转发事件。
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	type AgentSession,
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	createMcpExtension,
	getAgentDir,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { assessToolCall } from "@shared/command-risk";
import {
	type ApprovalDecision,
	type ApprovalMode,
	type ApprovalRisk,
	type CommandResultMap,
	DEFAULT_APPROVAL_MODE,
	type HostProfile,
	type ImageAttachment,
	type OpsSessionInfo,
	type QueuedMessage,
	type QueuedMessages,
	READ_ONLY_TOOLS,
	type SessionCommand,
	type SessionEvent,
	type SessionState,
	type SlashCommand,
	type SshHost,
	type WorkMode,
} from "@shared/protocol";
import { readCompactionPolicySettings, resolveCompactionPolicy, type CompactionPolicyMode, type ResolvedCompactionPolicy } from "@shared/compaction-policy";
import { readSubagentSettings } from "@shared/subagent-settings";
import { toChatMessage, toContentBlocks, toContextUsage, toModelInfo, toSessionEvents, toSessionState, toTree } from "./adapter";
import { createCompactionExtension, createContextSlimmingExtension } from "./compaction";
import { createDesignSkillExtension, DESIGN_SKILL_FILE } from "./design-skill";
import { createImageToolsExtension } from "./image-tools";
import { createSessionHistoryExtension } from "./session-history";
import { BROWSER_USE_SKILL, createBrowserUseExtension } from "./browser-use";
const PROJECT_KNOWLEDGE_SKILL = join(import.meta.dirname, "../../resources/skills/project-knowledge/SKILL.md");
const SESSION_HISTORY_SKILL = join(import.meta.dirname, "../../resources/skills/session-history/SKILL.md");
import { ExtensionUI } from "./extension-ui";
import { type ApprovalRequest, createFloworkExtension } from "./flowork-extension";
import { BackupLog, createOpsExtension, type OpsTarget, probeHostProfile } from "./ops-tools";
import { getProjectTrust, isProjectTrusted, setProjectTrust } from "./trust";
import { createSubagentExtension } from "./subagent";
import { SubagentControls } from "./subagent/control";
import { createProjectMemoryExtension } from "./project-memory";
import { createProjectServiceExtension, type ProjectServiceBridge } from "./project-service";
import { START_PROJECT_SERVICE } from "./project-service-command";
import { validateSession } from "./session-files";
import { captureCheckpointFile } from "../core/checkpoints";
import { allowedInPlan, createPlanningExtension, DECISION_TOOLS, restoredWorkMode, WORK_MODE_ENTRY } from "./planning";

interface PendingApproval {
	toolName: string;
	/** 高危操作：不允许「本会话始终允许」 */
	danger: boolean;
	/** 连接数据库 / SSH：同样只允许逐次确认，不允许「本会话始终允许」 */
	forced: boolean;
	resolve: (decision: ApprovalDecision, reason?: string) => void;
}

export interface OpsInit {
	host: SshHost;
	remoteCwd: string;
}

/** pi 内部队列保存的是完整 AgentMessage；用它取回被队列暂存的图片附件。 */
type AgentQueueInternals = {
	steeringQueue?: { messages?: unknown[] };
	followUpQueue?: { messages?: unknown[] };
};

function queuedImages(message: unknown): ImageAttachment[] | undefined {
	const images = toContentBlocks((message as { content?: unknown } | null)?.content).filter(
		(block): block is ImageAttachment => block.type === "image",
	);
	return images.length > 0 ? images : undefined;
}

/**
 * 把队列文本和 pi 内部队列里的完整消息按顺序对齐，得到带图片的排队消息。
 * 升级 pi 后如果内部队列结构变化，这里会退化成只有文字，取回仍然可用。
 */
function readQueuedMessages(session: AgentSession): QueuedMessages {
	const internal = session.agent as unknown as AgentQueueInternals;
	const align = (texts: readonly string[], messages: unknown[] | undefined): QueuedMessage[] =>
		texts.map((text, index) => {
			const images = messages?.length === texts.length ? queuedImages(messages[index]) : undefined;
			return images ? { text, images } : { text };
		});
	return {
		steering: align(session.getSteeringMessages(), internal.steeringQueue?.messages),
		followUp: align(session.getFollowUpMessages(), internal.followUpQueue?.messages),
	};
}

/**
 * 按顺序列出「每条消息属于哪个会话树条目」。
 * pi 的 session.messages 是会话投影里消息的扁平列表，而每个投影条目带 sourceEntry.id，
 * 所以可以按顺序一一对上；对不上（长度不一致）时返回空数组，界面会退化成只标当前位置。
 */
function messageEntryIds(session: AgentSession): string[] {
	try {
		const ids: string[] = [];
		for (const entry of session.sessionManager.buildSessionProjection().entries) {
			for (let i = 0; i < entry.messages.length; i++) ids.push(entry.sourceEntry.id);
		}
		return ids;
	} catch {
		return [];
	}
}

export class SessionHost {
	private runtime: AgentSessionRuntime | undefined;
	private unsubscribe: (() => void) | undefined;
	private approvalMode: ApprovalMode;
	private workMode: WorkMode = "execute";
	/** 本会话中用户选择“始终允许”的工具 */
	private readonly allowedTools = new Set<string>();
	private readonly pendingApprovals = new Map<string, PendingApproval>();
	private readonly subagentControls = new SubagentControls();
	/** 运行中收到的资源重新加载请求，推迟到本轮结束 */
	private reloadPending = false;
	/** 第三方扩展的 ctx.ui（对话框、状态、小组件） */
	private readonly extUI: ExtensionUI;
	/** 运维会话：工具在远程主机上执行 */
	private ops: { target: OpsTarget; info: OpsSessionInfo; backups: BackupLog } | undefined;
	private checkpointId: string | null = null;
	private checkpointTitle = "";
	/** 完整摘要放到空闲后后台执行；期间到来的用户消息在本地排队，完成后再送进 pi。 */
	private idleCompactionTimer: ReturnType<typeof setTimeout> | undefined;
	private idleCompactionPromise: Promise<void> | null = null;
	private flushingPrompts = false;
	private readonly pendingPrompts: Array<{ message: string; images?: ImageAttachment[]; streamingBehavior?: "steer" | "followUp" }> = [];
	private compactedSinceLastSettle = false;
	private lastCompactionAt = 0;

	constructor(
		private readonly emit: (event: SessionEvent) => void,
		approvalMode: ApprovalMode = DEFAULT_APPROVAL_MODE,
		private readonly projectService?: ProjectServiceBridge,
	) {
		this.approvalMode = approvalMode;
		this.extUI = new ExtensionUI(emit);
	}

	private get opsProfile(): HostProfile | null {
		return this.ops?.info.profile ?? null;
	}

	/** 运维会话开始时探测主机画像；失败不阻止会话，只在头部提示 */
	private async probeProfile(): Promise<void> {
		const ops = this.ops;
		if (!ops) return;
		try {
			ops.info.profile = await probeHostProfile(ops.target.host);
			delete ops.info.profileError;
		} catch (error) {
			ops.info.profileError = errorText(error).replace(/^FLOWORK_HOST_KEY_CHANGED:[^\n]*\n/, "");
			// 带前缀的错误原样发给界面，界面据此弹出「主机密钥已变化」对话框
			this.emit({ type: "notice", level: "warning", text: errorText(error).startsWith("FLOWORK_HOST_KEY_CHANGED:") ? errorText(error) : `无法探测主机环境：${errorText(error)}` });
		}
		if (this.runtime) this.changed();
	}

	private get session(): AgentSession {
		if (!this.runtime) throw new Error("会话尚未初始化");
		return this.runtime.session;
	}

	/** 每次新建 / 切换 / 分叉会话时 pi 都会调用它重建服务，FloWork 扩展随之注入 */
	private readonly createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
		const ops = this.ops;
		// SDK 默认信任所有项目；这里按用户的信任决定加载项目级配置（见 trust.ts）。
		// 运维会话的 cwd 是本地占位目录，里面没有项目配置，按不信任处理
		const settingsManager = SettingsManager.create(cwd, getAgentDir(), { projectTrusted: !ops && isProjectTrusted(cwd) });
		const subagentSettings = readSubagentSettings(settingsManager.getGlobalSettings());
		const extensionFactories = [
			createCompactionExtension(() => this.session),
			createContextSlimmingExtension(() => this.session),
			createFloworkExtension({
				approve: (req, signal) => this.approve(req, signal),
				skipWriteDiff: !!ops,
				beginTurn: (prompt) => {
					if (ops) return;
					this.checkpointId = randomUUID();
					this.checkpointTitle = prompt.trim().slice(0, 120) || "AI 修改";
				},
				captureCheckpoint: async (_toolName, input) => {
					if (ops || !this.checkpointId || !input || typeof input !== "object" || !("path" in input) || typeof input.path !== "string") return;
					await captureCheckpointFile(this.session.sessionManager.getSessionId(), this.checkpointId, this.checkpointTitle, this.session.sessionManager.getCwd(), input.path).catch(() => undefined);
				},
			}),
			createPlanningExtension({
				getMode: () => this.workMode,
				askUser: (question, options, signal) => this.extUI.askUser(question, options, signal),
				reviewPlan: (plan, signal) => this.extUI.reviewPlan(plan, signal),
				acceptPlan: (sessionId, signal) => {
					if (signal?.aborted || this.session.sessionManager.getSessionId() !== sessionId || this.workMode !== "plan") {
						throw new Error("计划确认已失效，请重新提交计划");
					}
					this.setWorkMode("execute");
				},
			}),
		];
		if (ops) extensionFactories.push(createOpsExtension(ops.target, () => this.opsProfile, ops.backups));
		// 子代理与 MCP 服务只在本地会话可用：运维会话的工具在远端，不能把本地子会话或本地 MCP 混入远程。
		else {
			extensionFactories.push(createSessionHistoryExtension());
			extensionFactories.push(createImageToolsExtension());
			extensionFactories.push(createBrowserUseExtension(cwd, settingsManager));
			if (this.projectService) extensionFactories.push(createProjectServiceExtension(this.projectService, () => this.workMode));
			extensionFactories.push(createProjectMemoryExtension({ review: (message, signal) => this.extUI.reviewMemory(message, signal) }), createMcpExtension(), createDesignSkillExtension());
			if (subagentSettings.enabled) {
				extensionFactories.push(createSubagentExtension({ getModelRuntime: () => this.session.modelRuntime, controls: this.subagentControls }, subagentSettings));
			}
		}
		const services = await createAgentSessionServices({
			cwd,
			settingsManager,
			resourceLoaderOptions: { extensionFactories, additionalSkillPaths: ops ? undefined : [DESIGN_SKILL_FILE, BROWSER_USE_SKILL, PROJECT_KNOWLEDGE_SKILL, SESSION_HISTORY_SKILL] },
		});
		return {
			...(await createAgentSessionFromServices({
				services, sessionManager, sessionStartEvent,
				// 计划阶段不能用 Shell 搜索，补齐本地专用只读工具；运维会话不能误用本地目录。
				tools: ops ? undefined : ["+grep", "+find", "+ls"],
			})),
			services,
			diagnostics: services.diagnostics,
		};
	};

	async init(cwd: string, sessionPath?: string, ops?: OpsInit): Promise<SessionState> {
		if (ops) {
			const { host, remoteCwd } = ops;
			const label = `${host.user ? `${host.user}@` : ""}${host.host}${host.port ? `:${host.port}` : ""}`;
			this.ops = {
				target: { host, remoteCwd, localCwd: cwd },
				info: { hostId: host.id, label, remoteCwd },
				backups: new BackupLog(),
			};
			// 画像在后台探测，完成后推送 session_changed；第一轮对话前通常已经完成
			void this.probeProfile();
		}
		if (sessionPath) await validateSession(cwd, sessionPath);
		const sessionManager = sessionPath ? SessionManager.open(sessionPath) : SessionManager.create(cwd);
		this.runtime = await createAgentSessionRuntime(this.createRuntime, { cwd, agentDir: getAgentDir(), sessionManager });
		// 新建 / 切换 / 分叉会话（无论由界面还是扩展命令发起）后 pi 先调用它，再执行扩展传入的 withSession 回调。
		// 在这里通知界面，使 withSession 中弹出的对话框出现时界面已切到新会话
		this.runtime.setRebindSession(async () => {
			this.resetApprovals();
			await this.bind();
			this.changed();
		});
		for (const diagnostic of this.runtime.diagnostics ?? []) {
			this.emit({ type: "notice", level: "warning", text: formatDiagnostic(diagnostic) });
		}
		await this.bind();
		return this.stateOf();
	}

	/** 运行时替换会话后，事件订阅与扩展绑定都属于旧会话，必须重新绑定 */
	private async bind(): Promise<void> {
		this.subagentControls.cancelAll();
		this.unsubscribe?.();
		this.extUI.cancelAll();
		const session = this.session;
		this.workMode = restoredWorkMode(session.sessionManager.getBranch());
		const runtime = this.requireRuntime();
		await session.bindExtensions({
			uiContext: this.extUI.createContext(),
			mode: "rpc",
			commandContextActions: {
				waitForIdle: () => this.session.waitForIdle(),
				newSession: (options) => runtime.newSession(options),
				fork: async (entryId, options) => ({ cancelled: (await runtime.fork(entryId, options)).cancelled }),
				navigateTree: async (targetId, options) => {
					this.extUI.cancelAll();
					const result = await this.session.navigateTree(targetId, options);
					if (!result.cancelled) {
						this.workMode = restoredWorkMode(this.session.sessionManager.getBranch());
						this.changed();
					}
					return { cancelled: result.cancelled };
				},
				// 扩展代码本身在本机运行，其传入的会话路径不经过界面，交给 pi 校验即可
				switchSession: (sessionPath, options) => runtime.switchSession(sessionPath, options),
				reload: async () => {
					await this.session.reload();
					this.changed();
				},
			},
			onError: (err) => {
				this.emit({ type: "notice", level: "error", text: `扩展出错（${err.event}）：${err.error}
${err.extensionPath}` });
			},
		});
		this.unsubscribe = session.subscribe((event) => {
			if (event.type === "agent_start") this.applyCompactionPolicy("active");
			if (event.type === "compaction_end") {
				this.lastCompactionAt = Date.now();
				if ((event as { result?: unknown }).result) this.compactedSinceLastSettle = true;
				this.schedulePromptFlush();
			}
			for (const out of toSessionEvents(event)) {
				if (out.type === "agent_settled") {
					// 运行结束后恢复空闲阈值；如果本轮超过空闲线，后台再生成完整摘要。
					this.applyCompactionPolicy("idle");
					this.emit({ ...out, contextUsage: toContextUsage(session) });
					if (this.compactedSinceLastSettle) {
						this.compactedSinceLastSettle = false;
						this.changed();
					}
					this.scheduleIdleCompaction();
				} else this.emit(out);
			}
			if (event.type === "message_end" || event.type === "compaction_end") {
				const contextUsage = toContextUsage(session);
				if (contextUsage) this.emit({ type: "context_usage", contextUsage });
			}
			if (event.type === "agent_settled" && this.reloadPending) {
				this.reloadPending = false;
				void this.reloadResources();
			}
		});
		this.applyCompactionPolicy(session.isStreaming ? "active" : "idle");
	}

	private applyCompactionPolicy(mode: CompactionPolicyMode): ResolvedCompactionPolicy | null {
		const session = this.session;
		const model = session.model;
		if (!model) return null;
		const policy = resolveCompactionPolicy(
			model,
			readCompactionPolicySettings(session.settingsManager.getGlobalSettings()),
			mode,
		);
		if (!policy) return null;
		session.settingsManager.applyOverrides({
			compaction: {
				enabled: policy.enabled,
				reserveTokens: policy.reserveTokens,
				keepRecentTokens: policy.keepRecentTokens,
				modelOverrides: {
					[`${model.provider}/${model.id}`]: {
						reserveTokens: policy.reserveTokens,
						keepRecentTokens: policy.keepRecentTokens,
					},
				},
			},
		});
		return policy;
	}

	/** 当前投影里已有 context_edit 删除的记录吗？用于恢复旧会话时一次清理。 */
	private omitAbortedAttempts(): boolean {
		const session = this.session;
		const branch = session.sessionManager.getBranch();
		const already = new Set(branch.flatMap((entry) => (entry.type === "context_edit" && entry.replacement === null ? [entry.targetId] : [])));
		const droppedToolCalls = new Set<string>();
		const aborted: string[] = [];
		for (const entry of branch) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			if (entry.message.stopReason !== "aborted" && entry.message.stopReason !== "error") continue;
			for (const block of entry.message.content) {
				if (block.type !== "toolCall") continue;
				droppedToolCalls.add(block.id);
			}
			aborted.push(entry.id);
		}
		if (aborted.length === 0 && droppedToolCalls.size === 0) return false;
		let appended = false;
		for (const assistant of aborted) {
			if (already.has(assistant)) continue;
			session.sessionManager.appendContextEdit(assistant, null);
			already.add(assistant);
			appended = true;
		}
		if (droppedToolCalls.size > 0) {
			for (const entry of branch) {
				if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
				if (!droppedToolCalls.has(entry.message.toolCallId) || already.has(entry.id)) continue;
				session.sessionManager.appendContextEdit(entry.id, null);
				already.add(entry.id);
				appended = true;
			}
		}
		if (!appended) return false;
		session.refreshContext();
		return true;
	}

	private schedulePromptFlush(): void {
		if (this.pendingPrompts.length === 0) return;
		const timer = setTimeout(() => {
			void this.flushPendingPrompts();
		}, 0);
		timer.unref?.();
	}

	private scheduleIdleCompaction(): void {
		if (this.idleCompactionTimer) clearTimeout(this.idleCompactionTimer);
		this.idleCompactionTimer = setTimeout(() => {
			this.idleCompactionTimer = undefined;
			void this.maybeIdleCompact();
		}, 0);
		this.idleCompactionTimer.unref?.();
	}

	/** 仅在本轮回答已结束、用户空闲时调用：后台压缩，不阻塞用户看回答。 */
	private async maybeIdleCompact(): Promise<void> {
		const session = this.session;
		if (session.isStreaming || session.isCompacting || this.idleCompactionPromise) return;
		if (this.pendingPrompts.length > 0) {
			await this.flushPendingPrompts();
			return;
		}
		const policy = this.applyCompactionPolicy("idle");
		if (!policy?.enabled) return;
		const usage = toContextUsage(session);
		if (!usage || typeof usage.tokens !== "number" || usage.tokens <= policy.thresholdTokens) return;
		// 避免刚压完就因估算误差再次摘要。
		if (Date.now() - this.lastCompactionAt < 30_000) return;
		this.lastCompactionAt = Date.now();
		this.idleCompactionPromise = (async () => {
			try {
				await session.compact();
				this.compactedSinceLastSettle = false;
				this.changed();
			} catch (error) {
				// 摘要失败/取消时压缩扩展已发出具体错误或停止提示；pi 会再包一层
				// “Compaction cancelled”，不要重复弹第二条没有信息量的错误。
				const message = errorText(error);
				if (!message.includes("Compaction cancelled")) {
					this.emit({ type: "notice", level: "error", text: `后台压缩上下文失败：${message}` });
				}
			} finally {
				this.idleCompactionPromise = null;
				this.applyCompactionPolicy("idle");
				void this.flushPendingPrompts();
			}
		})();
		await this.idleCompactionPromise;
	}

	private async waitUntilStreaming(session: AgentSession, timeoutMs = 1_500): Promise<void> {
		const started = Date.now();
		while (!session.isStreaming && !session.isCompacting && Date.now() - started < timeoutMs) {
			await new Promise((resolve) => setTimeout(resolve, 15));
		}
	}

	/** 压缩期间排队的消息，在压缩结束后按顺序补发。 */
	private async flushPendingPrompts(): Promise<void> {
		if (this.flushingPrompts || this.pendingPrompts.length === 0) return;
		this.flushingPrompts = true;
		try {
			while (this.pendingPrompts.length > 0) {
				const session = this.session;
				if (session.isCompacting || this.idleCompactionPromise) return;
				const item = this.pendingPrompts.shift()!;
				try {
					if (!session.isStreaming) this.applyCompactionPolicy("active");
					const result = await this.deliverPrompt(item.message, item.images, item.streamingBehavior);
					if (this.pendingPrompts.length > 0 && result.disposition === "started") await this.waitUntilStreaming(session);
				} catch (error) {
					this.emit({ type: "notice", level: "error", text: errorText(error) });
				}
			}
		} finally {
			this.flushingPrompts = false;
		}
	}

	private stateOf(): SessionState {
		const session = this.session;
		const state: SessionState = { ...toSessionState(session), workMode: this.workMode, trust: getProjectTrust(session.sessionManager.getCwd()) };
		if (this.ops) {
			state.ops = { ...this.ops.info };
			// 运维会话不需要项目信任（占位目录里没有项目配置）
			delete state.trust;
		}
		return state;
	}

	private changed(): SessionState {
		const state = this.stateOf();
		this.emit({ type: "session_changed", state });
		return state;
	}

	private setWorkMode(mode: WorkMode): void {
		if (mode !== "plan" && mode !== "execute") throw new Error("无效的工作模式");
		this.session.sessionManager.appendCustomEntry(WORK_MODE_ENTRY, { mode });
		this.workMode = mode;
		this.emit({ type: "work_mode_changed", mode });
	}

	// ----- 工具审批 -----

	/**
	 * 是否需要确认：
	 * - 数据库 / SSH 连接在任何模式下都要确认、不受「始终允许」影响
	 * - 本地会话按工具名判断（只读工具在 ask_writes 下自动执行）
	 * - 运维会话按命令内容判断：高危在任何模式下都要确认、不受「始终允许」影响；
	 *   ask_writes 下只读命令自动执行；auto 下非高危自动执行
	 */
	private needsApproval(toolName: string, risk: ApprovalRisk | undefined): boolean {
		if (risk?.forced) return true;
		if (risk) {
			if (risk.level === "danger") return true;
			if (this.approvalMode === "auto" || this.allowedTools.has(toolName)) return false;
			if (this.approvalMode === "ask_all") return true;
			return risk.level !== "read";
		}
		if (this.approvalMode === "auto" || this.allowedTools.has(toolName)) return false;
		if (this.approvalMode === "ask_all") return true;
		return !READ_ONLY_TOOLS.has(toolName);
	}

	private assess(request: ApprovalRequest): ApprovalRisk | undefined {
		const { risk, reasons, forced } = assessToolCall(request.toolName, request.input);
		if (!this.ops && (request.toolName === "generate_image" || request.toolName === "edit_image")) {
			return { level: "write", reasons: ["图片生成/编辑会调用图片服务并可能按张计费，请确认提示词、模型和尺寸"] };
		}
		// 本地会话仍按工具名审批；但数据库 / SSH 连接是全局强制确认，必须把风险评估带出来。
		if (!this.ops && !forced) return undefined;
		return { level: risk, reasons, ...(forced ? { forced: true } : {}) };
	}

	private approve(request: ApprovalRequest, signal: AbortSignal | undefined): Promise<string | null> {
		// 计划限制优先于自动审批及「本会话始终允许」，未知工具一律禁止。
		if (this.workMode === "plan" && !allowedInPlan(request.toolName)) {
			return Promise.resolve("计划模式禁止此工具。只能只读探索、ask_user 提问和 submit_plan 提交计划；须用户确认计划后才能修改或运行命令。");
		}
		// 主进程对项目服务逐次审批，不走本地自动/常驻审批设置。
		if (request.toolName === START_PROJECT_SERVICE) {
			return Promise.resolve(this.projectService && !this.ops ? null : "仅支持已启用项目服务的本地父会话");
		}
		// 决策工具本身会等待用户应答，无需再套一层工具执行审批。
		if (DECISION_TOOLS.has(request.toolName) || request.toolName === "propose_project_memory") return Promise.resolve(null);
		const risk = this.assess(request);
		if (!this.needsApproval(request.toolName, risk)) return Promise.resolve(null);
		if (signal?.aborted) return Promise.resolve("运行已中断");
		return new Promise((resolve) => {
			const onAbort = () => this.resolveApproval(request.toolCallId, "deny", "运行已中断");
			signal?.addEventListener("abort", onAbort, { once: true });
			this.pendingApprovals.set(request.toolCallId, {
				toolName: request.toolName,
				danger: risk?.level === "danger",
				forced: risk?.forced === true,
				resolve: (decision, reason) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(decision === "deny" ? (reason ?? "用户拒绝执行此工具调用") : null);
				},
			});
			this.emit({
				type: "approval_request",
				toolCallId: request.toolCallId,
				toolName: request.toolName,
				args: request.input,
				risk,
			});
		});
	}

	private resolveApproval(toolCallId: string, decision: ApprovalDecision, reason?: string): void {
		const pending = this.pendingApprovals.get(toolCallId);
		if (!pending) return;
		this.pendingApprovals.delete(toolCallId);
		// 高危操作和数据库 / SSH 连接的「始终允许」按单次允许处理，不放开整个工具
		if (decision === "allow_session" && !pending.danger && !pending.forced) this.allowedTools.add(pending.toolName);
		pending.resolve(decision, reason);
		this.emit({ type: "approval_resolved", toolCallId, decision });
	}

	private denyAllPending(reason: string): void {
		for (const id of [...this.pendingApprovals.keys()]) this.resolveApproval(id, "deny", reason);
	}

	/** 切换会话时清空“本会话始终允许”的工具 */
	private resetApprovals(): void {
		this.projectService?.cancelAll();
		this.subagentControls.cancelAll();
		this.denyAllPending("会话已切换");
		this.allowedTools.clear();
	}

	// ----- 命令 -----

	async handle(command: SessionCommand): Promise<CommandResultMap[SessionCommand["type"]]> {
		const session = this.session;
		switch (command.type) {
			case "prompt":
				return this.prompt(command.message, command.images, command.streamingBehavior);
			case "clear_queue": {
				// 先读取完整消息（含图片）再清空，供界面「取回」到输入框。
				const queue = readQueuedMessages(session);
				session.clearQueue();
				return queue;
			}
			case "reorder_queue":
				return this.reorderQueue(command.steering, command.followUp);
			case "stop_subagent":
				if (typeof command.runId !== "string" || (command.taskId !== undefined && typeof command.taskId !== "string")) throw new Error("无效的子代理停止请求");
				return { accepted: this.subagentControls.stop(command.runId, command.taskId) };
			case "abort":
				this.projectService?.cancelAll();
				this.subagentControls.cancelAll();
				this.denyAllPending("用户中断了运行");
				this.extUI.cancelAll();
				if (this.idleCompactionTimer) { clearTimeout(this.idleCompactionTimer); this.idleCompactionTimer = undefined; }
				if (this.pendingPrompts.length > 0) {
					this.pendingPrompts.length = 0;
					this.emit({ type: "notice", level: "warning", text: "已取消压缩期间排队的消息" });
				}
				await session.abort();
				if (this.omitAbortedAttempts()) this.changed();
				return null;
			case "compact":
				return this.compactContext(command.instructions);
			case "get_state":
				return this.stateOf();
			case "get_messages": {
				const entryIds = messageEntryIds(session);
				const aligned = entryIds.length === session.messages.length;
				return session.messages.flatMap((m, i) => {
					const message = toChatMessage(m, aligned ? entryIds[i] : undefined);
					return message ? [message] : [];
				});
			}
			case "get_tree":
				return {
					tree: toTree(session.sessionManager.getTree()),
					leafId: session.sessionManager.getLeafId(),
				};
			case "navigate_tree": {
				this.extUI.cancelAll();
				const result = await session.navigateTree(command.entryId, { summarize: command.summarize });
				if (!result.cancelled) {
					this.workMode = restoredWorkMode(session.sessionManager.getBranch());
					this.changed();
				}
				return { cancelled: result.cancelled, editorText: result.editorText };
			}
			case "fork": {
				this.resetApprovals();
				const result = await this.requireRuntime().fork(command.entryId, { position: command.position });
				const state = this.stateOf();
				return { cancelled: result.cancelled, editorText: result.selectedText, state };
			}
			case "set_label":
				session.sessionManager.appendLabelChange(command.entryId, command.label || undefined);
				return null;
			case "get_available_models": {
				const models = await session.modelRuntime.getAvailable();
				return models.flatMap((m) => toModelInfo(m) ?? []);
			}
			case "set_model": {
				const model = session.modelRuntime.getModel(command.provider, command.modelId);
				if (!model) throw new Error(`找不到模型：${command.provider}/${command.modelId}`);
				await session.setModel(model);
				this.applyCompactionPolicy(session.isStreaming ? "active" : "idle");
				return this.stateOf();
			}
			case "set_thinking_level":
				session.setThinkingLevel(command.level);
				return this.stateOf();
			case "new_session":
				this.resetApprovals();
				await this.requireRuntime().newSession();
				return this.stateOf();
			case "switch_session":
				this.resetApprovals();
				await this.requireRuntime().switchSession(command.sessionPath);
				return this.stateOf();
			case "set_session_name":
				session.setSessionName(command.name.trim());
				return null;
			case "set_work_mode":
				if (session.isStreaming || this.extUI.hasPending || this.pendingApprovals.size > 0) throw new Error("请先结束当前运行或中断，再切换工作模式");
				this.setWorkMode(command.mode);
				return this.stateOf();
			case "set_approval_mode":
				this.approvalMode = command.mode;
				// 切换到自动模式时，放行正在等待的请求（高危操作除外）
				if (command.mode === "auto") {
					for (const [id, pending] of [...this.pendingApprovals]) if (!pending.danger) this.resolveApproval(id, "allow");
				}
				return null;
			case "respond_approval":
				this.resolveApproval(command.toolCallId, command.decision);
				return null;
			case "respond_ext_ui":
				this.extUI.respond(command.id, command);
				return null;
			case "set_project_trust": {
				if (this.ops) throw new Error("运维会话没有项目信任设置");
				const cwd = session.sessionManager.getCwd();
				if (session.isStreaming) throw new Error("请先等待当前运行结束");
				setProjectTrust(cwd, command.trusted);
				// 重建运行时，使新的信任状态生效（保留当前会话）
				this.resetApprovals();
				const file = session.sessionFile;
				if (file && existsSync(file)) await this.requireRuntime().switchSession(file);
				else await this.requireRuntime().newSession();
				return this.stateOf();
			}
			case "reload_resources":
				if (session.isStreaming) {
					this.reloadPending = true;
					return { deferred: true };
				}
				await this.reloadResources();
				return { deferred: false };
			case "get_commands":
				return this.commands();
			case "refresh_config":
				// 凭据与 models.json 由 ModelRuntime 重新加载；settings.json 由 SettingsManager 重新读取
				await session.settingsManager.reload();
				await session.modelRuntime.refresh();
				this.applyCompactionPolicy(session.isStreaming ? "active" : "idle");
				return this.stateOf();
		}
	}

	private async compactContext(instructions?: string): Promise<{ tokensBefore: number; estimatedTokensAfter: number }> {
		const session = this.session;
		if (session.isStreaming) throw new Error("请先中断当前任务，再压缩上下文");
		if (session.isCompacting || this.idleCompactionPromise) throw new Error("上下文正在压缩，请稍候");
		if (this.idleCompactionTimer) { clearTimeout(this.idleCompactionTimer); this.idleCompactionTimer = undefined; }
		if (this.omitAbortedAttempts()) this.changed();
		this.applyCompactionPolicy("idle");
		const text = typeof instructions === "string" ? instructions.trim().slice(0, 4_000) : "";
		try {
			const result = await session.compact(text || undefined);
			this.compactedSinceLastSettle = false;
			this.changed();
			return {
				tokensBefore: result.tokensBefore,
				estimatedTokensAfter: result.estimatedTokensAfter ?? toContextUsage(session)?.tokens ?? 0,
			};
		} catch (error) {
			// 压缩扩展失败时已通知具体原因；pi 统一抛 Compaction cancelled，
			// 这里吞掉重复错误，避免界面再弹一条“Compaction cancelled”。
			if (errorText(error).includes("Compaction cancelled")) {
				const tokens = toContextUsage(session)?.tokens ?? 0;
				return { tokensBefore: tokens, estimatedTokensAfter: tokens };
			}
			throw error;
		} finally {
			this.applyCompactionPolicy("idle");
			void this.flushPendingPrompts();
		}
	}

	private async reloadResources(): Promise<void> {
		try {
			await this.session.reload();
			this.applyCompactionPolicy(this.session.isStreaming ? "active" : "idle");
			this.emit({ type: "notice", level: "info", text: "技能与扩展已重新加载" });
			this.changed();
		} catch (error) {
			this.emit({ type: "notice", level: "error", text: `重新加载失败：${errorText(error)}` });
		}
	}

	private commands(): SlashCommand[] {
		const session = this.session;
		const out: SlashCommand[] = [];
		for (const c of session.extensionRunner.getRegisteredCommands()) {
			out.push({ name: c.invocationName, description: c.description, source: "extension" });
		}
		if (!out.some((command) => command.name === "compact")) {
			out.unshift({ name: "compact", description: "立即压缩当前上下文（保留最近消息，原始记录不删除）", source: "extension" });
		}
		for (const t of session.promptTemplates) out.push({ name: t.name, description: t.description, source: "prompt" });
		for (const s of session.resourceLoader.getSkills().skills) {
			out.push({ name: `skill:${s.name}`, description: s.description, source: "skill" });
		}
		return out;
	}

	/**
	 * pi 的 prompt() 会等到整轮运行结束才 resolve。
	 * 这里在 pi 接受（或排队、被扩展处理）后立即返回，运行中的错误通过事件上报。
	 */
	private prompt(
		message: string,
		images: ImageAttachment[] | undefined,
		streamingBehavior: "steer" | "followUp" | undefined,
	): Promise<CommandResultMap["prompt"]> {
		const session = this.session;
		if (this.idleCompactionTimer) {
			clearTimeout(this.idleCompactionTimer);
			this.idleCompactionTimer = undefined;
		}
		const trimmed = message.trim();
		const compactMatch = /^\/compact(?:\s+([\s\S]*))?$/.exec(trimmed);
		if (compactMatch) {
			if (session.isStreaming) {
				this.emit({ type: "notice", level: "warning", text: "请先中断当前任务，再压缩上下文" });
			} else if (session.isCompacting || this.idleCompactionPromise) {
				this.emit({ type: "notice", level: "info", text: "上下文正在压缩中，请稍候" });
			} else {
				void this.compactContext(compactMatch[1]?.trim()).catch((error: unknown) => {
					this.emit({ type: "notice", level: "error", text: `上下文压缩失败：${errorText(error)}` });
				});
			}
			return Promise.resolve({ disposition: "handled" });
		}
		// pi 在压缩进行中会拒绝 prompt；这里缓存并在压缩结束后按顺序补发。
		if (session.isCompacting || this.idleCompactionPromise) {
			this.pendingPrompts.push({ message, images, streamingBehavior });
			this.emit({ type: "notice", level: "info", text: "正在压缩上下文，消息已排队，完成后自动发送" });
			return Promise.resolve({ disposition: "queued" });
		}
		if (!session.isStreaming) {
			// 清掉旧会话遗留的半截 aborted assistant，避免它们继续计入模型投影和估算。
			if (this.omitAbortedAttempts()) this.changed();
			this.applyCompactionPolicy("active");
		}
		return this.deliverPrompt(message, images, streamingBehavior);
	}

	private deliverPrompt(
		message: string,
		images: ImageAttachment[] | undefined,
		streamingBehavior: "steer" | "followUp" | undefined,
	): Promise<CommandResultMap["prompt"]> {
		const session = this.session;
		const behavior = session.isStreaming ? (streamingBehavior ?? "followUp") : undefined;
		return new Promise((resolve, reject) => {
			let accepted = false;
			session
				.prompt(message, {
					// 空数组按未传处理；pi 在运行中排队时会带着图片一起送达
					images: images && images.length > 0 ? images : undefined,
					streamingBehavior: behavior,
					preflightResult: (disposition) => {
						accepted = true;
						resolve({ disposition });
					},
				})
				.then(() => {
					if (!accepted) resolve({ disposition: "handled" });
				})
				.catch((error: unknown) => {
					if (!accepted) reject(error);
					else this.emit({ type: "notice", level: "error", text: errorText(error) });
				});
		});
	}

	/**
	 * pi 的队列是 FIFO，没有重排 API，这里用「清空后按新顺序重新入队」实现排序。
	 * 用内部入队方法（不再展开模板、不重复触发扩展 input handler），并尽量在一次同步执行内完成，
	 * 避免 agent 在重排中途取走消息造成顺序错乱。
	 */
	private async reorderQueue(steering: string[], followUp: string[]): Promise<{ steering: string[]; followUp: string[] }> {
		const session = this.session;
		const internals = session as unknown as {
			_queueSteer?: (text: string, images?: ImageAttachment[]) => Promise<void>;
			_queueFollowUp?: (text: string, images?: ImageAttachment[]) => Promise<void>;
		};
		if (typeof internals._queueSteer !== "function" || typeof internals._queueFollowUp !== "function") {
			throw new Error("当前 pi 版本不支持队列重排");
		}
		// 清除前先保留每条消息的图片，重排后按文本多重集把附件补回去。
		const before = readQueuedMessages(session);
		const next = { steering: [...steering], followUp: [...followUp] };
		// 多重集校验：界面操作期间队列可能变化（新消息入队或被送达）
		const counts = new Map<string, number>();
		for (const item of [...before.steering, ...before.followUp]) counts.set(item.text, (counts.get(item.text) ?? 0) + 1);
		for (const text of [...next.steering, ...next.followUp]) counts.set(text, (counts.get(text) ?? 0) - 1);
		if ([...counts.values()].some((n) => n !== 0)) throw new Error("队列已变化，请重试");

		session.clearQueue();
		const pool = [...before.steering, ...before.followUp];
		const take = (text: string): QueuedMessage | undefined => {
			const index = pool.findIndex((item) => item.text === text);
			return index >= 0 ? pool.splice(index, 1)[0] : undefined;
		};
		try {
			for (const text of next.steering) await internals._queueSteer(text, take(text)?.images);
			for (const text of next.followUp) await internals._queueFollowUp(text, take(text)?.images);
		} catch (error) {
			// 中途失败时恢复原队列（连同图片），避免消息丢失。
			session.clearQueue();
			for (const item of before.steering) await internals._queueSteer(item.text, item.images);
			for (const item of before.followUp) await internals._queueFollowUp(item.text, item.images);
			throw error;
		}
		return { steering: [...session.getSteeringMessages()], followUp: [...session.getFollowUpMessages()] };
	}

	private requireRuntime(): AgentSessionRuntime {
		if (!this.runtime) throw new Error("会话尚未初始化");
		return this.runtime;
	}

	async dispose(): Promise<void> {
		if (this.idleCompactionTimer) { clearTimeout(this.idleCompactionTimer); this.idleCompactionTimer = undefined; }
		this.pendingPrompts.length = 0;
		this.projectService?.cancelAll();
		this.subagentControls.cancelAll();
		this.denyAllPending("会话已关闭");
		this.extUI.cancelAll();
		this.unsubscribe?.();
		await this.runtime?.dispose();
		this.runtime = undefined;
	}
}

function formatDiagnostic(diagnostic: unknown): string {
	if (diagnostic && typeof diagnostic === "object" && "message" in diagnostic) {
		return String((diagnostic as { message: unknown }).message);
	}
	return String(diagnostic);
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
