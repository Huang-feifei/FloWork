import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import type { GeneratedImage, ImageAttachment } from "@shared/protocol";
import { COMMON_IMAGE_SIZES, normalizeImageSize } from "@shared/image-size";
import { api, errorText } from "../../api/client";
import { type ImageTask, useApp } from "../../store";
import { Icon } from "../Icon";
import { askConfirm } from "../ConfirmDialog";
import { Button, Input, Select } from "../ui";
import { PageHeading } from "../PageHeading";
import "./image-studio.css";

const COUNTS = [1, 2, 4];
const IMAGE_PROMPT_SYSTEM = "你是 AI 绘图提示词助手。请把用户的简短想法补全成适合图片生成模型的完整提示词：保留用户原意和语言，具体描述主体、外貌或材质、动作神态、服装或物件、环境背景、构图视角、光线、色彩、风格与画质；如果用户只给了少量关键词，就合理补全细节。不要添加用户没有授权的文字、水印、品牌或真人身份，不要解释，不要代码块，只输出可直接用于图片生成的提示词正文，长度控制在 80–220 字（或等长英文）。";
const isActiveTask = (task: ImageTask) => task.status === "queued" || task.status === "running";

function taskStatusText(task: ImageTask): string {
	if (task.status === "queued") return "排队中";
	if (task.status === "running") return task.total > 1 ? `正在生成第 ${Math.min(task.completed + 1, task.total)}/${task.total} 张` : "正在生成图片";
	if (task.status === "done") return `已完成 ${task.completed} 张`;
	if (task.status === "cancelled") return task.completed > 0 ? `已取消（已保存 ${task.completed} 张）` : "已取消";
	return task.completed > 0 ? `已保存 ${task.completed}/${task.total} 张` : "生成失败";
}

/** 缓存里的图片按需读成 data URL（生成历史不大，单张读一次即可） */
export function useImagePreview(id: string) {
	const [preview, setPreview] = useState<{ id: string; url?: string }>();
	useEffect(() => {
		if (!id) return;
		let alive = true;
		void api.images
			.read(id)
			.then((file) => {
				if (alive) setPreview({ id, url: `data:${file.mimeType};base64,${file.dataBase64}` });
			})
			.catch(() => { if (alive) setPreview({ id }); });
		return () => {
			alive = false;
		};
	}, [id]);
	return preview?.id === id ? preview : undefined;
}

export function useImageUrl(id: string): string | undefined {
	return useImagePreview(id)?.url;
}

const REFERENCE_TYPES = ["image/png", "image/jpeg", "image/webp"];
const MAX_REFERENCE_BYTES = 12 * 1024 * 1024;

function sizeText(size: string) {
	return size.replace(/(\d+)x(\d+)/i, "$1 × $2");
}

function isFileDrag(event: DragEvent) {
	return event.dataTransfer.types.includes("Files");
}

function ImageThumbnail({ image, selected, onSelect }: { image: GeneratedImage; selected: boolean; onSelect: () => void }) {
	const url = useImageUrl(image.id);
	return (
		<button type="button" className="fw-studio-thumbnail" aria-pressed={selected} aria-label={`预览图片：${image.prompt}`} title={image.prompt} onClick={onSelect}>
			{url ? <img src={url} alt="" draggable={false} /> : <Icon name="image" className="size-5 text-muted" />}
		</button>
	);
}

