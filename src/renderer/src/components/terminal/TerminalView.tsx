/**
 * 会话区：会话头 + 会话记录（终端风格）+ 输入区（含工具栏）+ 右侧面板。
 * 窗口级的标题栏与状态栏在 App 中。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ApprovalMode, ImageAttachment, WorkMode } from "@shared/protocol";
import { api, errorText } from "../../api/client";
import { projectName, useApp, waitingCount } from "../../store";
import { Icon } from "../Icon";
import { ApprovalPanel } from "./ApprovalPanel";
import { ExtDialogPanel, ExtWidgets } from "./ExtDialogPanel";
import { ImageThumb } from "./ImageThumb";
import { Spinner, useElapsed } from "./Spinner";
import { Picker } from "./Picker";
import { ModelThinkingPicker } from "./ThinkingPicker";
import { SessionRail } from "./SessionRail";
import { PlanBoard } from "./PlanBoard";
import { SlashMenu, useSlashMenu } from "./SlashMenu";
import { CapabilityPanel, PromptOptimizePanel, type PromptOptimizeState } from "./CapabilityPanel";
import { MentionMenu, useMentionMenu, type MentionItem } from "./MentionMenu";
import { Transcript } from "./Transcript";
import { SubagentDock } from "./SubagentDock";
import { TrustBanner } from "./TrustBanner";
import { FilePreview } from "../panels/FilePreview";
import { RightPanel, useChangedCount } from "../panels/RightPanel";
import { displayUserText } from "@shared/skill-text";
import "./conversation-workbench.css";

export function SessionHeader() {
	const rightPanel = useApp((s) => s.rightPanel);
	const changedCount = useChangedCount();
	const { setView, toggleRightPanel } = useApp.getState();
	return (
		<div className="fw-session-toolbar">
			<SessionHeading />
			<div className="app-drag min-w-4 flex-1 self-stretch" />
			<div className="fw-session-actions flex shrink-0 items-center gap-2">
				{changedCount > 0 && (
					<button type="button" aria-label={`查看本会话的文件改动（${changedCount} 个文件）`} title={`查看本会话的文件改动（${changedCount} 个文件）`} onClick={() => setView("review")} className="fw-workbench-button fw-review-link">
						<Icon name="git-compare" className="size-4" />
						<span className="fw-review-word">文件改动</span>
						<span className="fw-session-change-count">{changedCount}</span>
					</button>
				)}
				<button type="button" aria-label="工具面板" title="工具面板（Ctrl+Alt+B）" aria-expanded={!!rightPanel} aria-controls={rightPanel ? "conversation-tools" : undefined} onClick={toggleRightPanel} className="fw-workbench-button fw-session-tools">
					<Icon name="panel-right" className="size-4" />
				</button>
			</div>
		</div>
	);
}

function SessionHeading() {
	const name = useApp((s) => s.state?.sessionName);
	const firstPrompt = useApp((s) => {
		const first = s.messages.find((m) => m.role === "user");
		return first?.role === "user" ? displayUserText(first.content.map((b) => (b.type === "text" ? b.text : "")).join("")).slice(0, 80) : "";
	});
	const project = useApp((s) => s.projects.projects.find((item) => item.id === s.activeProjectId));
	const waiting = useApp((s) => waitingCount(s));
	const running = useApp((s) => s.isRunning);
	const connecting = useApp((s) => s.connecting);
	const title = name || firstPrompt || "新会话";
	const status = waiting > 0 ? "waiting" : running ? "running" : connecting ? "connecting" : null;
	return (
		<div className="fw-session-title-line">
			<h1 className="fw-page-title min-w-0 truncate" title={title}>{title}</h1>
			{project && <span className="fw-session-project truncate" title={project.path}>{projectName(project)}</span>}
			<OpsBadge />
			{status && <span className="fw-session-state" data-state={status} role="status">
				<span aria-hidden="true" />{status === "waiting" ? "等待确认" : status === "running" ? "运行中" : "启动中"}
			</span>}
		</div>
	);
}

/** 运维会话：会话头上的主机标记，悬停显示探测到的主机画像 */
function OpsBadge() {
	const ops = useApp((s) => s.state?.ops);
	if (!ops) return null;
	const facts = ops.profile?.facts ?? {};
	const title = ops.profile
		? Object.entries(facts)
				.map(([k, v]) => `${k}: ${v}`)
				.join("\n")
		: (ops.profileError ?? "正在探测主机环境…");
	return (
		<span
			title={title}
			className="fw-session-host flex min-w-0 shrink items-center gap-1.5 rounded-md bg-panel-2 px-2 py-0.5 font-mono text-[11px] text-muted"
		>
			<Icon name="server" className="size-3 shrink-0" />
			<span className="truncate">{ops.label}</span>
			{facts.os && <span className="truncate text-muted">· {facts.os}</span>}
			{!ops.profile && !ops.profileError && <span className="shrink-0 text-muted">· 探测中…</span>}
			{ops.profileError && <span className="text-warn">· 探测失败</span>}
		</span>
	);
}

