import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { type FilePreview, WRITE_CONFLICT_PREFIX } from "@shared/protocol";
import { api, errorText } from "../../api/client";
import { askConfirm } from "../ConfirmDialog";
import { Button } from "../ui";

const CodeEditor = lazy(() => import("./CodeEditor"));
const normalize = (text: string) => text.replace(/\r\n/g, "\n");

/** Dedicated pages don't mount the session preview. Reuse its editor and SSH Shell APIs without touching session state. */
export function ServerFileEditor({ hostId, path, onClose }: { hostId: string; path: string; onClose: () => void }) {
	const [file, setFile] = useState<FilePreview | null>(null);
	const [draft, setDraft] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [conflict, setConflict] = useState(false);
	const [editing, setEditing] = useState(false);
	const [saving, setSaving] = useState(false);
	const [revision, setRevision] = useState(0);
	const version = useRef(0);
	const closeButton = useRef<HTMLButtonElement>(null);

	const load = useCallback(async () => {
		const request = ++version.current;
		setFile(null);
		setError(null);
		setConflict(false);
		setEditing(false);
		try {
			const next = await api.server.read(hostId, path);
			if (request !== version.current) return;
			setFile(next);
			setDraft(normalize(next.text));
			setRevision((r) => r + 1);
		} catch (e) {
			if (request === version.current) setError(errorText(e));
		}
	}, [hostId, path]);

	useEffect(() => {
		void load();
		return () => { version.current++; };
	}, [load]);

	useEffect(() => {
		closeButton.current?.focus();
	}, []);

	const dirty = file !== null && editing && draft !== normalize(file.text);
	const canEdit = file !== null && !file.binary && !file.truncated;
	const mayDiscard = () => !dirty || askConfirm({ title: "放弃修改？", message: "未保存的修改将丢失。", confirmLabel: "放弃修改", danger: true });
	const close = async () => {
		const request = version.current;
		if (!saving && await mayDiscard() && request === version.current) onClose();
	};
	const reload = async () => {
		const request = version.current;
		if (!saving && await mayDiscard() && request === version.current) void load();
	};
	const save = async () => {
		if (!file || !dirty || saving || conflict) return;
		const request = version.current;
		setSaving(true);
		setError(null);
		try {
			const content = file.text.includes("\r\n") ? draft.replace(/\n/g, "\r\n") : draft;
			const next = await api.server.write(hostId, path, content, file.mtime);
			if (request !== version.current) return;
			setFile(next);
			setDraft(normalize(next.text));
			setRevision((r) => r + 1);
			setEditing(false);
		} catch (e) {
			if (request !== version.current) return;
			const message = errorText(e);
			if (message.startsWith(WRITE_CONFLICT_PREFIX)) setConflict(true);
			else setError(`保存失败：${message}`);
		} finally {
			if (request === version.current) setSaving(false);
		}
	};

	return (
		<section aria-label="远程文件预览与编辑" className="absolute inset-0 z-50 flex min-w-0 flex-col bg-term" onKeyDown={(e) => {
			if (e.key === "Escape" && !editing && !e.defaultPrevented) { e.stopPropagation(); void close(); }
		}}>
			<header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-term-bar px-3 py-2 text-[12.5px]">
				<span className="min-w-0 flex-1 truncate font-mono" title={path}>{dirty && <span className="mr-1 text-primary">●</span>}{path}</span>
				{canEdit && !editing && <Button size="sm" onClick={() => setEditing(true)}>编辑</Button>}
				{editing && <Button size="sm" variant="primary" disabled={!dirty || saving || conflict} onClick={() => void save()}>{saving ? "保存中…" : "保存"}</Button>}
				<button ref={closeButton} type="button" disabled={saving} onClick={() => void close()} className="rounded-full px-3 py-1.5 text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-40">关闭预览</button>
			</header>
			{conflict && <div role="alert" className="flex items-center gap-2 border-b border-warn/40 bg-warn-soft px-3 py-2 text-[12px]">
				<span className="flex-1">远程文件已被修改，未覆盖远程版本。请先保留你的修改，再重新读取。</span>
				<Button size="sm" onClick={() => void reload()}>重新读取</Button>
			</div>}
			{error && <div role="alert" className="flex items-center gap-2 break-words px-3 py-2 text-[12px] text-err">
				<span className="min-w-0 flex-1">{error}</span>
				{!file && <Button size="sm" onClick={() => void reload()}>重试</Button>}
			</div>}
			{!file && !error && <p role="status" className="p-3 text-[12px] text-muted">读取中…</p>}
			{file?.truncated && <p className="px-3 py-2 text-[12px] text-muted">文件内容已截断，不能编辑。</p>}
			{file?.binary && <p className="p-3 text-[12px] text-muted">二进制文件，不显示内容。</p>}
			{file && !file.binary && <div className="min-h-0 flex-1">
				<Suspense fallback={<p className="p-3 text-[12px] text-muted">正在加载编辑器…</p>}>
					<CodeEditor path={path} value={draft} editable={editing && !saving} revision={revision} onChange={setDraft} onSave={() => void save()} />
				</Suspense>
			</div>}
		</section>
	);
}
