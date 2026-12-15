import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { DesignTemplateSummary } from "@shared/design";
import { api, errorText } from "../../api/client";
import { Icon } from "../Icon";
import { Badge, Button, Field, Input, Modal, Select } from "../ui";

type TemplateLoad = { status: "loading" } | { status: "ready"; templates: DesignTemplateSummary[] } | { status: "error"; detail: string };
const vibeLabel = { light: "浅色", dark: "深色" };
const hexColor = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

function PalettePreview({ template }: { template: DesignTemplateSummary }) {
	const [background, foreground, accent, ...other] = template.palette.map(color => hexColor.test(color) ? color : undefined);
	return <span className="fw-design-template-preview" aria-hidden="true" style={{ backgroundColor: background, color: foreground }}>
		<span className="fw-design-template-sample">
			<strong>Aa</strong>
			<span className="fw-design-template-line" />
			<span className="fw-design-template-accent" style={{ backgroundColor: accent }} />
		</span>
		<span className="fw-design-template-swatches">
			{other.map((color, index) => color && <span key={index} style={{ backgroundColor: color }} />)}
		</span>
	</span>;
}

function TemplateCard({ template, selected, disabled, onSelect }: {
	template: DesignTemplateSummary; selected: boolean; disabled: boolean; onSelect: () => void;
}) {
	const title = useId();
	const detail = useId();
	// Keep the full provenance available without turning upstream URLs into active links.
	const source = template.source.replace(/^(https?:\/\/github\.com\/[^/]+\/[^/]+)\/.*$/i, "$1").replace(/^https?:\/\//i, "");
	return <button type="button" className="fw-design-template-card" aria-labelledby={title} aria-describedby={detail}
		aria-pressed={selected} disabled={disabled} onClick={onSelect}>
		<PalettePreview template={template} />
		<span className="fw-design-template-content">
			<span className="fw-design-template-heading">
				<strong id={title}>{template.name}</strong>
				{selected && <Icon name="check" className="size-4 shrink-0 text-primary" />}
			</span>
			<span className="fw-design-template-tags"><Badge>{vibeLabel[template.vibe]}</Badge><Badge>{template.category}</Badge></span>
			<span id={detail}>{template.description}</span>
			<span className="fw-design-template-credit">
				<span>许可：{template.license} · 作者：{template.author}</span>
				<span title={template.source}>来源：{source}</span>
			</span>
		</span>
	</button>;
}

export function DesignTemplateGallery({ projectLabel, trigger, onClose, onCreate }: {
	projectLabel: string;
	trigger: HTMLButtonElement;
	onClose: () => void;
	onCreate: (name: string, templateId: string) => Promise<void>;
}) {
	const [load, setLoad] = useState<TemplateLoad>({ status: "loading" });
	const [retry, setRetry] = useState(0);
	const [query, setQuery] = useState("");
	const [vibe, setVibe] = useState<"all" | DesignTemplateSummary["vibe"]>("all");
	const [selected, setSelected] = useState<DesignTemplateSummary | null>(null);
	const [name, setName] = useState("");
	const [creating, setCreating] = useState(false);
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
		if (selected) nameInput.current?.focus({ preventScroll: true });
	}, [selected]);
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
	const templates = load.status === "ready" ? load.templates.filter(template => {
		if (vibe !== "all" && vibe !== template.vibe) return false;
		const text = [template.name, template.description, template.category, template.author, template.license, template.source].join(" ").toLowerCase();
		return keywords.every(keyword => text.includes(keyword));
	}) : [];

	const dismiss = () => { if (!pending.current) onClose(); };
	const submit = async () => {
		if (pending.current || !selected || !name.trim()) return;
		pending.current = true;
		setCreating(true);
		setError(null);
		try {
			await onCreate(name.trim(), selected.id);
		} catch (error) {
			setError(errorText(error));
		} finally {
			pending.current = false;
			setCreating(false);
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
		<Modal title="从模板新建" width="w-[880px]" onClose={dismiss} footer={
			<div className="fw-design-template-footer">
				<div className="fw-design-template-draft">
					{selected ? <Field label={`新设计名称 · ${selected.name}`}>
						<Input ref={nameInput} value={name} readOnly={creating} onChange={event => { setName(event.target.value); setError(null); }}
							placeholder="例如：产品控制台（自动添加 .vetd）" />
					</Field> : <p className="text-muted">选择模板后，输入名称并确认创建。</p>}
				</div>
				<div className="fw-design-template-actions">
					<Button disabled={creating} onClick={dismiss}>取消</Button>
					<Button variant="primary" disabled={!selected || !name.trim()} aria-disabled={creating} onClick={() => void submit()}
						className="aria-disabled:cursor-wait aria-disabled:opacity-60">{creating ? "正在创建…" : "确认创建"}</Button>
				</div>
				{error && <p className="fw-design-template-error" role="alert">无法创建设计：{error}</p>}
			</div>
		}>
			<p className="fw-design-template-intro">在「{projectLabel}」创建新的设计。下方配色预览不加载远端内容。</p>
			<div className="fw-design-template-filters">
				<Input ref={search} type="search" aria-label="搜索模板" placeholder="搜索模板名称、描述或分类…" value={query}
					onChange={event => setQuery(event.target.value)} />
				<Select aria-label="按浅色或深色筛选" value={vibe} onChange={event => setVibe(event.target.value as typeof vibe)}>
					<option value="all">全部色调</option><option value="light">浅色</option><option value="dark">深色</option>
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
					{load.templates.length === 0 ? "没有可用的离线模板。" : "没有符合条件的模板，请调整搜索词或色调筛选。"}
				</p> : <>
					<p className="fw-design-template-count" role="status">{templates.length} 个模板</p>
					<ul className="fw-design-template-grid" aria-label="模板列表">
						{templates.map(template => <li key={template.id}>
							<TemplateCard template={template} selected={selected?.id === template.id} disabled={creating}
								onSelect={() => { setSelected(template); setError(null); }} />
						</li>)}
					</ul>
				</>}
		</Modal>
	</div>, trigger.closest(".fw-workbench") ?? document.body);
}
