import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { DesignTemplateSummary } from "@shared/design";
import { api, errorText } from "../../api/client";
import { Icon } from "../Icon";
import { Badge, Button, Field, Input, Modal, Select } from "../ui";
import { DesignTemplatePreview } from "./DesignTemplatePreview";

type TemplateLoad = { status: "loading" } | { status: "ready"; templates: DesignTemplateSummary[] } | { status: "error"; detail: string };
const vibeLabel = { light: "浅色", dark: "深色" };

function TemplateCard({ template, selected, current, disabled, active, onSelect, onHover }: {
	template: DesignTemplateSummary;
	selected: boolean;
	current: boolean;
	disabled: boolean;
	active: boolean;
	onSelect: () => void;
	onHover: (id: string | null) => void;
}) {
	const title = useId();
	const detail = useId();
	// Keep the full provenance available without turning upstream URLs into active links.
	const source = template.source.replace(/^(https?:\/\/github\.com\/[^/]+\/[^/]+)\/.*$/i, "$1").replace(/^https?:\/\//i, "");
	return (
		<button
			type="button"
			className="fw-design-template-card"
			aria-labelledby={title}
			aria-describedby={detail}
			aria-pressed={selected}
			disabled={disabled}
			onClick={onSelect}
			onMouseEnter={() => onHover(template.id)}
			onMouseLeave={() => onHover(null)}
			onFocus={() => onHover(template.id)}
			onBlur={() => onHover(null)}
		>
			<DesignTemplatePreview template={template} active={active} />
			<span className="fw-design-template-content">
				<span className="fw-design-template-heading">
					<strong id={title}>{template.name}</strong>
					{current && <Badge tone="accent">当前</Badge>}
					{selected && <Icon name="check" className="size-4 shrink-0 text-primary" />}
				</span>
				<span className="fw-design-template-tags"><Badge>{vibeLabel[template.vibe]}</Badge><Badge>{template.category}</Badge></span>
				<span id={detail} className="fw-design-template-description">{template.description}</span>
				<span className="fw-design-template-credit">
					<span>许可：{template.license} · 作者：{template.author}</span>
					<span title={template.source}>来源：{source}</span>
				</span>
			</span>
		</button>
	);
}

export function DesignTemplateGallery({
	projectLabel,
	trigger,
	onClose,
	onCreate,
	onApply,
	onRestore,
	mode = "create",
	currentTemplateId = null,
	backupAvailable = false,
}: {
	projectLabel: string;
	trigger: HTMLButtonElement;
	onClose: () => void;
	onCreate?: (name: string, templateId: string) => Promise<void>;
	onApply?: (templateId: string) => Promise<void>;
	onRestore?: () => Promise<void>;
	mode?: "create" | "apply";
	currentTemplateId?: string | null;
	backupAvailable?: boolean;
}) {
	const [load, setLoad] = useState<TemplateLoad>({ status: "loading" });
	const [retry, setRetry] = useState(0);
	const [query, setQuery] = useState("");
	const [vibe, setVibe] = useState<"all" | DesignTemplateSummary["vibe"]>("all");
	const [category, setCategory] = useState("all");
	const [hoveredId, setHoveredId] = useState<string | null>(null);
	const [selected, setSelected] = useState<DesignTemplateSummary | null>(null);
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [restoring, setRestoring] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const pending = useRef(false);
	const scope = useRef<HTMLDivElement>(null);
	const search = useRef<HTMLInputElement>(null);
	const nameInput = useRef<HTMLInputElement>(null);

	useLayoutEffect(() => {
		scope.current?.querySelector('[role="dialog"]')?.setAttribute("aria-modal", "true");
		search.current?.focus();
	}, []);
	useLayoutEffect(() => {
		if (selected && mode === "create") nameInput.current?.focus({ preventScroll: true });
	}, [selected, mode]);
	useEffect(() => () => { if (trigger.isConnected) trigger.focus({ preventScroll: true }); }, [trigger]);

	useEffect(() => {
		let active = true;
		void api.design.templates().then(
			(templates) => { if (active) setLoad({ status: "ready", templates }); },
			(error) => { if (active) setLoad({ status: "error", detail: errorText(error) }); },
		);
		return () => { active = false; };
	}, [retry]);

	const keywords = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
	const categories = load.status === "ready" ? [...new Set(load.templates.map(template => template.category))].sort() : [];
	const templates = load.status === "ready" ? load.templates.filter(template => {
		if (vibe !== "all" && vibe !== template.vibe) return false;
		if (category !== "all" && category !== template.category) return false;
		const text = [template.name, template.description, template.category, template.author, template.license, template.source].join(" ").toLowerCase();
		return keywords.every(keyword => text.includes(keyword));
	}) : [];

	const dismiss = () => { if (!pending.current && !restoring) onClose(); };
	const submit = async () => {
		if (pending.current || !selected || busy) return;
		if (mode === "create" && !name.trim()) return;
		pending.current = true;
		setBusy(true);
		setError(null);
		try {
			if (mode === "apply") await onApply?.(selected.id);
			else await onCreate?.(name.trim(), selected.id);
		} catch (error) {
			setError(errorText(error));
		} finally {
			pending.current = false;
			setBusy(false);
		}
	};
	const restore = async () => {
		if (pending.current || restoring || !onRestore) return;
		pending.current = true;
		setRestoring(true);
		setError(null);
		try { await onRestore(); }
		catch (error) { setError(errorText(error)); }
		finally {
			pending.current = false;
			setRestoring(false);
		}
	};
	const handleKeys = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.nativeEvent.isComposing) return;
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			dismiss();
		} else if (event.key === "Tab") {
			const fields = scope.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled)");
			const first = fields?.[0];
			const last = fields?.[fields.length - 1];
			if (event.shiftKey ? event.target === first : event.target === last) {
				event.preventDefault();
				(event.shiftKey ? last : first)?.focus();
			}
		}
	};

	return createPortal(<div ref={scope} onKeyDown={handleKeys}>
		<Modal title={mode === "apply" ? "设计体系" : "从模板新建"} width={mode === "apply" ? "w-[940px]" : "w-[920px]"} onClose={dismiss} footer={
			<div className="fw-design-template-footer">
				<div className="fw-design-template-draft">
					{mode === "apply" ? <p className="text-muted">{selected ? `将「${selected.name}」应用到当前设计，应用前会自动备份现有源码。` : "选择一套设计体系应用到当前设计。"}</p>
						: selected ? <Field label={`新设计名称 · ${selected.name}`}>
							<Input ref={nameInput} value={name} readOnly={busy} onChange={event => { setName(event.target.value); setError(null); }}
								placeholder="例如：产品控制台（自动添加 .vetd）" />
						</Field> : <p className="text-muted">选择模板后，输入名称并确认创建。</p>}
				</div>
				<div className="fw-design-template-actions">
					<Button disabled={busy || restoring} onClick={dismiss}>取消</Button>
					<Button variant="primary" disabled={!selected || (mode === "create" && !name.trim())} aria-disabled={busy}
						onClick={() => void submit()} className="aria-disabled:cursor-wait aria-disabled:opacity-60">
						{busy ? (mode === "apply" ? "正在应用…" : "正在创建…") : (mode === "apply" ? "应用设计体系" : "确认创建")}
					</Button>
				</div>
				{error && <p className="fw-design-template-error" role="alert">{mode === "apply" ? "应用失败：" : "无法创建设计："}{error}</p>}
			</div>
		}>
			<div className="fw-design-template-topbox">
				<p className="fw-design-template-intro">{mode === "apply"
					? `为「${projectLabel}」的当前设计选择风格；已有画框会先备份规范，再把重设提示加入会话输入框，不会自动发送。`
					: `在「${projectLabel}」创建新的设计。模板预览完全离线，不加载远端内容。`}</p>
				{mode === "apply" && backupAvailable && onRestore && (
					<Button size="sm" variant="ghost" disabled={busy || restoring} onClick={() => void restore()}>
						<Icon name="refresh" className="size-3.5" />{restoring ? "正在还原…" : "还原应用前备份"}
					</Button>
				)}
			</div>
			<div className="fw-design-template-filters">
				<Input ref={search} type="search" aria-label="搜索模板" placeholder="搜索模板名称、描述或分类…" value={query}
					onChange={event => setQuery(event.target.value)} />
				<Select aria-label="按浅色或深色筛选" value={vibe} onChange={event => setVibe(event.target.value as typeof vibe)}>
					<option value="all">全部色调</option><option value="light">浅色</option><option value="dark">深色</option>
				</Select>
				<Select aria-label="按分类筛选" value={category} onChange={event => setCategory(event.target.value)}>
					<option value="all">全部分类</option>
					{categories.map(item => <option key={item} value={item}>{item}</option>)}
				</Select>
			</div>
			{load.status === "loading" ? <p className="fw-design-template-status" role="status">正在读取离线模板…</p>
				: load.status === "error" ? <div className="fw-design-template-status">
					<p className="fw-design-template-error" role="alert">无法读取模板：{load.detail}</p>
					<Button size="sm" onClick={() => {
						search.current?.focus();
						setLoad({ status: "loading" });
						setRetry(value => value + 1);
					}}>重试</Button>
				</div> : templates.length === 0 ? <p className="fw-design-template-status" role="status">
					{load.templates.length === 0 ? "没有可用的离线模板。" : "没有符合条件的模板，请调整搜索词、色调或分类筛选。"}
				</p> : <>
					<p className="fw-design-template-count" role="status">{templates.length} 个模板 · 悬停或选中可查看真实风格预览</p>
					<ul className="fw-design-template-grid" aria-label="模板列表">
						{templates.map(template => <li key={template.id}>
							<TemplateCard template={template} selected={selected?.id === template.id}
								current={mode === "apply" && currentTemplateId === template.id} disabled={busy || restoring}
								active={hoveredId === template.id || selected?.id === template.id}
								onHover={setHoveredId}
								onSelect={() => { setSelected(template); setError(null); }} />
						</li>)}
					</ul>
				</>}
		</Modal>
	</div>, trigger.closest(".fw-workbench") ?? document.body);
}