function OpsWelcome() {
	const ops = useApp((s) => s.state?.ops);
	const models = useApp((s) => s.models);
	const setView = useApp((s) => s.setView);
	if (!ops) return null;
	const facts = ops.profile?.facts ?? {};
	return (
		<div className="fw-session-empty">
			<div className="fw-session-empty-mark" aria-hidden="true"><Icon name="server" className="size-5" /></div>
			<h2>运维会话 · {ops.label}</h2>
			<div className="mt-1 text-muted">
				AI 的命令与文件操作都在这台服务器上执行（起始目录 {ops.remoteCwd}）。
				{facts.os ? ` ${facts.os}，包管理器 ${facts.package_manager ?? "未知"}${facts.init === "systemd" ? "，systemd" : facts.init ? `，未检测到 systemd（${facts.init}）` : ""}。` : ""}
			</div>
			<div className="mt-1 text-muted">
				只读命令按审批模式处理；高危命令（删除系统目录、重启、改 SSH / 防火墙 / 账号等）在任何模式下都会先请你确认。修改已有文件前会自动备份为
				<span className="font-mono"> 原文件.flowork-bak-时间戳</span>。
			</div>
			{models.length === 0 && (
				<div className="mt-2 text-muted">
					尚未配置可用模型，
					<button type="button" onClick={() => setView("settings", "custom")} className="text-accent underline">
						前往设置
					</button>
				</div>
			)}
		</div>
	);
}

function Welcome() {
	const models = useApp((s) => s.models);
	const setView = useApp((s) => s.setView);
	const isOps = useApp((s) => !!s.state?.ops);
	if (isOps) return <OpsWelcome />;
	return (
		<div className="fw-session-empty fw-session-start">
			<h2>今天想做点什么？</h2>
			<div className="fw-session-intro text-muted">
				{models.length === 0 ? (
					<>
						尚未配置可用模型，
						<button type="button" onClick={() => setView("settings", "custom")} className="text-accent underline">
							前往设置
						</button>
					</>
				) : (
					"从一个想法、一段代码，或一个待解决的问题开始。"
				)}
			</div>
		</div>
	);
}

function TaskSuggestions() {
	const insert = useApp((s) => s.insertIntoPrompt);
	return <Picker label="任务建议" compactIcon="sparkles" value="" items={[
		{ title: "理解项目", value: "请帮我梳理当前项目的目录结构、技术栈和关键模块。" },
		{ title: "实现功能", value: "我想在当前项目中实现一个新功能，请先和我确认需求：" },
		{ title: "检查代码", value: "请检查当前项目的代码，找出潜在问题，并给出改进建议，暂时不要修改文件。" },
	]} onSelect={insert} />;
}

function StartProjectPicker() {
	const projects = useApp((s) => s.projects.projects);
	const id = useApp((s) => s.activeProjectId);
	const current = projects.find((item) => item.id === id);
	if (!current) return null;
	const local = projects.filter((item) => !item.hostId && !item.missing);
	return <Picker label={projectName(current)} title={current.path} accessibleLabel="选择新会话项目" compactIcon="folder" shrink
		value={current.id} searchable={local.length > 6} searchPlaceholder="搜索本地项目…"
		items={local.map((item) => ({ title: projectName(item), value: item.id, group: item.path }))}
		onSelect={(next) => { if (next !== id) void useApp.getState().openSessionIn(next); }} />;
}

function RunningLine() {
	const isRunning = useApp((s) => s.isRunning);
	const waiting = useApp((s) => waitingCount(s) > 0);
	const [since, setSince] = useState<number | null>(null);
	useEffect(() => setSince(isRunning ? Date.now() : null), [isRunning]);
	const elapsed = useElapsed(since);
	if (!isRunning || waiting) return null;
	return (
		<div className="fw-session-running">
			<span aria-hidden="true" className="fw-session-running-mark"><Spinner /></span>
			<span>正在执行</span>
			<time className="font-mono tabular-nums text-muted" dateTime={`PT${elapsed}S`}>{elapsed}s</time>
			<span className="fw-session-running-shortcut"><kbd>Esc</kbd> 中断</span>
		</div>
	);
}

const QUEUE_DRAG_TYPE = "application/x-flowork-queue";

/** 单张图片上限：超过就拒收，避免超大 base64 走 IPC */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

/** 把剪贴板 / 拖拽得到的图片文件读成附件（base64，不带 data URL 前缀） */
function readImageFile(file: File): Promise<ImageAttachment> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
		reader.onload = () => {
			const url = typeof reader.result === "string" ? reader.result : "";
			const comma = url.indexOf(",");
			if (comma < 0) {
				reject(new Error("无法解析图片数据"));
				return;
			}
			const mimeType = /^data:([^;]+)/.exec(url)?.[1] ?? file.type ?? "image/png";
			resolve({ type: "image", mimeType, data: url.slice(comma + 1) });
		};
		reader.readAsDataURL(file);
	});
}

/** File 对应的本地路径；截图等没有磁盘路径的剪贴板图片返回空串。 */
function localPathOfFile(file: File): string {
	try {
		const path = window.floworkFiles?.pathForFile(file);
		if (path) return path;
	} catch {
		// File 可能不是磁盘文件，或当前环境没有 preload 桥。
	}
	const legacy = (file as File & { path?: unknown }).path;
	return typeof legacy === "string" ? legacy : "";
}

/** 粘贴事件里的文件：资源管理器复制的文件列表和截图图片都在这里统一取出。 */
function clipboardFiles(data: DataTransfer | null): File[] {
	if (!data) return [];
	const files: File[] = [];
	const seen = new Set<string>();
	const add = (file: File) => {
		const key = `${file.name}:${file.size}:${file.lastModified}:${file.type}`;
		if (seen.has(key)) return;
		seen.add(key);
		files.push(file);
	};
	for (const file of Array.from(data.files ?? [])) add(file);
	for (const item of Array.from(data.items ?? [])) {
		if (item.kind !== "file") continue;
		const file = item.getAsFile();
		if (file) add(file);
	}
	return files;
}

