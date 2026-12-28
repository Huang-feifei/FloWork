/**
 * 仅精简压缩请求，不改写原始会话或正常对话请求。
 * Pi 1.1.0 的摘要序列化会完整带入历史 thinking；长工具轮次中它可能占绝大多数输入。
 * 通过公开的 session_before_compact / compact API 复用原来的摘要格式、预算和截断检查。
 */
import { type AgentMessage, type StreamFn } from "@earendil-works/pi-agent-core";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import {
	type AgentSession,
	compact,
	type ContextEditEntryDraft,
	convertToLlm,
	estimateTokens,
	type ExtensionFactory,
	type ProjectedSessionEntry,
	type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { readCompactionPolicySettings, resolveCompactionPolicy } from "@shared/compaction-policy";

type Preparation = SessionBeforeCompactEvent["preparation"];
/** fromHook 摘要的文件清单由扩展负责继承，只识别自己的版本标记。 */
const DETAILS_VERSION = 1;

/** 摘要输出上限：足够容纳长会话摘要，又不会按模型的最大输出上限全部预留。 */
const SUMMARY_MAX_TOKENS = 16_384;

/**
 * 移除摘要不需要的内容：thinking、中断/失败的半截 assistant 及其孤立工具结果。
 * 只改摘要请求的副本，不触碰原始会话记录。
 */
function withoutThinking(messages: AgentMessage[]): AgentMessage[] {
	const droppedToolCalls = new Set<string>();
	for (const message of messages) {
		if (message.role !== "assistant" || (message.stopReason !== "aborted" && message.stopReason !== "error")) continue;
		for (const block of message.content) if (block.type === "toolCall") droppedToolCalls.add(block.id);
	}
	const out: AgentMessage[] = [];
	for (const message of messages) {
		if (message.role === "assistant") {
			if (message.stopReason === "aborted" || message.stopReason === "error") continue;
			if (message.content.some((block) => block.type === "thinking")) {
				out.push({ ...message, content: message.content.filter((block) => block.type !== "thinking") });
				continue;
			}
		}
		if (message.role === "toolResult" && droppedToolCalls.has(message.toolCallId)) continue;
		out.push(message);
	}
	return out;
}

export function prepareCompactionInput(event: SessionBeforeCompactEvent): Preparation {
	const source = event.preparation;
	const fileOps = {
		read: new Set(source.fileOps.read),
		written: new Set(source.fileOps.written),
		edited: new Set(source.fileOps.edited),
	};
	// Pi 不继承 fromHook 的 details。补回上一份 FloWork 摘要的累积文件清单，
	// 但不能混入已被上下文投影排除的摘要，或第三方扩展的自定义 details。
	if (source.previousSummary !== undefined) {
		const previous = event.branchEntries.findLast((entry) => entry.type === "compaction" && entry.summary === source.previousSummary);
		if (previous?.type === "compaction" && previous.fromHook) {
			const details = previous.details as { floworkCompaction?: unknown; readFiles?: unknown; modifiedFiles?: unknown } | undefined;
			if (details?.floworkCompaction === DETAILS_VERSION) {
				if (Array.isArray(details.readFiles)) for (const path of details.readFiles) if (typeof path === "string") fileOps.read.add(path);
				if (Array.isArray(details.modifiedFiles)) for (const path of details.modifiedFiles) if (typeof path === "string") fileOps.edited.add(path);
			}
		}
	}
	return {
		...source,
		messagesToSummarize: withoutThinking(source.messagesToSummarize),
		turnPrefixMessages: withoutThinking(source.turnPrefixMessages),
		fileOps,
	};
}

export function createCompactionExtension(getSession: () => AgentSession): ExtensionFactory {
	return (pi) => {
		pi.on("session_before_compact", async (event, ctx) => {
			try {
				event.signal.throwIfAborted();
				const session = getSession();
				const selectedModel = ctx.model;
				if (!selectedModel) throw new Error("尚未选择模型");
				// 与 Pi 内置摘要一致：虚拟模型先路由，再按实际模型限制计算预算。
				const { model, thinkingLevel } = selectedModel.api === "pi-virtual"
					? await session.modelRuntime.resolveModel(selectedModel, convertToLlm(session.messages), {
						reason: "direct", thinkingLevel: session.thinkingLevel, signal: event.signal,
					})
					: { model: selectedModel, thinkingLevel: session.thinkingLevel };
				event.signal.throwIfAborted();
				// 常规请求由 registry 保留供应商配置、请求时认证和 OAuth 路由；
				// SDK 调用方若显式替换 streamFunction，仍尊重它（离线回归也走此入口）。
				const customTransport = session.agent.streamFunction !== streamSimple;
				const transport: StreamFn = customTransport
					? session.agent.streamFunction
					: (target, context, options) => ctx.modelRegistry.streamSimple(target, context, options);
				let auth: Awaited<ReturnType<AgentSession["modelRuntime"]["getAuth"]>>;
				if (customTransport) {
					try {
						auth = await session.modelRuntime.getAuth(model, { signal: event.signal });
					} catch (error) {
						// 与 SDK 自定义传输一致：允许完全离线 / 自带认证的传输，取消不能吞掉。
						if (event.signal.aborted) throw error;
					}
				}
				const requestModel = auth?.auth.baseUrl ? { ...model, baseUrl: auth.auth.baseUrl } : model;
				const headers = auth?.auth.headers
					? Object.fromEntries(Object.entries(auth.auth.headers).filter((entry): entry is [string, string] => entry[1] !== null))
					: undefined;
				const checkedStream: StreamFn = async (target, context, options) => {
					// 摘要请求限制输出长度并压低推理开销：思考模型 high/xhigh 的推理
					// 会先吃掉输出预算，导致摘要正文还没写完就触发 length/token cap。
					// 正常对话请求完全不受影响。
					const limitedOptions = {
						...(options ?? {}),
						maxTokens: Math.min(options?.maxTokens ?? SUMMARY_MAX_TOKENS, SUMMARY_MAX_TOKENS),
						reasoning: "minimal" as const,
					};
					const stream = await transport(target, context, limitedOptions);
					const response = await stream.result();
					event.signal.throwIfAborted();
					// length/error 仍交给 compact 的原生检查；额外阻止取消、延迟及空摘要。
					if (!["stop", "length", "error"].includes(response.stopReason)) {
						throw new Error(`摘要未正常完成（${response.stopReason}），未保存摘要`);
					}
					if (response.stopReason === "stop" && !response.content.some((block) => block.type === "text" && block.text.trim())) {
						throw new Error("模型返回空摘要，未保存摘要");
					}
					return stream;
				};
				const result = await compact(
					prepareCompactionInput(event), requestModel, auth?.auth.apiKey, headers, event.customInstructions,
					event.signal, thinkingLevel, checkedStream, auth?.env, session.settingsManager.getRetrySettings(),
				);
				event.signal.throwIfAborted();
				return {
					compaction: { ...result, details: { ...(result.details as object), floworkCompaction: DETAILS_VERSION } },
				};
			} catch (error) {
				if (!event.signal.aborted) {
					const message = error instanceof Error ? error.message : String(error);
					ctx.ui.notify(`上下文压缩失败：${message}。原始记录已保留，未写入新摘要。`, "error");
				}
				// Pi 会吞掉扩展抛出的异常并回落默认摘要。必须明确 cancel，
				// 否则失败后会再次发送未精简的历史，造成重复计费或再度撞限。
				return { cancel: true };
			}
		});
	};
}

/** 运行中本地瘦身的保守参数：只裁旧条目，保留最近工具结果与全部用户消息。 */
const SLIM_KEEP_RECENT_TOOL_RESULTS = 6;
const SLIM_KEEP_RECENT_ASSISTANTS = 6;
const SLIM_TOOL_RESULT_HEAD = 1_200;
const SLIM_TOOL_RESULT_TAIL = 500;
const SLIM_TOOL_RESULT_MAX_CHARS = 2_200;

function truncateToolResult(text: string): string {
	if (text.length <= SLIM_TOOL_RESULT_MAX_CHARS) return text;
	return `${text.slice(0, SLIM_TOOL_RESULT_HEAD)}\n…[旧工具输出已截断，共 ${text.length} 字符；原始记录保留在会话中]…\n${text.slice(-SLIM_TOOL_RESULT_TAIL)}`;
}

/**
 * 纯函数：从当前投影里挑出可以瞬间瘦身的旧条目。
 * - 旧 assistant：只移除 thinking，保留正文和所有 toolCall
 * - 旧 toolResult：截断超长文本、去掉旧图片（保留 error 标记）
 * - 最近几轮工具结果、所有用户消息、摘要条目都不动
 */
export function planLocalSlimming(
	entries: readonly ProjectedSessionEntry[],
	edited: ReadonlySet<string>,
): ContextEditEntryDraft[] {
	const recentTools = new Set<string>();
	const recentAssistants = new Set<string>();
	let seenTools = 0;
	let seenAssistants = 0;
	for (let i = entries.length - 1; i >= 0 && (seenTools < SLIM_KEEP_RECENT_TOOL_RESULTS || seenAssistants < SLIM_KEEP_RECENT_ASSISTANTS); i--) {
		const entry = entries[i];
		if (!entry || entry.sourceEntry.type !== "message") continue;
		const message = entry.messages[0];
		if (!message) continue;
		if (message.role === "toolResult" && seenTools < SLIM_KEEP_RECENT_TOOL_RESULTS) {
			recentTools.add(entry.sourceEntry.id);
			seenTools++;
		} else if (message.role === "assistant" && seenAssistants < SLIM_KEEP_RECENT_ASSISTANTS) {
			recentAssistants.add(entry.sourceEntry.id);
			seenAssistants++;
		}
	}
	const drafts: ContextEditEntryDraft[] = [];
	for (const entry of entries) {
		if (entry.sourceEntry.type !== "message" || edited.has(entry.sourceEntry.id)) continue;
		const message = entry.messages[0];
		if (!message) continue;
		if (message.role === "assistant" && !recentAssistants.has(entry.sourceEntry.id)) {
			if (!message.content.some((block) => block.type === "thinking")) continue;
			const content = message.content.filter((block) => block.type !== "thinking");
			drafts.push({
				type: "context_edit",
				targetId: entry.sourceEntry.id,
				replacement: { content: content.length > 0 ? content : [{ type: "text", text: "[早期思考已省略]" }] },
			});
			continue;
		}
		if (message.role === "toolResult" && !recentTools.has(entry.sourceEntry.id)) {
			const text = message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
			const images = message.content.filter((block) => block.type === "image").length;
			if (images === 0 && text.length <= SLIM_TOOL_RESULT_MAX_CHARS) continue;
			const textPart = truncateToolResult(text) || "[旧工具输出已省略]";
			const content = textPart + (images > 0 ? `\n[已省略 ${images} 张图片]` : "");
			drafts.push({
				type: "context_edit",
				targetId: entry.sourceEntry.id,
				replacement: { content: [{ type: "text", text: content }] },
			});
		}
	}
	return drafts;
}

/**
 * 运行中无感瘦身 + 中断清理扩展：
 * - turn_end（还有工具结果要继续下一轮）时，若超过空闲压缩线，只做零模型调用的本地截断/去思考
 * - agent_before_settle 时，把中断/失败的半截 assistant 与孤立工具结果从模型投影中省略
 */
export function createContextSlimmingExtension(getSession: () => AgentSession): ExtensionFactory {
	return (pi) => {
		pi.on("turn_end", async (event) => {
			if (event.outcome !== "completed" || event.toolResults.length === 0) return;
			const session = getSession();
			const config = readCompactionPolicySettings(session.settingsManager.getGlobalSettings());
			const policy = resolveCompactionPolicy(session.model, config, "idle");
			if (!policy?.enabled) return;
			const tokens = event.context.contextMessages.reduce((sum, message) => sum + estimateTokens(message), 0);
			if (tokens <= policy.thresholdTokens) return;
			const branch = session.sessionManager.getBranch();
			const edited = new Set(branch.flatMap((entry) => (entry.type === "context_edit" ? [entry.targetId] : [])));
			const drafts = planLocalSlimming(event.context.contextEntries, edited);
			if (drafts.length === 0) return;
			return { entries: drafts };
		});
		pi.on("agent_before_settle", async (event) => {
			if (event.outcome !== "aborted" && event.outcome !== "error") return;
			const session = getSession();
			const already = new Set(session.sessionManager.getBranch().flatMap((entry) => (entry.type === "context_edit" ? [entry.targetId] : [])));
			const droppedToolCalls = new Set<string>();
			const drafts: ContextEditEntryDraft[] = [];
			for (const entry of event.context.contextEntries) {
				if (entry.sourceEntry.type !== "message") continue;
				const message = entry.sourceEntry.message;
				if (message.role === "assistant" && (message.stopReason === "aborted" || message.stopReason === "error")) {
					for (const block of message.content) if (block.type === "toolCall") droppedToolCalls.add(block.id);
					if (!already.has(entry.sourceEntry.id)) {
						drafts.push({ type: "context_edit", targetId: entry.sourceEntry.id, replacement: null });
						already.add(entry.sourceEntry.id);
					}
				}
			}
			for (const entry of event.context.contextEntries) {
				if (entry.sourceEntry.type !== "message" || already.has(entry.sourceEntry.id)) continue;
				const message = entry.sourceEntry.message;
				if (message.role === "toolResult" && droppedToolCalls.has(message.toolCallId)) {
					drafts.push({ type: "context_edit", targetId: entry.sourceEntry.id, replacement: null });
					already.add(entry.sourceEntry.id);
				}
			}
			if (drafts.length > 0) return { entries: drafts };
		});
	};
}
