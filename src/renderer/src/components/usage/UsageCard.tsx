import { useId, useState } from "react";
import type { CompactionPolicyInfo } from "@shared/protocol";
import type { SessionUsageView } from "../../lib/usage";
import { Icon } from "../Icon";
import "./usage-card.css";

type Part = SessionUsageView["parts"][number];
type Rect = { x: number; y: number; width: number; height: number };
type Tile = Rect & { part: Part };

const number = new Intl.NumberFormat();
const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const dollars = new Intl.NumberFormat(undefined, {
	style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", minimumFractionDigits: 3, maximumFractionDigits: 4,
});

function compactTokens(value: number): string {
	if (value >= 1_000_000) return `${decimal.format(value / 1_000_000)}M`;
	if (value >= 1_000) return `${decimal.format(value / 1_000)}k`;
	return number.format(value);
}

function percentLabel(value: number): string {
	if (value > 0 && value < 0.1) return "<0.1%";
	if (value < 100 && value > 99.9) return ">99.9%";
	return `${decimal.format(value)}%`;
}

function partLabel(part: Part): string {
	return `${part.label}：${number.format(part.value)} token`;
}

// 沿长边按权重二分；不设最小块尺寸，否则极小的用量会被画大。
function bisect(parts: readonly Part[], total: number, rect: Rect): Tile[] {
	const [first, ...rest] = parts;
	if (!first) return [];
	if (!rest.length) return [{ ...rect, part: first }];

	let firstWeight = first.value;
	let split = 1;
	for (const next of rest.slice(0, -1)) {
		const nextWeight = firstWeight + next.value;
		if (Math.abs(total / 2 - nextWeight) >= Math.abs(total / 2 - firstWeight)) break;
		firstWeight = nextWeight;
		split++;
	}

	const ratio = firstWeight / total;
	const { x, y, width, height } = rect;
	const cut = width >= height ? width * ratio : height * ratio;
	const left = width >= height ? { ...rect, width: cut } : { ...rect, height: cut };
	const right = width >= height
		? { ...rect, x: x + cut, width: width - cut }
		: { ...rect, y: y + cut, height: height - cut };
	return [...bisect(parts.slice(0, split), firstWeight, left), ...bisect(parts.slice(split), total - firstWeight, right)];
}

const MAP_WIDTH = 3;

function UsageTreemap({ parts, total, caption }: { parts: readonly Part[]; total: number; caption: string }) {
	const [hovered, setHovered] = useState<Part["key"] | null>(null);
	const [focused, setFocused] = useState<Part["key"] | null>(null);
	// 保持语义顺序：已计量分类在左，剩余容量作为最后一区放在右侧，避免大块斜纹挤走明细。
	const tiles = bisect(parts, total, { x: 0, y: 0, width: MAP_WIDTH, height: 1 });
	const active = parts.find((part) => part.key === (hovered ?? focused));

	return (
		<figure className="fw-usage-map">
			<ul className="fw-usage-tiles" aria-label="上下文面积图">
				{tiles.map(({ part, x, y, width, height }) => (
					<li
						key={part.key}
						className="fw-usage-tile"
						data-part={part.key}
						tabIndex={0}
						onPointerEnter={() => setHovered(part.key)}
						onPointerLeave={() => setHovered(null)}
						onFocus={() => {
							setHovered(null);
							setFocused(part.key);
						}}
						onBlur={() => setFocused(null)}
						style={{ left: `${100 * x / MAP_WIDTH}%`, top: `${100 * y}%`, width: `${100 * width / MAP_WIDTH}%`, height: `${100 * height}%` }}
					>
						<span className="sr-only">{partLabel(part)}</span>
						{width / MAP_WIDTH >= 0.24 && height >= 0.32 && (
							<span className="fw-usage-tile-label" aria-hidden="true">
								<span>{part.label}</span><strong>{compactTokens(part.value)}</strong>
							</span>
						)}
					</li>
				))}
			</ul>
			<figcaption className="fw-usage-map-caption">
				<span className={active ? "sr-only" : undefined}>{caption}</span>
				{active && <span aria-hidden="true"><strong>{partLabel(active)}</strong> · {percentLabel(100 * active.value / total)}</span>}
			</figcaption>
		</figure>
	);
}