function isFileDrag(event: DragEvent): boolean {
	return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

/** 运行中排队等待送达的消息（插话 / 排队）：可拖拽或 ↑↓ 调整顺序，也可一键取回输入框 */
function QueueList() {
	const queue = useApp((s) => s.state?.queue);
	const dequeue = useApp((s) => s.dequeue);
	const reorderQueue = useApp((s) => s.reorderQueue);
	const steering = queue?.steering ?? [];
	const followUp = queue?.followUp ?? [];
	const total = steering.length + followUp.length;
	const [dropAt, setDropAt] = useState<{ kind: "steering" | "followUp"; index: number; pos: "before" | "after" } | null>(null);
	if (total === 0) return null;

	const apply = (kind: "steering" | "followUp", next: string[]) =>
		void reorderQueue(kind === "steering" ? next : [...steering], kind === "followUp" ? next : [...followUp]);

	// pi 队列是 FIFO：调整顺序通过「清空后按新顺序重新入队」实现，因此只支持队列内部重排
	const move = (kind: "steering" | "followUp", index: number, delta: number) => {
		const list = kind === "steering" ? [...steering] : [...followUp];
		const target = index + delta;
		const a = list[index];
		const b = list[target];
		if (a === undefined || b === undefined) return;
		list[index] = b;
		list[target] = a;
		apply(kind, list);
	};

	/** 拖拽落点：只允许同一队列内部重排，跨队列（插话 ↔ 排队）会被忽略 */
	const drop = (kind: "steering" | "followUp", from: number, index: number, pos: "before" | "after") => {
		const list = kind === "steering" ? [...steering] : [...followUp];
		const [moved] = list.splice(from, 1);
		if (moved === undefined) return;
		const at = pos === "before" ? index : index + 1;
		list.splice(from < at ? at - 1 : at, 0, moved);
		apply(kind, list);
	};

	const row = (kind: "steering" | "followUp", text: string, index: number, length: number) => {
		const hint = dropAt?.kind === kind && dropAt.index === index ? dropAt.pos : null;
		return (
			<li
				key={`${kind}-${index}`}
				draggable
				onDragStart={(e) => {
					e.dataTransfer.setData(QUEUE_DRAG_TYPE, JSON.stringify({ kind, index }));
					e.dataTransfer.effectAllowed = "move";
				}}
				onDragOver={(e) => {
					if (!e.dataTransfer.types.includes(QUEUE_DRAG_TYPE)) return;
					e.preventDefault();
					e.dataTransfer.dropEffect = "move";
					const rect = e.currentTarget.getBoundingClientRect();
					setDropAt({ kind, index, pos: e.clientY < rect.top + rect.height / 2 ? "before" : "after" });
				}}
				onDragLeave={() => setDropAt((d) => (d?.kind === kind && d.index === index ? null : d))}
				onDrop={(e) => {
					const raw = e.dataTransfer.getData(QUEUE_DRAG_TYPE);
					const pos = dropAt?.kind === kind && dropAt.index === index ? dropAt.pos : null;
					setDropAt(null);
					if (!raw || !pos) return;
					e.preventDefault();
					try {
						const src = JSON.parse(raw) as { kind: string; index: number };
						if (src.kind !== kind || typeof src.index !== "number") return;
						drop(kind, src.index, index, pos);
					} catch {
						/* 忽略无法解析的拖拽数据 */
					}
				}}
				onDragEnd={() => setDropAt(null)}
				className={`group flex min-w-0 cursor-grab items-center gap-1.5 active:cursor-grabbing ${
					hint === "before"
						? "shadow-[inset_0_2px_0_var(--color-accent)]"
						: hint === "after"
							? "shadow-[inset_0_-2px_0_var(--color-accent)]"
							: ""
				}`}
			>
				<span className={`shrink-0 ${kind === "steering" ? "text-primary" : "text-muted"}`}>{kind === "steering" ? "插话" : "排队"}</span>
				<span className="min-w-0 flex-1 truncate text-fg">{text}</span>
				<span className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
					<button
						type="button"
						disabled={index === 0}
						onClick={() => move(kind, index, -1)}
						title="上移"
						className="rounded px-1 text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-30"
					>
						↑
					</button>
					<button
						type="button"
						disabled={index === length - 1}
						onClick={() => move(kind, index, 1)}
						title="下移"
						className="rounded px-1 text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-30"
					>
						↓
					</button>
				</span>
			</li>
		);
	};

	return (
		<div className="mb-1 rounded-lg border border-border bg-panel/70 px-3 py-2 text-[12px]">
			<div className="flex items-center gap-2 text-muted">
				<span>待发送 {total} 条</span>
				{total > 1 && <span className="text-faint">· 拖动或 ↑↓ 调整顺序</span>}
				<div className="flex-1" />
				<button
					type="button"
					onClick={() => void dequeue()}
					title="清空队列并填回输入框"
					className="rounded px-1.5 py-0.5 text-muted hover:bg-panel-2 hover:text-fg"
				>
					取回
				</button>
			</div>
			<ul className="mt-1 space-y-0.5">
				{steering.map((text, i) => row("steering", text, i, steering.length))}
				{followUp.map((text, i) => row("followUp", text, i, followUp.length))}
			</ul>
		</div>
	);
}

function PromptInput({ starter }: { starter: boolean }) {
	const [text, setText] = useState("");
	/** 已选好、随下一条消息发送的图片 */
	// 待发送的图片放在 store 里：图片生成模块也会往里放
	const images = useApp((s) => s.pendingImages);
	const setImages = useApp((s) => s.setPendingImages);
	const isRunning = useApp((s) => s.isRunning);
	const ready = useApp((s) => s.handleId !== null);
	const planning = useApp((s) => s.state?.workMode === "plan");
	const pushNotice = useApp((s) => s.pushNotice);
	const { sendPrompt, abort } = useApp.getState();
	const ref = useRef<HTMLTextAreaElement>(null);
	const [capabilityOpen, setCapabilityOpen] = useState(false);
	const optimizeSeq = useRef(0);
	const [optimize, setOptimize] = useState<PromptOptimizeState>({ open: false, loading: false, original: "", result: "", error: "" });
	const currentState = useApp((s) => s.state);
	const activeProjectId = useApp((s) => s.activeProjectId);
	const projects = useApp((s) => s.projects.projects);
	const activeProject = projects.find((item) => item.id === activeProjectId);
	const attachRoot = currentState && !currentState.ops && !activeProject?.hostId ? currentState.cwd : null;
	const canAttach = ready && !!attachRoot && !!currentState?.sessionId;
	const [attaching, setAttaching] = useState(false);
	const [dragActive, setDragActive] = useState(false);
	const attachBusy = useRef(false);
	const pickBusy = useRef(false);
	const addFilesRef = useRef<(files: File[]) => Promise<void>>(async () => undefined);
	const canAttachRef = useRef(canAttach);
	canAttachRef.current = canAttach;
	const draft = useApp((s) => s.draft);
	const draftAppliedSeq = useApp((s) => s.draftAppliedSeq);

	useEffect(() => {
		if (ready) ref.current?.focus();
	}, [ready]);

	// 回溯 / 分叉 / 从队列取回后把内容填回输入框；每个草稿只消费一次，
	// 否则切到设置等页面导致输入框重挂时会重新填入旧草稿。
	useEffect(() => {
		if (draft.seq === 0 || draft.seq <= draftAppliedSeq) return;
		if (draft.append) {
			if (draft.text)
				setText((prev) => (prev && !/\s$/.test(prev) ? `${prev} ${draft.text} ` : `${prev}${draft.text} `));
		} else setText(draft.text);
		if (draft.images && draft.images.length > 0) {
			const current = useApp.getState().pendingImages;
			setImages(draft.append ? [...current, ...draft.images] : [...draft.images]);
		}
		useApp.getState().markDraftApplied(draft.seq);
		ref.current?.focus();
	}, [draft, draftAppliedSeq, setImages]);

	// 自适应高度
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		el.style.height = "0px";
		el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
	}, [text]);

	const menu = useSlashMenu(text);
	const pickCommand = (name: string) => {
		setText(`/${name} `);
		setCapabilityOpen(false);
		ref.current?.focus();
	};

	const closeOptimize = () => {
		optimizeSeq.current += 1;
		setOptimize((current) => ({ ...current, open: false, loading: false }));
	};

	const startOptimize = async () => {
		const original = text.trim();
		const model = useApp.getState().state?.model;
		if (!original || !model || optimize.loading) return;
		const seq = ++optimizeSeq.current;
		setCapabilityOpen(false);
		setOptimize({ open: true, loading: true, original, result: "", error: "" });
		try {
			const result = await api.optimizePrompt(model.provider, model.id, original);
			if (seq !== optimizeSeq.current) return;
			setOptimize((current) => ({ ...current, loading: false, result: result.prompt }));
		} catch (error) {
			if (seq !== optimizeSeq.current) return;
			setOptimize((current) => ({ ...current, loading: false, error: errorText(error) }));
		}
	};

	const adoptOptimize = () => {
		const value = optimize.result.trim();
		if (!value) return;
		setText(value);
		closeOptimize();
		requestAnimationFrame(() => ref.current?.focus());
	};

	const [cursor, setCursor] = useState(0);
	const mentionMenu = useMentionMenu(text, cursor);

	const pickMention = (item: MentionItem) => {
		const el = ref.current;
		const atIdx = mentionMenu.atIndex;
		const currentCursor = el?.selectionStart ?? cursor;
		const before = text.slice(0, atIdx);
		const after = text.slice(currentCursor);
		const nextText = `${before}${item.insertText} ${after}`;
		setText(nextText);
		const newCursor = atIdx + item.insertText.length + 1;
		setCursor(newCursor);
		requestAnimationFrame(() => {
			if (el) {
				el.focus();
				el.setSelectionRange(newCursor, newCursor);
			}
		});
	};

	const updateCursor = (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
		setCursor(e.currentTarget.selectionStart);
	};

	const appendReferences = (paths: string[]) => {
		const unique = [...new Set(paths.filter(Boolean))];
		if (unique.length === 0) return;
		const tokens = unique.map((path) => `@${path}`).join(" ");
		setText((prev) => {
			const base = prev.replace(/\s+$/, "");
			return `${base ? `${base} ` : ""}${tokens} `;
		});
		requestAnimationFrame(() => {
			const field = ref.current;
			if (!field) return;
			field.focus();
			const end = field.value.length;
			field.setSelectionRange(end, end);
			setCursor(end);
		});
	};

	const attachPaths = async (paths: string[]) => {
		if (paths.length === 0) return;
		if (!canAttach || !attachRoot || !currentState?.sessionId) {
			pushNotice("warning", currentState?.ops || activeProject?.hostId ? "文件引用目前仅支持本地项目会话。" : "当前会话尚未就绪，暂时无法添加文件。");
			return;
		}
		if (attachBusy.current) return;
		attachBusy.current = true;
		setAttaching(true);
		try {
			const result = await api.attachFiles(attachRoot, currentState.sessionId, paths);
			if (result.files.length > 0) {
				appendReferences(result.files.map((file) => file.path));
				const copied = result.files.filter((file) => file.copied).length;
				pushNotice("info", copied > 0
					? `已引用 ${result.files.length} 个文件，其中 ${copied} 个已复制到会话附件目录`
					: `已引用 ${result.files.length} 个文件`);
			}
			if (result.errors.length > 0) {
				const preview = result.errors.slice(0, 3).map((item) => `${item.name}：${item.message}`).join("；");
				const more = result.errors.length > 3 ? `；另有 ${result.errors.length - 3} 个未添加` : "";
				pushNotice("warning", `${preview}${more}`);
			}
		} catch (error) {
			pushNotice("error", errorText(error));
		} finally {
			attachBusy.current = false;
			setAttaching(false);
		}
	};

	const addImageFiles = async (files: File[]) => {
		const accepted: ImageAttachment[] = [];
		for (const file of files) {
			if (file.size > MAX_IMAGE_BYTES) {
				pushNotice("warning", `图片超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB，已忽略`);
				continue;
			}
			try {
				accepted.push(await readImageFile(file));
			} catch (error) {
				pushNotice("error", error instanceof Error ? error.message : "读取图片失败");
			}
		}
		if (accepted.length > 0) setImages([...images, ...accepted]);
	};

	const addFiles = async (files: File[]) => {
		if (files.length === 0) return;
		const paths: string[] = [];
		const imageFiles: File[] = [];
		const unreadable: string[] = [];
		for (const file of files) {
			const path = localPathOfFile(file);
			if (path) paths.push(path);
			else if (file.type.startsWith("image/")) imageFiles.push(file);
			else unreadable.push(file.name || "文件");
		}
		if (imageFiles.length > 0) await addImageFiles(imageFiles);
		if (paths.length > 0) await attachPaths(paths);
		if (unreadable.length > 0) {
			pushNotice("warning", `无法读取文件路径：${unreadable.slice(0, 3).join("、")}${unreadable.length > 3 ? ` 等 ${unreadable.length} 个文件` : ""}。请先把文件保存到本机，或使用「添加文件」。`);
		}
	};
	addFilesRef.current = addFiles;

	const pickFiles = async () => {
		if (!canAttach || pickBusy.current) return;
		pickBusy.current = true;
		try {
			const paths = await api.pickFiles();
			if (paths.length > 0) await attachPaths(paths);
		} catch (error) {
			pushNotice("error", errorText(error));
		} finally {
			pickBusy.current = false;
		}
	};

	/** 剪贴板里有文件或图片时接管粘贴；纯文本粘贴走浏览器默认行为 */
	const onPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
		const files = clipboardFiles(event.clipboardData);
		if (files.length === 0) return;
		event.preventDefault();
		void addFiles(files);
	};

	// 拖入文件：整个会话视图都能接收，阻止 Electron 默认打开被拖入的文件。
	useEffect(() => {
		let depth = 0;
		const onDragEnter = (event: DragEvent) => {
			if (!isFileDrag(event)) return;
			event.preventDefault();
			depth += 1;
			setDragActive(true);
		};
		const onDragOver = (event: DragEvent) => {
			if (!isFileDrag(event)) return;
			event.preventDefault();
			if (event.dataTransfer) event.dataTransfer.dropEffect = canAttachRef.current ? "copy" : "none";
		};
		const onDragLeave = (event: DragEvent) => {
			if (!isFileDrag(event)) return;
			depth = Math.max(0, depth - 1);
			if (depth === 0) setDragActive(false);
		};
		const onDrop = (event: DragEvent) => {
			if (!isFileDrag(event)) return;
			event.preventDefault();
			depth = 0;
			setDragActive(false);
			const files = Array.from(event.dataTransfer?.files ?? []);
			if (files.length > 0) void addFilesRef.current(files);
		};
		window.addEventListener("dragenter", onDragEnter);
		window.addEventListener("dragover", onDragOver);
		window.addEventListener("dragleave", onDragLeave);
		window.addEventListener("drop", onDrop);
		return () => {
			window.removeEventListener("dragenter", onDragEnter);
			window.removeEventListener("dragover", onDragOver);
			window.removeEventListener("dragleave", onDragLeave);
			window.removeEventListener("drop", onDrop);
		};
	}, []);

	const submit = (behavior?: "steer" | "followUp") => {
		if (!ready) return;
		setCapabilityOpen(false);
		if (!text.trim() && images.length === 0) return;
		void sendPrompt(text, images, behavior);
		setText("");
		setImages([]);
	};

	return (
		<div className="fw-composer relative" data-dragging={dragActive || undefined}>
			{dragActive && (
				<div className="fw-attach-drop-hint" role="status">
					<Icon name="paperclip" className="size-4" />
					<span>{canAttach ? "松开以引用文件（不会把文件内容塞进上下文）" : "松开以添加文件（仅支持本地项目会话）"}</span>
				</div>
			)}
			<SlashMenu menu={menu} onPick={(c) => pickCommand(c.name)} />
			{capabilityOpen && <CapabilityPanel onPick={(command) => pickCommand(command.name)} onClose={() => setCapabilityOpen(false)} />}
			{optimize.open && <PromptOptimizePanel state={optimize} onResult={(result) => setOptimize((current) => ({ ...current, result }))} onAdopt={adoptOptimize} onClose={closeOptimize} />}
			<MentionMenu menu={mentionMenu} onPick={pickMention} />
			{images.length > 0 && (
				<div className="flex flex-wrap gap-2 px-5 pt-4 pb-1">
					{images.map((image, i) => (
						<div key={i} className="relative">
							<ImageThumb image={image} alt={`待发送图片 ${i + 1}`} thumbClassName="h-16 max-w-[160px]" />
							<button
								type="button"
								onClick={() => setImages(images.filter((_, index) => index !== i))}
								title="移除这张图片"
								className="absolute -top-1.5 -right-1.5 flex size-4 items-center justify-center rounded-full bg-panel-2 text-[11px] leading-none text-muted hover:bg-highlight hover:text-fg"
							>
								×
							</button>
						</div>
					))}
				</div>
			)}
			<div className={`px-4 pb-1 ${images.length > 0 ? "pt-2" : "pt-3"}`}>
				<textarea
					aria-label="输入任务"
					aria-description={isRunning ? "Enter 排队，Ctrl+Enter 插话，Shift+Enter 换行" : "Enter 发送，Shift+Enter 换行"}
					ref={ref}
					value={text}
					rows={1}
					disabled={!ready}
					onChange={(e) => {
						setText(e.target.value);
						setCursor(e.target.selectionStart);
					}}
					onClick={updateCursor}
					onKeyUp={updateCursor}
					onSelect={updateCursor}
					onPaste={onPaste}
					onKeyDown={(e) => {
						if (mentionMenu.open && !e.nativeEvent.isComposing) {
							const picked = mentionMenu.items[mentionMenu.active];
							if (e.key === "ArrowDown" || e.key === "ArrowUp") {
								e.preventDefault();
								const n = mentionMenu.items.length;
								mentionMenu.setActive((mentionMenu.active + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
								return;
							}
							if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && picked) {
								e.preventDefault();
								pickMention(picked);
								return;
							}
							if (e.key === "Escape") {
								e.preventDefault();
								e.stopPropagation();
								mentionMenu.dismiss();
								return;
							}
						}
						if (menu.open && !e.nativeEvent.isComposing) {
							const picked = menu.matches[menu.active];
							if (e.key === "ArrowDown" || e.key === "ArrowUp") {
								e.preventDefault();
								const n = menu.matches.length;
								menu.setActive((menu.active + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
								return;
							}
							if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && picked) {
								e.preventDefault();
								pickCommand(picked.name);
								return;
							}
							if (e.key === "Escape") {
								e.preventDefault();
								e.stopPropagation();
								menu.dismiss();
								return;
							}
						}
						if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
							e.preventDefault();
							// 运行中：Enter 排队（followUp），Ctrl/Cmd+Enter 插话（steer）
							submit(isRunning && (e.ctrlKey || e.metaKey) ? "steer" : undefined);
						} else if (e.key === "Escape" && isRunning) {
							e.preventDefault();
							void abort();
						}
					}}
					placeholder={ready ? (isRunning ? "运行中：Enter 排队，Ctrl+Enter 插话" : planning ? "描述需求，先讨论计划，确认后再执行" : "描述任务，或用 @ 引用项目文件") : "正在启动 pi…"}
					className="block min-h-12 w-full resize-none bg-transparent text-[14.5px] leading-relaxed outline-none placeholder:text-muted"
				/>
			</div>
			<ComposerToolbar
				starter={starter}
				canMention={ready}
				onMention={() => {
					const field = ref.current;
					if (!field) return;
					const start = field.selectionStart;
					const before = text.slice(0, start);
					const mention = before && !/\s$/.test(before) ? " @" : "@";
					const next = start + mention.length;
					setText(`${before}${mention}${text.slice(field.selectionEnd)}`);
					setCursor(next);
					requestAnimationFrame(() => { field.focus(); field.setSelectionRange(next, next); });
				}}
				canAttach={canAttach}
				attaching={attaching}
				onAttach={() => void pickFiles()}
				canSend={ready && (text.trim().length > 0 || images.length > 0)}
				onSend={() => submit()}
				capabilityOpen={capabilityOpen}
				onCapability={() => { setCapabilityOpen((open) => !open); }}
				canOptimize={ready && !isRunning && !!text.trim() && !!currentState?.model}
				optimizing={optimize.loading}
				onOptimize={() => void startOptimize()}
			/>
		</div>
	);
}

