/**
 * 文件查看与编辑：覆盖在终端窗口内（标题栏下方）。
 * - 内容：CodeMirror 显示，带语法高亮、行号、查找（Ctrl+F）；点“编辑”后可修改，Ctrl+S 保存
 * - 本会话的修改：AI 对该文件每次修改的 diff
 * 保存时附带打开时的 mtime，文件已被 AI 或外部修改时后端拒绝保存，避免覆盖。
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type FilePreview as Preview, WRITE_CONFLICT_PREFIX } from "@shared/protocol";
import { api, errorText } from "../../api/client";
import { openInBrowser } from "../../lib/browser";
import { isRasterArtifact } from "../../lib/artifacts";
import { CsvArtifactPreview, RasterArtifactPreview } from "./ArtifactPreview";
import { imageMimeType, resolveMarkdownPath } from "../../lib/markdown-url";
import { collectSessionFiles } from "../../lib/session-files";
import { useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Icon } from "../Icon";
import { Segmented } from "../ui";

const CodeEditor = lazy(() => import("./CodeEditor"));
const MarkdownDocument = lazy(() => import("../terminal/MarkdownDocument"));

function DiffBlock({ diff }: { diff: string }) {
	return (
		<div className="overflow-x-auto rounded-xl border border-border bg-panel-2">
			{diff.split("\n").map((line, i) => (
				<div
					// biome-ignore lint/suspicious/noArrayIndexKey: diff 行没有稳定 id
					key={i}
					className={`px-2 whitespace-pre ${
						line[0] === "+" ? "bg-diff-add text-diff-add-fg" : line[0] === "-" ? "bg-diff-del text-diff-del-fg" : "text-muted"
					}`}
				>
					{line || " "}
				</div>
			))}
		</div>
	);
}

export function FilePreview() {
	const path = useApp((s) => s.preview);
	const previewHostId = useApp((s) => s.previewHostId);
	const cwd = useApp((s) => s.cwd);
	const handle = useApp((s) => s.handleId);
	const remote = useApp(s => !!s.state?.ops || s.projects.projects.some(p => p.id === s.activeProjectId && !!p.hostId));
	if (!path) return null;
	return <OpenFilePreview key={JSON.stringify([handle, cwd, previewHostId, path, remote])} path={path} previewHostId={previewHostId} cwd={cwd} remote={remote} />;
}

function OpenFilePreview({ path, previewHostId, cwd, remote }: { path: string; previewHostId: string | null; cwd: string | null; remote: boolean }) {
	const messages = useApp((s) => s.messages);
	const filesVersion = useApp((s) => s.filesVersion);
	const { openPreview, insertIntoPrompt, pushNotice, refreshFiles, setRightPanel } = useApp.getState();
	const [file, setFile] = useState<Preview | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [tab, setTab] = useState<"content" | "changes">("content");
	const [mode, setMode] = useState<"preview" | "source">("preview");
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState("");
	const [revision, setRevision] = useState(0);
	const [saving, setSaving] = useState(false);
	const [conflict, setConflict] = useState(false);
	const request = useRef(0);
	const mounted = useRef(false);
	const raster = !!cwd && !remote && !previewHostId && isRasterArtifact(path);
	const csv = !remote && !previewHostId && /\.csv$/i.test(path);
	const formatted = csv || isMarkdownPath(path);

	const changes = useMemo(() => {
		if (!path) return [];
		const f = collectSessionFiles(messages, cwd).find((x) => x.path.toLowerCase() === path.toLowerCase());
		return (f?.changes ?? []).filter((c) => !c.isError);
	}, [messages, cwd, path]);

	const dirty = file !== null && editing && draft !== normalizeEol(file.text);
	const editable = file !== null && !file.binary && !file.truncated;
	/** 不把截断的 CSV 当成完整表格；源码仍可查看。 */
	const canFormat = !!file && !file.binary && !file.truncated && formatted;
	/** HTML / SVG 可以交给内置浏览器渲染；仅本地项目（远程文件在 SSH 后面） */
	const canPreviewInBrowser = file !== null && !file.binary && !previewHostId && !!cwd && /\.(?:html?|svg)$/i.test(path ?? "");

	/** 读文件：服务器目录里的文件（带 hostId）走 server.read，其余走本地工作区 */
	const readFile = useCallback(
		async (target: string) =>
			previewHostId ? api.server.read(previewHostId, target) : cwd ? api.readWorkspaceFile(cwd, target) : Promise.reject(new Error("没有打开的项目")),
		[previewHostId, cwd],
	);

	const load = useCallback(async () => {
		if (raster) return;
		const id = ++request.current;
		try {
			const f = await readFile(path);
			if (!mounted.current || request.current !== id) return;
			setFile(f);
			setDraft(normalizeEol(f.text));
			setRevision((r) => r + 1);
			setError(null);
			setConflict(false);
		} catch (e) {
			if (!mounted.current || request.current !== id) return;
			setFile(null);
			setError(errorText(e));
		}
	}, [path, readFile, raster]);

	const observedVersion = useRef(filesVersion);
	useEffect(() => {
		mounted.current = true;
		void load();
		return () => { mounted.current = false; request.current++; };
	}, [load]);

	// 工作区文件可能变化：未编辑时直接重新加载；编辑中且有改动时提示冲突
	// biome-ignore lint/correctness/useExhaustiveDependencies: filesVersion 只用于触发
	useEffect(() => {
		if (observedVersion.current === filesVersion) return;
		observedVersion.current = filesVersion;
		if (raster) return;
		if (!dirty) {
			void load();
			return;
		}
		void readFile(path).then(
			(f) => file && f.mtime !== file.mtime && setConflict(true),
			() => undefined,
		);
	}, [filesVersion]);

	const close = useCallback(async () => {
		if (dirty && !(await askConfirm({ title: "关闭文件", message: "有未保存的修改，确定关闭？", confirmLabel: "关闭", danger: true }))) return;
		openPreview(null);
	}, [dirty, openPreview]);

	const openBrowserPreview = useCallback(async () => {
		if (!path || !cwd || previewHostId) return;
		try {
			const { origin } = await api.servePreview(cwd);
			const url = `${origin}/${path.split("/").map(encodeURIComponent).join("/")}`;
			setRightPanel("browser");
			await openInBrowser(url);
		} catch (e) {
			pushNotice("error", `预览失败：${errorText(e)}`);
		}
	}, [path, cwd, previewHostId, setRightPanel, pushNotice]);

	const loadMarkdownImage = useCallback(
		async (src: string) => {
			if (!path) return null;
			const target = resolveMarkdownPath(path, src);
			const mime = target ? imageMimeType(target) : null;
			if (!target || !mime) return null;
			if (previewHostId) {
				const { dataBase64 } = await api.server.download(previewHostId, target);
				return `data:${mime};base64,${dataBase64}`;
			}
			if (!cwd) return null;
			return (await api.readWorkspaceImage(cwd, target)).dataUrl;
		},
		[previewHostId, cwd, path],
	);

	/** 相对链接交给应用内文件预览；外链 / 锚点返回 false 走浏览器默认行为。 */
	const openMarkdownLink = useCallback(
		(href: string) => {
			if (!path) return false;
			const target = resolveMarkdownPath(path, href);
			if (!target) return false;
			openPreview(target, previewHostId ?? null);
			return true;
		},
		[path, previewHostId, openPreview],
	);

	const save = useCallback(async () => {
		if (!path || !file || !dirty || saving || (!previewHostId && !cwd)) return;
		setSaving(true);
		request.current++;
		try {
			const content = file.text.includes("\r\n") ? draft.replace(/\n/g, "\r\n") : draft;
			const saved = previewHostId
				? await api.server.write(previewHostId, path, content, file.mtime)
				: await api.writeWorkspaceFile(cwd as string, path, content, file.mtime);
			setFile(saved);
			setDraft(normalizeEol(saved.text));
			setConflict(false);
			pushNotice("info", `已保存 ${path}`);
			refreshFiles();
		} catch (e) {
			const text = errorText(e);
			if (text.startsWith(WRITE_CONFLICT_PREFIX)) setConflict(true);
			else pushNotice("error", `保存失败：${text}`);
		} finally {
			setSaving(false);
		}
	}, [path, previewHostId, cwd, file, dirty, saving, draft, pushNotice, refreshFiles]);

	// 查看模式下 Esc 关闭（编辑模式下 Esc 留给编辑器的查找面板等使用）
	useEffect(() => {
		if (!path || editing) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.stopImmediatePropagation();
				void close();
			}
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [path, editing, close]);

	const lineCount = file && !file.binary ? normalizeEol(file.text).split("\n").length : 0;

	return (
		<div className="absolute inset-0 z-50 flex flex-col bg-term">
			<div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-term-bar px-4 py-1 text-[12.5px] whitespace-nowrap [&>button]:shrink-0">
				<span className="min-w-0 max-w-full truncate font-mono font-medium" title={file?.absolutePath ?? path}>
					{dirty && <span className="mr-1 text-primary">●</span>}
					{path}
				</span>
				{file && (
					<span className="shrink-0 text-[11.5px] text-muted">
						{lineCount} 行 · {(file.size / 1024).toFixed(1)} KB
					</span>
				)}
				<div className="flex-1" />
				{changes.length > 0 && (
					<Segmented
						items={[
							{ id: "content", label: "内容" },
							{ id: "changes", label: `本会话的修改 ${changes.length}` },
						]}
						active={tab}
						onChange={(id) => setTab(id as "content" | "changes")}
					/>
				)}
				{canFormat && tab === "content" && !editing && (
					<Segmented
						items={[
							{ id: "preview", label: "预览" },
							{ id: "source", label: "源码" },
						]}
						active={mode}
						onChange={(id) => setMode(id as "preview" | "source")}
					/>
				)}
				{editable && tab === "content" && !editing && (
					<button
						type="button"
						onClick={() => {
							setMode("source");
							setEditing(true);
						}}
						className="flex h-8 items-center rounded-full bg-panel-2 px-3.5 hover:bg-highlight"
					>
						编辑
					</button>
				)}
				{canPreviewInBrowser && (
					<button
						type="button"
						onClick={() => void openBrowserPreview()}
						title="在内置浏览器中预览渲染效果"
						className="flex h-8 items-center gap-1.5 rounded-full bg-panel-2 px-3.5 hover:bg-highlight"
					>
						<Icon name="globe" className="size-3.5" />
						预览
					</button>
				)}
				{editing && (
					<>
						<button
							type="button"
							onClick={async () => {
								if (dirty && !(await askConfirm({ title: "放弃修改", message: "放弃未保存的修改？", confirmLabel: "放弃", danger: true }))) return;
								setEditing(false);
								setMode(formatted ? "preview" : "source");
								setDraft(normalizeEol(file?.text ?? ""));
								setRevision((r) => r + 1);
							}}
							className="flex h-8 items-center rounded-full px-3.5 text-muted hover:bg-panel-2 hover:text-fg"
						>
							{dirty ? "放弃修改" : "退出编辑"}
						</button>
						<button
							type="button"
							disabled={!dirty || saving}
							onClick={() => void save()}
							className="flex h-8 items-center rounded-full bg-primary px-3.5 font-medium text-primary-foreground hover:bg-primary-strong disabled:opacity-40"
							title="Ctrl+S"
						>
							{saving ? "保存中…" : "保存"}
						</button>
					</>
				)}
				<button type="button" onClick={() => insertIntoPrompt(path)} className="flex h-8 items-center rounded-full px-3 text-primary hover:bg-primary-soft">
					引用
				</button>
				<button
					type="button"
					onClick={() =>
						void navigator.clipboard.writeText(file?.absolutePath ?? path).then(() => pushNotice("info", "已复制路径"))
					}
					className="flex h-8 items-center rounded-full px-3 text-muted hover:bg-panel-2 hover:text-fg"
				>
					复制路径
				</button>
				<button type="button" onClick={() => void close()} title="关闭（Esc）" className="flex size-7 items-center justify-center rounded-full text-muted hover:bg-panel-2 hover:text-fg">
					<Icon name="x" className="size-3.5" />
				</button>
			</div>

			{conflict && (
				<div className="flex items-center gap-3 border-b border-warn/40 bg-warn-soft px-3 py-1.5 text-xs">
					<span className="flex-1">文件在你打开之后已被修改（可能是 AI 或其他程序）。保存会被拒绝，以免覆盖对方的改动。</span>
					<button
						type="button"
						onClick={async () => {
							if (dirty && !(await askConfirm({ title: "重新加载", message: "重新加载会丢弃你未保存的修改，继续？", confirmLabel: "重新加载", danger: true }))) return;
							setEditing(false);
							void load();
						}}
						className="rounded border border-warn/50 px-2 py-0.5 hover:bg-warn/10"
					>
						重新加载
					</button>
					{dirty && (
						<button
							type="button"
							onClick={() => void navigator.clipboard.writeText(draft).then(() => pushNotice("info", "已复制你的版本"))}
							className="rounded px-2 py-0.5 text-muted hover:text-fg"
						>
							复制我的版本
						</button>
					)}
				</div>
			)}

			<div className="min-h-0 flex-1 overflow-hidden">
				{raster && tab === "content" && cwd && <RasterArtifactPreview cwd={cwd} path={path} revision={filesVersion} />}
				{!raster && error && <div className="p-4 text-err">{error}</div>}
				{!raster && !file && !error && <div className="term p-4 text-muted">读取中…</div>}
				{file && tab === "content" && (
					<div className="flex h-full flex-col">
						{file.binary ? (
							<div className="term p-4 text-muted">二进制文件，不显示内容。</div>
						) : canFormat && mode === "preview" && !editing ? csv ? <CsvArtifactPreview text={draft} /> : (
							<div className="min-h-0 flex-1 overflow-auto">
								<Suspense fallback={<div className="term p-4 text-muted">正在渲染 Markdown…</div>}>
									<MarkdownDocument
										text={draft}
										loadImage={loadMarkdownImage}
										onOpenLink={openMarkdownLink}
									/>
								</Suspense>
							</div>
						) : (
							<div className="min-h-0 flex-1">
								<Suspense fallback={<div className="term p-4 text-muted">加载编辑器…</div>}>
									<CodeEditor
										path={path}
										value={draft}
										revision={revision}
										editable={editing}
										onChange={setDraft}
										onSave={() => void save()}
									/>
								</Suspense>
							</div>
						)}
						{file.truncated && (
							<div className="term border-t border-border p-2 text-xs text-warn">文件较大，只显示前 512 KB，不能在此编辑{csv ? "或查看表格预览" : ""}。</div>
						)}
					</div>
				)}
				{tab === "changes" && (
					<div className="term h-full space-y-3 overflow-auto p-4 text-[12.5px] leading-5">
						{changes.map((c, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: 修改按时间排列
							<div key={i}>
								<div className="mb-1 text-muted">
									第 {i + 1} 次 · {c.tool}
									{c.created ? "（新建）" : ""}
								</div>
								{c.diff ? <DiffBlock diff={c.diff} /> : <div className="text-muted">没有 diff 记录</div>}
							</div>
						))}
					</div>
				)}
			</div>
		</div>
	);
}

function normalizeEol(text: string): string {
	return text.replace(/\r\n?/g, "\n");
}

function isMarkdownPath(path: string): boolean {
	return /\.(?:md|markdown)$/i.test(path);
}
