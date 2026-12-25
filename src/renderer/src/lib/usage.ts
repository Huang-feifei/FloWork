import type { ChatMessage, ContextUsageInfo, ModelInfo } from "@shared/protocol";

/** SDK 的 input 是未缓存输入；缓存读写都是输入的一部分，必须一并累计。 */
export function summarizeUsage(messages: readonly ChatMessage[]) {
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let cost = 0;
	let lastContext = 0;
	for (const message of messages) {
		if (message.role !== "assistant" || !message.usage) continue;
		const usage = message.usage;
		input += usage.input + usage.cacheRead + usage.cacheWrite;
		output += usage.output;
		cacheRead += usage.cacheRead;
		cacheWrite += usage.cacheWrite;
		cost += usage.cost.total;
		if (usage.totalTokens > 0) lastContext = usage.totalTokens;
	}
	return { input, output, cacheRead, cacheWrite, cost, lastContext };
}

export type SessionUsagePartKey = "read" | "write" | "uncached" | "output" | "other" | "remaining" | "used";

export interface SessionUsagePart {
	key: SessionUsagePartKey;
	label: string;
	value: number;
}

/** Current branch usage for the durable usage card. All counts are tokens; rates are percentages. */
export interface SessionUsageContext {
	used: number | null;
	capacity: number | null;
	percent: number | null;
	remaining: number | null;
	estimated: boolean;
}

export interface SessionUsageView {
	modelLabel: string;
	windowSize: number | null;
	/** 当前上下文占用（优先取 worker 的投影/估算，不受压缩前旧请求用量影响） */
	context: SessionUsageContext;
	latest: {
		total: number;
		uncached: number;
		read: number;
		write: number;
		output: number;
		hitRate: number | null;
	} | null;
	remaining: number | null;
	percent: number | null;
	parts: SessionUsagePart[];
	totals: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		requests: number;
		cacheHitRate: number | null;
	};
}

function finiteNonNegative(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 最近一次有 token 数据的请求用于上下文占用、缓存命中率和构成；
 * 累计值只统计已载入当前分支中带 usage 的 assistant 消息，不与最近一次请求混算。
 */
export function sessionUsage(
	messages: readonly ChatMessage[],
	model?: ModelInfo | null,
	contextUsage?: ContextUsageInfo | null,
): SessionUsageView {
	const totals = summarizeUsage(messages);
	let requests = 0;
	let latestUsage: Extract<ChatMessage, { role: "assistant" }>["usage"] | undefined;
	for (const message of messages) {
		if (message.role !== "assistant" || !message.usage) continue;
		requests++;
		const usage = message.usage;
		const known = finiteNonNegative(usage.input) + finiteNonNegative(usage.cacheRead) + finiteNonNegative(usage.cacheWrite) + finiteNonNegative(usage.output);
		if (Math.max(finiteNonNegative(usage.totalTokens), known) > 0) latestUsage = usage;
	}

	const modelLabel = model ? [model.provider, model.name || model.id].filter(Boolean).join(" / ") : "";
	const windowSize = finiteNonNegative(model?.contextWindow) || null;
	let latest: SessionUsageView["latest"] = null;
	let remaining: number | null = null;
	let percent: number | null = null;
	const parts: SessionUsagePart[] = [];

	if (latestUsage) {
		const uncached = finiteNonNegative(latestUsage.input);
		const read = finiteNonNegative(latestUsage.cacheRead);
		const write = finiteNonNegative(latestUsage.cacheWrite);
		const output = finiteNonNegative(latestUsage.output);
		const known = uncached + read + write + output;
		const total = Math.max(finiteNonNegative(latestUsage.totalTokens), known);
		const input = uncached + read + write;
		latest = {
			total, uncached, read, write, output,
			hitRate: input > 0 ? (read / input) * 100 : null,
		};
		if (windowSize !== null) {
			remaining = Math.max(0, windowSize - total);
			percent = (total / windowSize) * 100;
		}
		const knownParts: SessionUsagePart[] = [
			{ key: "read", label: "缓存读取", value: read },
			{ key: "write", label: "缓存写入", value: write },
			{ key: "uncached", label: "未缓存输入", value: uncached },
			{ key: "output", label: "输出", value: output },
		];
		parts.push(...knownParts.filter((part) => part.value > 0));
		const other = Math.max(0, total - known);
		if (other > 0) parts.push({ key: "other", label: "其他用量", value: other });
		if (remaining !== null && remaining > 0) parts.push({ key: "remaining", label: "剩余空间", value: remaining });
	}

	let contextUsed = latest?.total ?? null;
	let contextCapacity = windowSize;
	let contextPercent = percent;
	let contextRemaining = remaining;
	let contextEstimated = false;
	if (contextUsage && Number.isFinite(contextUsage.contextWindow) && contextUsage.contextWindow > 0) {
		contextCapacity = contextUsage.contextWindow;
		if (typeof contextUsage.tokens === "number" && Number.isFinite(contextUsage.tokens) && contextUsage.tokens >= 0) {
			contextUsed = contextUsage.tokens;
			contextEstimated = contextUsage.estimated === true;
			contextRemaining = Math.max(0, contextCapacity - contextUsed);
			contextPercent = (contextUsed / contextCapacity) * 100;
		}
	}
	if (contextUsed !== null && contextCapacity !== null) {
		contextRemaining = Math.max(0, contextCapacity - contextUsed);
		contextPercent = (contextUsed / contextCapacity) * 100;
	}
	// 压缩/清理后，旧的请求用量明细已不代表当前上下文；只画「当前已用 + 剩余」。
	if (contextUsed !== null && (contextEstimated || contextUsed !== (latest?.total ?? null))) {
		parts.length = 0;
		if (contextUsed > 0) {
			parts.push({ key: "used", label: contextEstimated ? "已用上下文（估算）" : "已用上下文", value: contextUsed });
		}
		if (contextRemaining !== null && contextRemaining > 0) {
			parts.push({ key: "remaining", label: "剩余空间", value: contextRemaining });
		}
	}

	return {
		modelLabel,
		windowSize,
		context: {
			used: contextUsed,
			capacity: contextCapacity,
			percent: contextPercent,
			remaining: contextRemaining,
			estimated: contextEstimated,
		},
		latest,
		remaining: contextRemaining,
		percent: contextPercent,
		parts,
		totals: {
			input: totals.input,
			output: totals.output,
			cacheRead: totals.cacheRead,
			cacheWrite: totals.cacheWrite,
			cost: totals.cost,
			requests,
			cacheHitRate: totals.input > 0 ? (totals.cacheRead / totals.input) * 100 : null,
		},
	};
}