export function ImageStudio({ active }: { active: boolean }) {
	const imageModels = useApp((s) => s.imageModels);
	const images = useApp((s) => s.images);
	const imageTasks = useApp((s) => s.imageTasks);
	const hasProject = useApp((s) => !!s.activeProjectId);
	const { queueImageGeneration, cancelImageTask, retryImageTask, dismissImageTask, loadImages, setView, pushNotice, removeImage, attachImage } = useApp.getState();
	const [prompt, setPrompt] = useState("");
	const [modelKey, setModelKey] = useState("");
	const [sizeSelections, setSizeSelections] = useState<Record<string, string>>({});
	const [count, setCount] = useState(1);
	const [quality, setQuality] = useState<"standard" | "hd">("standard");
	const [reference, setReference] = useState<{ fileName: string; image: ImageAttachment }>();
	const [referenceError, setReferenceError] = useState("");
	const [promptAssist, setPromptAssist] = useState<{ loading: boolean; result: string; error: string } | null>(null);
	const [reading, setReading] = useState(false);
	const [dragging, setDragging] = useState(false);
	const [advancedOpen, setAdvancedOpen] = useState(false);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState("");
	const [selectedId, setSelectedId] = useState<string>();
	const [attaching, setAttaching] = useState(false);
	const fileRef = useRef<HTMLInputElement>(null);
	const promptRef = useRef<HTMLTextAreaElement>(null);
	const fullscreenRef = useRef<HTMLDialogElement>(null);
	const dragDepth = useRef(0);
	const readingReference = useRef(false);
	const submitLock = useRef(0);
	const promptAssistSeq = useRef(0);
	const seenTaskImageIds = useRef<Set<string>>(new Set());

	const reload = useCallback(async () => {
		setLoading(true);
		setLoadError("");
		try { await loadImages(); }
		catch (cause) { setLoadError(errorText(cause)); }
		finally { setLoading(false); }
	}, [loadImages]);
	useEffect(() => { if (active) void reload(); }, [active, reload]);

	const activeTasks = imageTasks.filter(isActiveTask);
	const hasActiveTasks = activeTasks.length > 0;
	// 兼容图片库的忙碌态：只影响删除/清空，不再锁住生成表单和提交按钮。
	const busy = hasActiveTasks;

	useEffect(() => {
		const ids = imageTasks.flatMap((task) => task.createdIds);
		const fresh = ids.filter((id) => !seenTaskImageIds.current.has(id));
		seenTaskImageIds.current = new Set(ids);
		if (fresh.length > 0) setSelectedId(fresh[fresh.length - 1]);
	}, [imageTasks]);
	const model = imageModels.find((item) => item.key === modelKey) ?? imageModels[0];
	const sizes = (model?.sizes ?? []).flatMap((value, _, presets) => normalizeImageSize(value, presets) ?? []);
	const quickSizes = [...new Set(["", ...COMMON_IMAGE_SIZES.map(({ value }) => value), ...sizes])];
	const sizeTextInput = model ? sizeSelections[model.key] ?? sizes[0] ?? "" : "";
	const size = normalizeImageSize(sizeTextInput, sizes);
	const sizeInvalid = !!sizeTextInput.trim() && !size;
	const setSize = (value: string) => {
		if (model) setSizeSelections((previous) => ({ ...previous, [model.key]: value }));
	};
	const canReference = !!model?.edits;
	const canAddReference = canReference && !reading;
	const effectiveReference = canReference ? reference?.image : undefined;
	const taskImageIds = [...new Set(imageTasks.slice().reverse().flatMap((task) => [...task.createdIds].reverse()))];
	const taskImageSet = new Set(taskImageIds);
	const batch = taskImageIds.flatMap((id) => { const item = images.find((image) => image.id === id); return item ? [item] : []; });
	const history = images.filter((image) => !taskImageSet.has(image.id)).slice(0, 8);
	const selected = images.find((image) => image.id === selectedId) ?? batch[0] ?? history[0];
	const preview = useImagePreview(selected?.id ?? "");
	const visibleTasks = imageTasks.slice().reverse().slice(0, 12);
	const stage = hasActiveTasks ? "generating" : selected ? "ready" : "idle";
	const canGenerate = !reading && !sizeInvalid && !!model && !!prompt.trim();
	const qualityLabel = effectiveReference ? "参考图默认质量" : quality === "hd" ? "高清" : "标准";
	const sizeLabel = sizeInvalid ? "尺寸无效" : size ? sizeText(size) : "服务商默认";

	useEffect(() => {
		if (!active || !preview?.url) fullscreenRef.current?.close();
	}, [active, preview?.url]);

	function clearDrag() {
		dragDepth.current = 0;
		setDragging(false);
	}

	async function pickReference(files: FileList | null) {
		if (!files?.length || !canAddReference || readingReference.current) return;
		setReferenceError("");
		if (files.length !== 1) {
			setReferenceError("一次只能添加一张参考图。");
			return;
		}
		const file = files.item(0);
		if (!file || !REFERENCE_TYPES.includes(file.type) || file.size === 0 || file.size > MAX_REFERENCE_BYTES) {
			setReferenceError("请选择不超过 12 MB 的 PNG、JPG 或 WebP 图片。");
			return;
		}
		readingReference.current = true;
		setReading(true);
		try {
			const data = await new Promise<string>((resolve, reject) => {
				const reader = new FileReader();
				reader.onerror = () => reject(reader.error ?? new Error("无法读取参考图"));
				reader.onload = () => resolve(String(reader.result).split(",", 2)[1] ?? "");
				reader.readAsDataURL(file);
			});
			if (!data) throw new Error("参考图没有可读取的内容。");
			setReference({ fileName: file.name, image: { type: "image", mimeType: file.type, data } });
		} catch (cause) { setReferenceError(errorText(cause)); }
		finally {
			readingReference.current = false;
			setReading(false);
		}
	}

	async function expandPrompt() {
		if (promptAssist?.loading) return;
		const seq = ++promptAssistSeq.current;
		setPromptAssist({ loading: true, result: "", error: "" });
		try {
			let provider = useApp.getState().state?.model?.provider;
			let modelId = useApp.getState().state?.model?.id;
			if (!provider || !modelId) {
				const models = await api.service({ type: "list_models", availableOnly: true });
				const first = models[0];
				if (!first) throw new Error("还没有可用的文本模型，请先在设置里配置模型供应商。");
				provider = first.provider;
				modelId = first.id;
			}
			const idea = prompt.trim();
			const request = idea
				? `用户原始想法：${idea}\n请补全为完整、可直接用于图片生成的提示词。`
				: "用户还没有写具体想法。请生成一段高质量、通用、适合图片生成模型的示例提示词。";
			const response = await api.generateText(provider, modelId, IMAGE_PROMPT_SYSTEM, request, 800);
			if (seq !== promptAssistSeq.current) return;
			const text = response.text.trim();
			if (!text) throw new Error("模型没有返回提示词。");
			setPromptAssist({ loading: false, result: text, error: "" });
		} catch (cause) {
			if (seq === promptAssistSeq.current) setPromptAssist({ loading: false, result: "", error: errorText(cause) });
		}
	}

	function closePromptAssist() {
		promptAssistSeq.current++;
		setPromptAssist(null);
	}

	async function copyPrompt(text: string) {
		try {
			await navigator.clipboard.writeText(text);
			pushNotice("info", "已复制提示词");
		} catch (cause) { pushNotice("error", `无法复制提示词：${errorText(cause)}`); }
	}

	async function usePrompt(text: string) {
		if (prompt !== text && prompt.trim() && !await askConfirm({
			title: "替换当前提示词？",
			message: "只替换提示词，保留当前模型、输出设置和参考图。不会自动生成。",
			confirmLabel: "替换提示词",
		})) return;
		if (useApp.getState().view !== "imagegen") return;
		setPrompt(text);
		promptRef.current?.focus();
	}

	function run() {
		if (!canGenerate || !model) return;
		// 拦截双击/连续回车，避免同一批输入意外提交两次；不阻止之后继续提交新任务。
		const now = Date.now();
		if (now - submitLock.current < 400) return;
		submitLock.current = now;
		queueImageGeneration({
			model: model.key,
			prompt: prompt.trim(),
			size,
			count,
			quality: effectiveReference ? undefined : quality,
			reference: effectiveReference ? { dataBase64: effectiveReference.data, mimeType: effectiveReference.mimeType } : undefined,
		});
	}

	async function bringToChat(image: GeneratedImage) {
		setAttaching(true);
		try {
			await attachImage(image.id);
			setView("chat");
			pushNotice("info", "图片已添加到会话输入框，尚未发送。");
		} catch (cause) { pushNotice("error", errorText(cause)); }
		finally { setAttaching(false); }
	}

	async function remove(image: GeneratedImage) {
		if (!await askConfirm({ title: "删除这张图片？", message: "将从本机图片库移除这张图片，已插入会话的附件不受影响。", confirmLabel: "删除图片", danger: true })) return;
		if (useApp.getState().imageBusy) return;
		try { await removeImage(image.id); }
		catch (cause) { pushNotice("error", errorText(cause)); }
	}

	async function download(image: GeneratedImage) {
		try {
			const file = await api.images.read(image.id);
			const link = document.createElement("a");
			link.href = `data:${file.mimeType};base64,${file.dataBase64}`;
			link.download = image.id;
			link.click();
		} catch (cause) { pushNotice("error", errorText(cause)); }
	}

	return (
		<div className="fw-image-studio flex min-h-0 flex-1 flex-col"
			onDragOver={(event) => {
				if (isFileDrag(event) && !event.defaultPrevented) {
					event.preventDefault();
					event.dataTransfer.dropEffect = "none";
				}
			}}
			onDrop={(event) => { if (isFileDrag(event)) event.preventDefault(); }}>
			<PageHeading title="图片生成" icon="sparkles" detail="结果自动保存到本机图片库。" actions={
				<Button size="sm" onClick={() => setView("gallery")}><Icon name="image" className="size-4" />打开图片库</Button>
			} />
			<div className="fw-studio-layout">
				<form className="fw-studio-form" onSubmit={(event) => { event.preventDefault(); void run(); }}>
					<header className="fw-studio-inspector-heading">
						<Icon name="settings" className="size-4 text-muted" />
						<h2>生成参数</h2>
					</header>
					<div className="fw-studio-fields-scroll">
						<fieldset className="fw-studio-fields">
							<section className="fw-studio-settings-group">
								<div className="fw-studio-group-heading">
									<label className="fw-studio-field-label" htmlFor="fw-image-prompt">提示词</label>
									<button type="button" className="text-[12px] text-primary-strong hover:underline disabled:opacity-55" disabled={promptAssist?.loading} onClick={() => void expandPrompt()}>
										{promptAssist?.loading ? "生成提示词中…" : "AI 补全提示词"}
									</button>
								</div>
								<textarea ref={promptRef} id="fw-image-prompt" className="fw-studio-prompt" value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="描述画面主体、风格和构图…" />
								{promptAssist && (
									<div className="fw-studio-prompt-assist" role="region" aria-label="AI 提示词建议">
										<div className="fw-studio-prompt-assist-head"><strong>AI 补全的提示词</strong><span>可编辑后采用，不会自动生成图片</span></div>
										{promptAssist.loading ? <p role="status" className="fw-studio-prompt-assist-state">正在生成提示词，请稍候…</p>
											: promptAssist.error ? <p role="alert" className="fw-studio-prompt-assist-state text-err">{promptAssist.error}</p>
												: <>
													<textarea rows={5} value={promptAssist.result} aria-label="AI 提示词建议内容" onChange={(event) => setPromptAssist((current) => current ? { ...current, result: event.target.value } : current)} />
													<div className="fw-studio-prompt-assist-actions">
														<Button size="sm" variant="ghost" onClick={closePromptAssist}>取消</Button>
														<Button size="sm" disabled={!promptAssist.result.trim()} onClick={() => { const next = promptAssist.result.trim(); setPrompt(next); closePromptAssist(); promptRef.current?.focus(); }}>采用到提示词</Button>
													</div>
												</>}
										{promptAssist.loading && <div className="fw-studio-prompt-assist-actions"><Button size="sm" variant="ghost" onClick={closePromptAssist}>取消</Button></div>}
									</div>
								)}
								<div className="fw-studio-reference" data-dragging={canAddReference && dragging}
									onDragEnter={(event) => { if (canAddReference && isFileDrag(event)) { dragDepth.current++; setDragging(true); } }}
									onDragOver={(event) => {
										if (!canAddReference || !isFileDrag(event)) return;
										event.preventDefault();
										event.dataTransfer.dropEffect = "copy";
									}}
									onDragLeave={() => { if (dragDepth.current > 0 && --dragDepth.current === 0) clearDrag(); }}
									onDrop={(event) => {
										if (!isFileDrag(event)) return;
										event.preventDefault();
										clearDrag();
										void pickReference(event.dataTransfer.files);
									}}>
									{reference ? <img src={`data:${reference.image.mimeType};base64,${reference.image.data}`} alt="参考图预览" draggable={false} /> : <Icon name="image" className="size-4 shrink-0 text-muted" />}
									<div className="min-w-0 flex-1">
										<p className="truncate text-[12px] font-medium" title={reference?.fileName}>{canAddReference && dragging ? reference ? "松开以更换参考图" : "松开以添加参考图" : reference?.fileName ?? "参考图（可选）"}</p>
										<p id="fw-studio-reference-hint" className="fw-studio-hint">{!canReference ? reference ? "当前模型不支持参考图，本次不发送。" : "当前模型不支持参考图" : "可拖入 PNG、JPG 或 WebP（≤ 12 MB）"}</p>
									</div>
									{reference && <Button size="sm" variant="ghost" disabled={reading} aria-label="移除参考图" onClick={() => { setReference(undefined); setReferenceError(""); }}>移除</Button>}
									<Button size="sm" disabled={!canAddReference} aria-label={reference ? "更换参考图" : "添加参考图"} aria-describedby="fw-studio-reference-hint" onClick={() => fileRef.current?.click()}>{reading ? "读取中…" : reference ? "更换" : "添加"}</Button>
								</div>
								{canReference && referenceError && <p role="alert" className="text-[12px] text-err">{referenceError}</p>}
								<input ref={fileRef} type="file" accept={REFERENCE_TYPES.join(",")} className="hidden" onChange={(event) => {
									void pickReference(event.currentTarget.files);
									event.currentTarget.value = "";
								}} />
							</section>
							<section className="fw-studio-settings-group">
								<div className="fw-studio-group-heading">
									<h3 className="fw-studio-field-label">图片模型</h3>
									<button type="button" className="text-[12px] text-primary-strong hover:underline" onClick={() => setView("settings", "custom")}>{model ? "管理模型" : "配置图片模型"}</button>
								</div>
								{imageModels.length > 1 ? (
									<Select aria-label="图片模型" value={model?.key ?? ""} onChange={(event) => setModelKey(event.target.value)}>
										{imageModels.map((item) => <option key={item.key} value={item.key}>{item.name || item.id} · {item.provider}</option>)}
									</Select>
								) : model ? <div className="fw-studio-static"><strong className="min-w-0 break-words">{model.name || model.id}</strong><span className="shrink-0 text-muted">{model.provider}</span></div> :
									<p className="text-[12px] text-muted">{loading ? "正在读取…" : loadError ? "未能读取配置，请重试。" : "还没有可用的图片模型。"}</p>}
								{loadError && <button type="button" title={loadError} className="justify-self-start text-[12px] text-err hover:underline" onClick={() => void reload()}>重新读取</button>}
							</section>
							{model && (
								<section className="fw-studio-settings-group">
									<div className="fw-studio-group-heading">
										<h3 className="fw-studio-field-label">输出设置</h3>
										<span className={`truncate text-[11.5px] ${sizeInvalid ? "text-err" : "text-muted"}`} title={sizeLabel}>{sizeLabel}</span>
									</div>
									<div role="group" aria-label="输出尺寸" aria-describedby="fw-studio-size-presets-hint" className="fw-studio-sizes">
										{quickSizes.map((value) => {
											const dimensions = /^(\d+)x(\d+)$/.exec(value);
											const ratio = dimensions ? Number(dimensions[1]) / Number(dimensions[2]) : 1;
											const label = COMMON_IMAGE_SIZES.find((preset) => preset.value === value)?.label;
											return <button key={value} type="button" data-image-size={value} aria-pressed={value ? size === value : !sizeTextInput.trim()} className="fw-studio-size" onClick={() => setSize(value)}>
												{dimensions && <span className="fw-studio-size-mark" style={{ width: ratio >= 1 ? 16 : Math.max(7, 16 * ratio), height: ratio <= 1 ? 16 : Math.max(7, 16 / ratio) }} aria-hidden="true" />}
												<span>{label && <span className="text-muted">{label} · </span>}{value ? sizeText(value) : "服务商默认"}</span>
											</button>;
										})}
									</div>
									<p id="fw-studio-size-presets-hint" className="text-[11px] text-muted">尺寸是否支持以服务商为准。</p>
									<div className="fw-studio-option-row"><span>数量</span><div className="fw-seg" role="group" aria-label="生成数量" aria-describedby={count > 1 ? "fw-studio-count-hint" : undefined}>{COUNTS.map((value) => <button key={value} type="button" aria-pressed={count === value} className={`fw-seg-item ${count === value ? "fw-seg-item-active" : ""}`} onClick={() => setCount(value)}>{value} 张</button>)}</div></div>
									{count > 1 && <p id="fw-studio-count-hint" className="text-[11px] text-muted">将逐张生成，服务商可能按张计费。</p>}
									<button type="button" className="fw-studio-advanced-toggle" aria-expanded={advancedOpen} aria-controls="fw-studio-advanced" onClick={() => setAdvancedOpen(!advancedOpen)}>
										<Icon name={advancedOpen ? "chevron-down" : "chevron-right"} className="size-3.5" />
										<span>高级设置</span>
										<span className="ml-auto text-muted">{advancedOpen ? qualityLabel : `${qualityLabel} · 自定义尺寸`}</span>
									</button>
									<div id="fw-studio-advanced" className="fw-studio-advanced" hidden={!advancedOpen}>
										<label htmlFor="fw-image-size" className="text-[12px] font-medium">自定义尺寸</label>
										<div className="flex min-w-0 items-center gap-2">
											<Input id="fw-image-size" maxLength={64} value={sizeTextInput} placeholder="服务商默认" aria-invalid={sizeInvalid || undefined} aria-describedby="fw-image-size-hint" onChange={(event) => setSize(event.target.value)} className="min-w-0 flex-1" />
											<Button size="sm" variant="ghost" disabled={!sizeTextInput} onClick={() => setSize("")}>用默认</Button>
										</div>
										<p id="fw-image-size-hint" className={`text-[11.5px] ${sizeInvalid ? "text-err" : "text-muted"}`}>
											{sizeInvalid ? "请输入有效宽高，例如 1920 × 1080，或留空。" : "例如 1920 × 1080。留空用服务商默认。"}
										</p>
										<div className="fw-studio-option-row"><span>质量</span>{effectiveReference ? <span className="text-[12px] text-muted">参考图模式使用默认质量</span> : <div className="fw-seg" role="group" aria-label="输出质量">{(["standard", "hd"] as const).map((value) => <button key={value} type="button" aria-pressed={quality === value} className={`fw-seg-item ${quality === value ? "fw-seg-item-active" : ""}`} onClick={() => setQuality(value)}>{value === "hd" ? "高清" : "标准"}</button>)}</div>}</div>
									</div>
								</section>
							)}
						</fieldset>
					</div>
					<footer className="fw-studio-submit">
						<p className={`text-[12px] ${sizeInvalid ? "text-err" : "text-muted"}`}>{hasActiveTasks ? `后台生成中 ${activeTasks.length} 个任务，可继续提交新任务` : !model ? "配置图片模型后可生成" : sizeInvalid ? "请在高级设置里修正尺寸，或选择一个预设。" : !prompt.trim() ? "填写提示词后可生成" : model.price == null ? "此模型未设置参考价格" : `预估 ¥${(model.price * count).toFixed(2)} · ${count} 张`}</p>
						<Button type="submit" variant="primary" disabled={!canGenerate} className="w-full"><Icon name="sparkles" className="size-4" />生成 {count} 张</Button>
					</footer>
				</form>
				<section className="fw-studio-output" aria-label="生成结果">
					<header className="fw-studio-output-header">
						<div className="fw-studio-canvas-title">
							<Icon name="image" className="size-4 text-muted" />
							<h2>画布</h2>
							{selected && <span className="fw-studio-dimensions">{sizeText(selected.size)}</span>}
						</div>
						{selected && <div className="fw-studio-result-actions" aria-label="图片操作" role="group">
							<Button size="sm" disabled={!preview?.url} aria-haspopup="dialog" onClick={() => fullscreenRef.current?.showModal()}><Icon name="maximize" className="size-3.5" />全屏预览</Button>
							<Button size="sm" disabled={!hasProject || attaching} title={hasProject ? undefined : "请先打开一个项目会话"} onClick={() => void bringToChat(selected)}>插入会话</Button>
							<Button size="sm" onClick={() => void download(selected)}>下载</Button>
							<Button size="sm" variant="ghost" disabled={busy} className="hover:text-err" onClick={() => void remove(selected)}>删除</Button>
						</div>}
					</header>
					{visibleTasks.length > 0 && (
						<section className="fw-studio-tasks" aria-label="生成任务">
							<header className="fw-studio-tasks-header">
								<h3>生成任务</h3>
								<span>{hasActiveTasks ? `${activeTasks.length} 个进行中 · 可继续提交新任务` : "后台任务"}</span>
							</header>
							<div className="fw-studio-task-list">
								{visibleTasks.map((task) => {
									const active = isActiveTask(task);
									const missing = Math.max(0, task.total - task.completed);
									return (
										<div key={task.id} className="fw-studio-task" data-status={task.status}>
											<div className="fw-studio-task-info">
												<div className="fw-studio-task-title">
													<button type="button" className="fw-studio-task-prompt" disabled={task.createdIds.length === 0} title={`${task.input.prompt}（点击查看此任务结果）`} onClick={() => { if (task.createdIds[0]) setSelectedId(task.createdIds[0]); }}>{task.input.prompt}</button>
													<span className="fw-studio-task-status" data-status={task.status}>{taskStatusText(task)}</span>
												</div>
												<p className="fw-studio-task-meta">{task.input.model || "默认模型"}{task.input.size ? ` · ${sizeText(task.input.size)}` : ""} · {task.total} 张</p>
												{task.error && <p className="fw-studio-task-error" role="alert">{task.completed > 0 ? `第 ${task.completed + 1} 张未完成：` : ""}{task.error}</p>}
											</div>
											<div className="fw-studio-task-actions">
												{active && <Button size="sm" onClick={() => void cancelImageTask(task.id)}>取消</Button>}
												{!active && (task.status === "error" || task.status === "cancelled") && missing > 0 && <Button size="sm" onClick={() => retryImageTask(task.id)}>{task.completed > 0 ? `补生成 ${missing} 张` : "重试"}</Button>}
												{!active && <Button size="sm" variant="ghost" onClick={() => dismissImageTask(task.id)}>移除任务</Button>}
											</div>
										</div>
									);
								})}
							</div>
						</section>
					)}
					<div className="fw-studio-stage" data-image-stage data-state={stage} data-has-image={!!selected} aria-busy={busy}>
						{selected ? (
							preview?.url ? <button type="button" className="fw-studio-result" aria-label="全屏预览图片" aria-haspopup="dialog" onClick={() => fullscreenRef.current?.showModal()}>
								<img src={preview.url} alt={selected.prompt} draggable={false} />
							</button> : <div className="fw-studio-placeholder" role="status"><Icon name="image" className="size-6" /><p>{preview ? "无法读取本地预览，请从图片库检查原图。" : "正在读取本地预览…"}</p></div>
						) : (
							<div className="fw-studio-placeholder" role="status">
								<span className="fw-studio-blank-mark"><Icon name="image" className="size-8" /></span>
								<h3>{loading ? "正在读取图片模型" : loadError ? "暂时无法读取图片配置" : hasActiveTasks ? "后台生成中…" : model ? "画布已就绪" : "先添加一个图片模型"}</h3>
								<p>{hasActiveTasks ? "任务在后台等待模型返回，参数表单已解锁，可以继续提交新的生成任务。" : model ? "写下画面的主体、风格与构图，生成结果会显示在这里。" : !loading && !loadError ? "图片模型在「设置 → 自定义端点」中独立配置。" : null}</p>
								{!loading && !hasActiveTasks && (loadError ? <Button size="sm" onClick={() => void reload()}>重新读取</Button>
									: model ? <Button size="sm" variant="ghost" onClick={() => promptRef.current?.focus()}>填写提示词 <Icon name="arrow-right" className="size-3.5" /></Button>
									: <Button size="sm" variant="primary" onClick={() => setView("settings", "custom")}>前往配置 <Icon name="arrow-right" className="size-3.5" /></Button>)}
							</div>
						)}
						{hasActiveTasks && selected && (
							<div className="fw-studio-stage-status is-overlay" role="status">
								<Icon name="refresh" className="size-4 animate-spin" />
								<div><strong>后台生成中 · {activeTasks.length} 个任务</strong><p className="text-[12px] text-muted">可继续填写并提交新任务；在上方任务列表里可单独取消。</p></div>
							</div>
						)}
					</div>
					{selected && (
						<div className="fw-studio-resultbar">
							<div className="fw-studio-result-details">
								<p className="truncate" title={selected.prompt}>{selected.prompt || "无提示词"}</p>
								<p className="fw-studio-result-model truncate" title={selected.model}>{selected.model}</p>
							</div>
							{selected.prompt && <div className="fw-studio-result-actions" role="group" aria-label="提示词操作">
								<Button size="sm" variant="ghost" onClick={() => void copyPrompt(selected.prompt)}><Icon name="copy" className="size-3.5" />复制提示词</Button>
								<Button size="sm" onClick={() => void usePrompt(selected.prompt)}><Icon name="corner-down-left" className="size-3.5" />复用提示词</Button>
							</div>}
						</div>
					)}
					{(batch.length > 0 || history.length > 0) && (
						<div className="fw-studio-filmstrip">
							{batch.length > 0 && <div><h3>本次结果 · {batch.length} 张</h3><div className="fw-studio-thumbnails">{batch.map((image) => <ImageThumbnail key={image.id} image={image} selected={selected?.id === image.id} onSelect={() => setSelectedId(image.id)} />)}</div></div>}
							{history.length > 0 && <div><h3>最近生成</h3><div className="fw-studio-thumbnails">{history.map((image) => <ImageThumbnail key={image.id} image={image} selected={selected?.id === image.id} onSelect={() => setSelectedId(image.id)} />)}</div></div>}
						</div>
					)}
				</section>
			</div>
			<dialog ref={fullscreenRef} className="fw-studio-fullscreen" aria-labelledby="fw-studio-fullscreen-title">
				<header>
					<div className="fw-studio-canvas-title">
						<h2 id="fw-studio-fullscreen-title">图片预览</h2>
						{selected && <span className="fw-studio-dimensions">{sizeText(selected.size)}</span>}
					</div>
					<Button size="sm" autoFocus onClick={() => fullscreenRef.current?.close()}><Icon name="x" className="size-4" />关闭预览</Button>
				</header>
				{preview?.url && <img className="fw-studio-fullscreen-image" src={preview.url} alt={selected?.prompt || "生成图片"} draggable={false} />}
			</dialog>
		</div>
	);
}