function UsageParts({ parts, chart, total }: { parts: readonly Part[]; chart: boolean; total: number | null }) {
	return (
		<ul className={chart ? "fw-usage-legend" : "fw-usage-breakdown"} aria-label={chart ? "图例（token）" : "上下文用量明细（token）"}>
			{parts.map((part) => (
				<li key={part.key}>
					<span className="fw-usage-swatch" data-part={part.key} aria-hidden="true" />
					<span className="fw-usage-part-name">{part.label}</span>
					<span className="fw-usage-part-value">{number.format(part.value)}</span>
					{!chart && total !== null && <span className="fw-usage-part-share">{percentLabel(100 * part.value / total)}</span>}
				</li>
			))}
		</ul>
	);
}

export function UsageCard({ usage, project, session, compactionPolicy, onCompact, compacting = false, onClose }: {
	usage: SessionUsageView;
	project: string;
	session: string;
	compactionPolicy?: CompactionPolicyInfo;
	onCompact?: () => void;
	compacting?: boolean;
	onClose: () => void;
}) {
	const id = useId();
	const [view, setView] = useState<"map" | "list">("map");
	const { latest, modelLabel, context, totals } = usage;
	const percent = context.percent;
	const remaining = context.remaining;
	const capacity = context.capacity !== null && context.capacity > 0 ? context.capacity : null;
	const hitRate = latest?.hitRate ?? null;
	const used = context.used;
	const estimated = context.estimated;
	const overCapacity = used !== null && capacity !== null && used > capacity;
	const scope = [project, session].filter(Boolean).join(" / ");
	const parts = latest ? usage.parts : [];
	const positiveParts = parts.filter((part) => part.value > 0);
	const partsTotal = positiveParts.reduce((sum, part) => sum + part.value, 0);
	const scale = capacity !== null && used !== null ? Math.max(capacity, used) : null;
	// 明细不完整或容量未知时，不把已知分类强行放大到整个窗口。
	const mapTotal = partsTotal > 0 && partsTotal === scale ? partsTotal : null;
	const chart = view === "map" && mapTotal !== null;
	const mapCaption = overCapacity ? "已超出容量；面积按本次已用上下文分配。" : "图块面积按模型容量分配。";
	const listCaption = capacity === null ? "模型容量未知，仅显示已计量明细。"
		: mapTotal === null ? "暂无可按容量绘制的明细。"
			: overCapacity ? "已超出容量；占比按本次已用上下文计算。" : "占比按模型容量计算。";
	const sizeDetails = `已用：${used === null ? "暂无数据" : `${estimated ? "约 " : ""}${number.format(used)} token`}；容量：${capacity === null ? "未知" : `${number.format(capacity)} token`}`;
	const contextHints = [percent === null ? null : `占用 ${percentLabel(percent)}`, remaining === null ? null : `剩余 ${compactTokens(remaining)}`];
	let contextNote = contextHints.filter(Boolean).join(" · ") || "暂无占比";
	if (overCapacity) contextNote = `超出容量 ${number.format(used - capacity)} token`;
	else if (used === null) contextNote = capacity === null ? "暂无用量，容量未知" : "暂无请求用量";
	else if (capacity === null) contextNote = "模型容量未知";
	else if (estimated) contextNote = `估算 · ${contextNote}`;
	const reachedTrigger = compactionPolicy?.enabled && compactionPolicy.triggerTokens > 0 && (used ?? 0) >= compactionPolicy.triggerTokens;
	const cost = totals.cost <= 0 ? "—" : totals.cost < 0.0001 ? `<${dollars.format(0.0001)}` : dollars.format(totals.cost);

	return (
		<section className="fw-usage-card" aria-labelledby={`${id}-title`}>
			<header className="fw-usage-header">
				<div className="fw-usage-heading">
					<h2 id={`${id}-title`}>会话用量</h2>
					{scope && <p className="fw-usage-scope" title={scope}>{scope}</p>}
				</div>
				<div className="fw-usage-actions">
					{onCompact && (
						<button
							type="button"
							className="fw-usage-compact"
							data-suggested={reachedTrigger || undefined}
							disabled={compacting}
							title="立即生成摘要并释放上下文；原始记录保留在会话文件中"
							onClick={onCompact}
						>
							{compacting ? "压缩中…" : "压缩上下文"}
						</button>
					)}
					<button type="button" className="fw-usage-close" onClick={onClose} aria-label="关闭会话用量" title="关闭">
						<Icon name="x" />
					</button>
				</div>
			</header>

			<div className="fw-usage-current">
				<p className="fw-usage-model"><strong>{modelLabel || "模型未识别"}</strong><span>{latest ? "最近有用量数据的请求" : "当前会话模型"}</span></p>
				<dl className="fw-usage-metrics">
					<div className="fw-usage-metric">
						<dt>已用上下文</dt>
						<dd className="fw-usage-metric-value" title={sizeDetails}>
							<span className="sr-only">{sizeDetails}</span>
							<strong aria-hidden="true">{used === null ? "—" : compactTokens(used)}</strong>
							<span className="fw-usage-capacity" aria-hidden="true">/ {capacity === null ? "—" : compactTokens(capacity)}</span>
						</dd>
						<dd className="fw-usage-metric-note" data-over={overCapacity || undefined}>{contextNote}</dd>
					</div>
					<div className="fw-usage-metric">
						<dt title="最近一次有用量数据的请求；下方另列本分支累计">最近请求缓存命中率</dt>
						<dd className="fw-usage-metric-value"><strong>{hitRate === null ? <><span className="sr-only">暂无数据</span><span aria-hidden="true">—</span></> : percentLabel(hitRate)}</strong></dd>
						<dd className="fw-usage-hit-bar" data-unknown={hitRate === null || undefined} aria-hidden="true">
							{hitRate !== null && <span style={{ width: `${hitRate}%` }} />}
						</dd>
						<dd className="fw-usage-metric-note">{hitRate === null ? "最近请求暂无可计算的输入数据" : "缓存读取 / 全部输入"}</dd>
					</div>
				</dl>
				{compactionPolicy && (
					<p className="fw-usage-compaction-policy">
						{compactionPolicy.enabled
							? `自动压缩：空闲约 ${compactTokens(compactionPolicy.triggerTokens)} · 运行中硬上限 ${compactTokens(compactionPolicy.hardTokens)}${reachedTrigger ? " · 已达空闲阈值" : ""}`
							: "自动压缩已关闭；可手动压缩或输入 /compact"}
					</p>
				)}
			</div>

			<section className="fw-usage-composition" aria-labelledby={`${id}-composition`}>
				<div className="fw-usage-section-heading">
					<h3 id={`${id}-composition`}>上下文构成</h3>
					{mapTotal !== null && (
						<div className="fw-seg fw-usage-switch" role="group" aria-label="上下文构成显示方式">
							<button type="button" className={`fw-seg-item${chart ? " fw-seg-item-active" : ""}`} aria-pressed={chart} aria-controls={`${id}-parts`} onClick={() => setView("map")}>面积图</button>
							<button type="button" className={`fw-seg-item${chart ? "" : " fw-seg-item-active"}`} aria-pressed={!chart} aria-controls={`${id}-parts`} onClick={() => setView("list")}>明细</button>
						</div>
					)}
				</div>
				<div id={`${id}-parts`}>
					{parts.length === 0 ? (
						<p className="fw-usage-empty">{latest ? "暂无可用的构成明细。" : "会话尚无可用的请求用量。"}</p>
					) : (
						<>
							{chart && <UsageTreemap parts={positiveParts} total={mapTotal} caption={mapCaption} />}
							{!chart && <p className="fw-usage-list-note">{listCaption}</p>}
							<UsageParts parts={parts} chart={chart} total={mapTotal} />
						</>
					)}
				</div>
			</section>

			<section className="fw-usage-totals" aria-labelledby={`${id}-totals`}>
				<div className="fw-usage-section-heading">
					<h3 id={`${id}-totals`}>当前分支累计</h3>
					<span className="fw-usage-request-count">{totals.requests > 0 ? `${number.format(totals.requests)} 次已计量请求` : "暂无计量请求"}</span>
				</div>
				<dl className="fw-usage-total-grid">
					<div><dt>输入 · token</dt><dd>{totals.requests > 0 ? number.format(totals.input) : "—"}</dd></div>
					<div><dt>输出 · token</dt><dd>{totals.requests > 0 ? number.format(totals.output) : "—"}</dd></div>
					<div><dt>参考费用</dt><dd>{cost}</dd></div>
				</dl>
				<p className="fw-usage-footer-note">
					{totals.cacheHitRate !== null && <>本分支累计缓存命中 {percentLabel(totals.cacheHitRate)} · </>}
					仅统计已载入的请求，输入含缓存读写。费用为供应商参考值{totals.cost > 0 ? "。" : "，暂无可用费用。"}
				</p>
			</section>
		</section>
	);
}
