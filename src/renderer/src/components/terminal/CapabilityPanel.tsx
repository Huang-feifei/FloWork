import { useEffect, useMemo, useRef, useState } from "react";
import type { SlashCommand } from "@shared/protocol";
import { DESIGN_SKILL_COMMAND } from "@shared/design";
import { useBrowserOcclusion } from "../../lib/browser";
import { Icon, type IconName } from "../Icon";
import { useSlashCommands } from "./SlashMenu";
import "./capability-panel.css";

const FAVORITES_KEY = "flowork.capabilityFavorites";
const RECENT_KEY = "flowork.capabilityRecent";
type Tab = "all" | "skill" | "prompt" | "extension" | "favorite";
const TABS: Array<{ id: Tab; label: string }> = [
	{ id: "all", label: "全部" },
	{ id: "skill", label: "技能" },
	{ id: "prompt", label: "模板" },
	{ id: "extension", label: "扩展" },
	{ id: "favorite", label: "收藏" },
];
const SOURCE_LABEL: Record<SlashCommand["source"], string> = { skill: "技能", prompt: "模板", extension: "扩展" };
const SOURCE_ICON: Record<SlashCommand["source"], IconName> = { skill: "sparkles", prompt: "file-code", extension: "list-checks" };

function readList(key: string): string[] {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
		return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
	} catch { return []; }
}

function writeList(key: string, values: string[]): void {
	try { localStorage.setItem(key, JSON.stringify(values)); } catch { /* 存储不可用时仅本次会话有效 */ }
}

/** 输入框能力面板：搜索技能、提示模板、扩展，并从最近 / 收藏中快速引用。 */
export function CapabilityPanel({ onPick, onClose }: { onPick: (command: SlashCommand) => void; onClose: () => void }) {
	const commands = useSlashCommands();
	const [query, setQuery] = useState("");
	const [tab, setTab] = useState<Tab>("all");
	const [favorites, setFavorites] = useState<string[]>(() => readList(FAVORITES_KEY));
	const [recent] = useState<string[]>(() => readList(RECENT_KEY));
	const inputRef = useRef<HTMLInputElement>(null);
	const rootRef = useRef<HTMLDivElement>(null);
	useBrowserOcclusion();

	useEffect(() => {
		inputRef.current?.focus();
		const onDown = (event: MouseEvent) => {
			if (rootRef.current && !rootRef.current.contains(event.target as Node) && !(event.target as Element).closest(".fw-capability-trigger")) onClose();
		};
		window.addEventListener("mousedown", onDown, true);
		return () => window.removeEventListener("mousedown", onDown, true);
	}, [onClose]);

	const keyOf = (command: SlashCommand) => `${command.source}:${command.name}`;
	const filtered = useMemo(() => {
		const term = query.trim().toLowerCase();
		return commands.filter((command) => {
			if (tab === "skill" && command.source !== "skill") return false;
			if (tab === "prompt" && command.source !== "prompt") return false;
			if (tab === "extension" && command.source !== "extension") return false;
			if (tab === "favorite" && !favorites.includes(keyOf(command))) return false;
			if (!term) return true;
			return `${command.name} ${command.description ?? ""}`.toLowerCase().includes(term);
		}).sort((a, b) => {
			if (term) return Number(!a.name.toLowerCase().startsWith(term)) - Number(!b.name.toLowerCase().startsWith(term));
			if (tab !== "all") return 0;
			return Number(a.name !== "skill:browser-use") - Number(b.name !== "skill:browser-use") || Number(`/${b.name}` === DESIGN_SKILL_COMMAND) - Number(`/${a.name}` === DESIGN_SKILL_COMMAND);
		});
	}, [commands, favorites, query, tab]);

	const recentCommands = useMemo(() => query.trim() || tab !== "all" ? [] : recent.map((key) => commands.find((command) => keyOf(command) === key)).filter((command): command is SlashCommand => !!command).slice(0, 4), [commands, query, recent, tab]);

	const pick = (command: SlashCommand) => {
		writeList(RECENT_KEY, [keyOf(command), ...recent.filter((key) => key !== keyOf(command))].slice(0, 12));
		onPick(command);
	};

	const toggleFavorite = (command: SlashCommand, event: React.MouseEvent) => {
		event.stopPropagation();
		const key = keyOf(command);
		const next = favorites.includes(key) ? favorites.filter((item) => item !== key) : [...favorites, key];
		setFavorites(next);
		writeList(FAVORITES_KEY, next);
	};

	const renderCard = (command: SlashCommand) => {
		const key = keyOf(command);
		const favorite = favorites.includes(key);
		return (
			<div key={key} className="fw-capability-card">
				<button type="button" className="fw-capability-card-main" onClick={() => pick(command)} title={command.description || command.name}>
					<span className="fw-capability-icon"><Icon name={SOURCE_ICON[command.source]} className="size-4" /></span>
					<span className="min-w-0 flex-1"><strong>{command.name.includes(":") ? command.name.slice(command.name.indexOf(":") + 1) : command.name}</strong><small>{command.description || SOURCE_LABEL[command.source]}</small></span>
					<span className="fw-capability-source">{SOURCE_LABEL[command.source]}</span>
				</button>
				<button type="button" className="fw-capability-star" aria-label={favorite ? `取消收藏 ${command.name}` : `收藏 ${command.name}`} aria-pressed={favorite} title={favorite ? "取消收藏" : "收藏"} onClick={(event) => toggleFavorite(command, event)}>
					<Icon name="star" className="size-3.5" />
				</button>
			</div>
		);
	};

	return (
		<div ref={rootRef} className="fw-float fw-capability-panel" role="dialog" aria-label="输入框能力面板" onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
			<div className="fw-capability-head">
				<div className="fw-capability-search"><Icon name="search" className="size-4 shrink-0 text-faint" /><input ref={inputRef} value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && filtered[0]) { event.preventDefault(); pick(filtered[0]); } }} placeholder="搜索技能、模板、扩展…" spellCheck={false} aria-label="搜索输入框能力" /></div>
				<div className="fw-capability-tabs" role="tablist" aria-label="能力分类">
					{TABS.map((item) => <button key={item.id} type="button" role="tab" aria-selected={tab === item.id} className={tab === item.id ? "is-active" : ""} onClick={() => setTab(item.id)}>{item.label}</button>)}
				</div>
			</div>
			<div className="fw-capability-scroll">
				{recentCommands.length > 0 && <>
					<h3>最近使用</h3>
					<div className="fw-capability-grid">{recentCommands.map(renderCard)}</div>
				</>}
				{query.trim() && <h3>搜索结果 · {filtered.length}</h3>}
				{!query.trim() && tab === "all" && recentCommands.length > 0 && <h3>全部能力 · {filtered.length}</h3>}
				<div className="fw-capability-grid">{filtered.map(renderCard)}</div>
				{filtered.length === 0 && <p className="fw-capability-empty">{commands.length === 0 ? "当前会话还没有可用技能，请检查技能与扩展设置。" : tab === "favorite" && favorites.length === 0 ? "还没有收藏的能力，点击卡片右侧的星标即可收藏。" : "没有匹配的能力，试试其他关键词。"}</p>}
			</div>
			<div className="fw-capability-foot"><span>点击引用到输入框</span><span><kbd>Enter</kbd> 选择 · <kbd>Esc</kbd> 关闭</span></div>
		</div>
	);
}