/** 空会话的选项放在输入卡片上方；进入会话后复用同一组权限和模式开关。 */
function SessionOptions({ starter = false }: { starter?: boolean }) {
	const state = useApp((s) => s.state);
	const isRunning = useApp((s) => s.isRunning);
	const approvalMode = useApp((s) => s.approvalMode);
	const isOps = useApp((s) => !!s.state?.ops);
	const waiting = useApp((s) => waitingCount(s));
	const workMode = state?.workMode ?? "execute";
	const { setApprovalMode, setWorkMode } = useApp.getState();
	/** 审批选项：ops 会话用运维语汇，普通会话用工具语汇（文案与原 select 一致） */
	const approvalItems: { value: ApprovalMode; title: string }[] = isOps
		? [
				{ value: "ask_writes", title: "审批：只读自动，改动确认" },
				{ value: "ask_all", title: "审批：每条都确认" },
				{ value: "auto", title: "审批：自动（高危/连接仍确认）" },
			]
		: [
				{ value: "ask_writes", title: "审批：修改与命令" },
				{ value: "ask_all", title: "审批：全部工具" },
				{ value: "auto", title: "审批：关闭（连接仍确认）" },
			];
	const approvalLabel = approvalItems.find((item) => item.value === approvalMode)?.title ?? "工具审批";
	const approvalName = workMode === "plan" ? "审批：计划限制优先" : approvalLabel;
	const approvalShort = workMode === "plan" ? "只读" : ({ ask_writes: "按需审批", ask_all: "逐项审批", auto: "自动审批" })[approvalMode];

	return (
		<>
			<Picker
				label={workMode === "plan" ? "计划模式" : "执行模式"}
				accessibleLabel={workMode === "plan" ? "计划模式（只读）" : "执行模式"}
				compactIcon="list-checks"
				title={isRunning || waiting > 0 ? "请先结束或中断当前运行，再切换模式" : "计划模式先讨论并确认方案，执行模式允许实施"}
				items={[
					{ value: "plan", title: "计划模式：只读分析，提问并确认方案" },
					{ value: "execute", title: "执行模式：允许修改和运行命令" },
				]}
				value={workMode}
				tone={workMode === "plan" ? "warn" : "muted"}
				disabled={!state || isRunning || waiting > 0}
				onSelect={(next) => void setWorkMode(next as WorkMode)}
			/>
			{starter && <StartProjectPicker />}
			<Picker
				label={approvalShort}
				accessibleLabel={approvalName}
				compactIcon="shield-alert"
				title={approvalName}
				items={approvalItems}
				value={approvalMode}
				tone={approvalMode === "auto" ? "warn" : "muted"}
				disabled={workMode === "plan"}
				onSelect={(next) => void setApprovalMode(next as ApprovalMode)}
			/>
		</>
	);
}

