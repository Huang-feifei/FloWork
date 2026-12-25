/**
 * 动态上下文压缩策略（worker 与界面共用同一套算法）。
 *
 * 旧的固定 reserveTokens=16384 在大窗口模型上会拖到接近上限才压缩；
 * 这里按模型窗口与输出上限计算「可用预算」，默认在可用预算的 85% 空闲压缩，
 * 运行中则到安全硬上限才让 pi 做全量摘要（平时由扩展做瞬时本地精简）。
 */

export const COMPACTION_SAFETY_TOKENS = 16_384;
export const DEFAULT_COMPACTION_TRIGGER_RATIO = 0.85;
export const MIN_COMPACTION_TRIGGER_RATIO = 0.5;
export const MAX_COMPACTION_TRIGGER_RATIO = 0.98;

export interface CompactionPolicyConfig {
	/** 自动压缩总开关；默认 true，读取 settings.json 的 compaction.enabled 与 flowork.compaction.enabled */
	enabled?: boolean;
	/** 空闲时按安全预算触发的比例（默认 0.85） */
	triggerRatio?: number;
	/** 摘要后保留的最近上下文 token；不填按窗口动态计算 */
	keepRecentTokens?: number;
}

export interface ResolvedCompactionPolicy {
	enabled: boolean;
	triggerRatio: number;
	/** pi 的 reserveTokens：contextWindow - thresholdTokens */
	reserveTokens: number;
	/** pi 的 keepRecentTokens：摘要时保留的最近 token */
	keepRecentTokens: number;
	/** 空闲时自动压缩的触发线 */
	thresholdTokens: number;
	/** 运行中允许到达的安全硬上限（= contextWindow - reserveTokens） */
	hardThresholdTokens: number;
}

export type CompactionPolicyMode = "idle" | "active";

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function positiveNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** 从完整 settings.json 读取压缩相关开关与比例，保持与 pi 原生 compaction 配置兼容。 */
export function readCompactionPolicySettings(settings: unknown): CompactionPolicyConfig {
	const root = asRecord(settings);
	const flowork = asRecord(root.flowork);
	const floworkCompaction = asRecord(flowork.compaction);
	const piCompaction = asRecord(root.compaction);
	const triggerRatio = positiveNumber(floworkCompaction.triggerRatio);
	const keepRecentTokens = positiveNumber(floworkCompaction.keepRecentTokens);
	return {
		enabled: piCompaction.enabled !== false && floworkCompaction.enabled !== false,
		...(triggerRatio !== undefined ? { triggerRatio } : {}),
		...(keepRecentTokens !== undefined ? { keepRecentTokens: Math.floor(keepRecentTokens) } : {}),
	};
}

export function resolveCompactionPolicy(
	model: { contextWindow?: number; maxTokens?: number } | null | undefined,
	config: CompactionPolicyConfig = {},
	mode: CompactionPolicyMode = "idle",
): ResolvedCompactionPolicy | null {
	const contextWindow = positiveNumber(model?.contextWindow);
	if (!contextWindow) return null;
	if (contextWindow <= 8_192) return null;

	// 至少为窗口的 20% 时才使用完整 16k 安全余量；更小窗口按比例降低。
	const safety = Math.min(COMPACTION_SAFETY_TOKENS, Math.max(2_048, Math.floor(contextWindow * 0.2)));
	const maxOutputRaw = positiveNumber(model?.maxTokens) ?? 0;
	// 输出上限不能把保留区挤到不可用；极端的 maxTokens 配置只按窗口留出 4k 余量。
	const maxOutput = Math.min(maxOutputRaw, Math.max(0, contextWindow - 4_096 - Math.min(safety, 4_096)));
	const activeReserve = Math.max(4_096, Math.min(contextWindow - 4_096, maxOutput + safety));
	const hardThresholdTokens = Math.max(4_096, contextWindow - activeReserve);
	const configuredRatio = positiveNumber(config.triggerRatio) ?? DEFAULT_COMPACTION_TRIGGER_RATIO;
	const triggerRatio = clamp(configuredRatio, MIN_COMPACTION_TRIGGER_RATIO, MAX_COMPACTION_TRIGGER_RATIO);
	const thresholdTokens = mode === "active"
		? hardThresholdTokens
		: Math.max(4_096, Math.min(contextWindow - 4_096, Math.floor(hardThresholdTokens * triggerRatio)));
	const reserveTokens = Math.max(4_096, contextWindow - thresholdTokens);
	const keepUpper = Math.min(30_000, Math.max(4_000, Math.floor(hardThresholdTokens * 0.25)));
	const keepDefault = Math.floor(contextWindow * 0.03);
	const keepRecentTokens = clamp(
		config.keepRecentTokens !== undefined && Number.isFinite(config.keepRecentTokens)
			? Math.floor(config.keepRecentTokens)
			: keepDefault,
		4_000,
		keepUpper,
	);
	return {
		enabled: config.enabled !== false,
		triggerRatio,
		reserveTokens,
		keepRecentTokens,
		thresholdTokens,
		hardThresholdTokens,
	};
}