export interface PromptOptimizeState {
	open: boolean;
	loading: boolean;
	original: string;
	result: string;
	error: string;
}

/** 提示词优化结果面板：只替换输入框草稿，不发送消息。 */
export function PromptOptimizePanel({ state, onResult, onAdopt, onClose }: { state: PromptOptimizeState; onResult: (value: string) => void; onAdopt: () => void; onClose: () => void }) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); onClose(); } };
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);
	return (
		<div ref={ref} className="fw-float fw-optimize-panel" role="dialog" aria-label="提示词优化">
			<header><div><h2>优化提示词</h2><p>使用当前模型改写草稿，不发送任务，也不会修改项目文件。</p></div><button type="button" onClick={onClose} aria-label="关闭提示词优化" title="关闭"><Icon name="x" className="size-4" /></button></header>
			{state.loading ? <div className="fw-optimize-loading" role="status"><span className="fw-session-running-mark"><Icon name="sparkles" className="size-4" /></span>正在优化，请稍候…</div>
				: state.error ? <div className="fw-optimize-error" role="alert">{state.error}</div>
					: <div className="fw-optimize-columns">
						<label><span>原文</span><textarea value={state.original} readOnly rows={7} /></label>
						<label><span>优化后</span><textarea value={state.result} onChange={(event) => onResult(event.target.value)} rows={7} /></label>
					</div>}
			<footer><span>采用后仍需你点击发送。</span><div><button type="button" className="fw-workbench-button" onClick={onClose}>取消</button><button type="button" className="fw-workbench-button fw-workbench-primary" disabled={state.loading || !!state.error || !state.result.trim()} onClick={onAdopt}><Icon name="check" className="size-3.5" />采用优化结果</button></div></footer>
		</div>
	);
}