function ComposerToolbar({ starter, canSend, onSend, canMention, onMention, canAttach, attaching, onAttach, capabilityOpen, onCapability, canOptimize, optimizing, onOptimize }: { starter: boolean; canSend: boolean; onSend: () => void; canMention: boolean; onMention: () => void; canAttach: boolean; attaching: boolean; onAttach: () => void; capabilityOpen: boolean; onCapability: () => void; canOptimize: boolean; optimizing: boolean; onOptimize: () => void }) {
	const state = useApp((s) => s.state);
	const models = useApp((s) => s.models);
	const isRunning = useApp((s) => s.isRunning);
	const { setModel, setThinkingLevel, loadModels, abort } = useApp.getState();
	return (
		<div className="fw-composer-tools">
			<div className="fw-composer-options">
				<button type="button" title="引用项目文件或技能" disabled={!canMention} onClick={onMention} className="grid size-8 shrink-0 place-items-center rounded-md text-muted hover:bg-panel-2 hover:text-fg focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-40">
					<Icon name="at-sign" className="size-4" />
				</button>
				<button type="button" title={canAttach ? "添加文件引用（也可直接粘贴或拖入文件）" : "添加文件仅支持本地项目会话"} aria-label="添加文件" disabled={!canAttach || attaching} onClick={onAttach} className="grid size-8 shrink-0 place-items-center rounded-md text-muted hover:bg-panel-2 hover:text-fg focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-40">
					{attaching ? <Spinner /> : <Icon name="paperclip" className="size-4" />}
				</button>
				<button type="button" title="能力面板：技能、模板与扩展" aria-label="输入框能力" aria-expanded={capabilityOpen} disabled={!canMention} onClick={onCapability} className={`fw-capability-trigger ${capabilityOpen ? "is-open" : ""}`}>
					<Icon name="plus" className="size-4" /><span>能力</span>
				</button>
				{starter ? <TaskSuggestions /> : <SessionOptions />}
			</div>
			<div className="fw-composer-actions">
				<button type="button" title="使用当前模型优化提示词（不会自动发送）" aria-label="优化提示词" disabled={!canOptimize || optimizing} onClick={onOptimize} className="fw-composer-optimize"><Icon name="sparkles" className="size-4" /><span>{optimizing ? "优化中…" : "优化"}</span></button>
				{state && <ModelThinkingPicker key={state.sessionId} state={state} models={models} onModel={setModel} onThinking={setThinkingLevel} onRefresh={loadModels} />}
				{isRunning && !canSend ? (
					<button
						type="button"
						onClick={() => void abort()}
						title="中断当前任务（Esc）"
						aria-label="中断当前任务"
						aria-keyshortcuts="Escape"
						className="fw-workbench-button fw-composer-action fw-composer-stop"
					>
						<Icon name="stop" className="size-4" />
					</button>
				) : (
					<button
						type="button"
						disabled={!canSend}
						onClick={onSend}
						aria-label={isRunning ? "加入队列" : "发送任务"}
						title={isRunning ? "加入队列（Enter）· Ctrl+Enter 插话" : "发送（Enter），Shift+Enter 换行"}
						className="fw-workbench-button fw-workbench-primary fw-composer-action !px-0"
					>
						<Icon name="arrow-up" />
					</button>
				)}
			</div>
		</div>
	);
}

/** 等待你决定的卡片（工具审批 + 提问/计划审批）：停在输入框上方，不插进会话流，免得要往上翻才找得到。 */
function DecisionDock() {
	const approvals = useApp((s) => s.pendingApprovals.length > 0);
	const dialogs = useApp((s) => s.extDialogs.length > 0);
	if (!approvals && !dialogs) return null;
	return (
		<div className="fw-scroll flex max-h-[min(56vh,520px)] w-full flex-col gap-2.5 overflow-y-auto pb-3 pr-0.5">
			<ApprovalPanel />
			<ExtDialogPanel />
		</div>
	);
}

export function TerminalView() {
	const handleId = useApp((s) => s.handleId);
	const sessionFile = useApp((s) => s.state?.sessionFile);
	const connecting = useApp((s) => s.connecting);
	const messages = useApp((s) => s.messages);
	const streaming = useApp((s) => s.streaming);
	const isRunning = useApp((s) => s.isRunning);
	const pendingCount = useApp((s) => waitingCount(s));
	const canShowStarter = useApp((s) => s.state?.messageCount === 0 && !s.state.ops
		&& (!s.state.trust || s.state.trust.state === "not_needed" || s.state.trust.decided));
	const abort = useApp((s) => s.abort);
	const empty = messages.length === 0 && !streaming;
	const starter = empty && canShowStarter && !connecting && !isRunning && pendingCount === 0;
	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	/** 是否跟随最新输出（用户上滚查看历史时置 false） */
	const stickToBottom = useRef(true);
	const [atBottom, setAtBottom] = useState(true);
	const followFrame = useRef(0);

	/** 跟随滚动：每帧最多一次，直接写 scrollTop。不做动画，否则会一直追不上流式输出。 */
	const follow = useCallback(() => {
		if (followFrame.current) return;
		followFrame.current = requestAnimationFrame(() => {
			followFrame.current = 0;
			const el = scrollRef.current;
			if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
		});
	}, []);

	// 切换会话不能继承上一会话的「正在翻阅历史」状态；在绘制前直接定位最新消息。
	useLayoutEffect(() => {
		stickToBottom.current = true;
		setAtBottom(true);
		const el = scrollRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [handleId, sessionFile]);

	// 内容或视口大小变化时保持跟随（包括图片加载、工具展开及输入区变高）。
	useEffect(() => {
		const content = contentRef.current;
		if (!content) return;
		const observer = new ResizeObserver(follow);
		observer.observe(content);
		if (scrollRef.current) observer.observe(scrollRef.current);
		return () => observer.disconnect();
	}, [follow]);

	// 历史消息异步载入后也在绘制前定位，避免布局产生的 scroll 先关闭跟随。
	// 同一会话中手动上滚后仍保留阅读位置，不因新消息强制跳到底部。
	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
		follow();
	}, [messages, streaming, isRunning, pendingCount, follow]);

	useEffect(
		() => () => {
			if (followFrame.current) cancelAnimationFrame(followFrame.current);
			followFrame.current = 0;
		},
		[],
	);

	const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
		const el = e.currentTarget;
		const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
		stickToBottom.current = bottom;
		setAtBottom(bottom);
	};

	const scrollToBottom = () => {
		const el = scrollRef.current;
		if (!el) return;
		stickToBottom.current = true;
		setAtBottom(true);
		el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
	};

	// 运行中按 Esc 中断（焦点不在输入框时也生效）
	useEffect(() => {
		if (!isRunning) return;
		const onKey = (e: KeyboardEvent) => {
			const target = e.target instanceof Element ? e.target : null;
			if (e.key === "Escape" && !e.defaultPrevented && !useApp.getState().sidebarDrawerOpen && !(target instanceof HTMLTextAreaElement) && !target?.closest(".cm-editor, input, [data-browser-panel]")) void abort();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [isRunning, abort]);

	return (
		<div className="fw-session-workbench flex min-h-0 flex-1 flex-col">
			<div className="flex min-h-0 flex-1">
				<div className="fw-conversation relative flex min-h-0 min-w-0 flex-1 flex-col" data-session-starter={starter || undefined}>
					{starter && <div className="fw-session-texture" aria-hidden="true" />}
					<FilePreview />
					<div className="fw-session-feed relative flex min-h-0 flex-1 flex-col">
						<div ref={scrollRef} onScroll={onScroll} className={`fw-session-scroll min-h-0 flex-1 overflow-y-auto text-[14px] ${empty ? "fw-session-scroll-empty" : ""}`}>
							<div ref={contentRef} className="fw-session-column flex flex-col gap-5">
								{empty && <Welcome />}
								<TrustBanner />
								<PlanBoard />
								{connecting ? (
									<div className="text-muted"><Spinner /> 正在启动 pi…</div>
								) : <Transcript />}
							</div>
						</div>
						{!atBottom && (
							<button
								type="button"
								onClick={scrollToBottom}
								title="回到最新输出"
								className="fw-workbench-button absolute bottom-4 left-1/2 z-20 -translate-x-1/2 bg-surface-solid text-muted shadow-sm hover:text-fg"
							>
								<Icon name="arrow-down" className="size-3.5" />
								回到最新
							</button>
						)}
					</div>
					<div className="fw-composer-dock relative shrink-0">
						<div className="fw-session-column min-w-0">
							<RunningLine />
							<ExtWidgets placement="aboveEditor" />
							<DecisionDock />
							<QueueList />
							<SubagentDock key={handleId} />
							{starter && <div className="fw-start-options"><SessionOptions starter /></div>}
							<PromptInput starter={starter} />
							<div className="fw-composer-hints"><span>用 <kbd>@</kbd> 引用文件 · 可粘贴/拖入文件 · <kbd>/</kbd> 使用命令</span><span><kbd>Enter</kbd> 发送 · <kbd>Shift Enter</kbd> 换行</span></div>
							<ExtWidgets placement="belowEditor" />
						</div>
					</div>
				</div>
				<SessionRail scrollRef={scrollRef} />
				<RightPanel />
			</div>
		</div>
	);
}
