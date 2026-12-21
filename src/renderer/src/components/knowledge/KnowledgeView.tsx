import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KnowledgeDoc, KnowledgeDocSummary, KnowledgeSearchItem } from "@shared/knowledge";
import { api, errorText } from "../../api/client";
import { projectName, useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Icon } from "../Icon";
import { PageHeading, WorkbenchEmpty } from "../PageHeading";
import { askText } from "../PromptDialog";
import { Button, Input } from "../ui";
import "./knowledge.css";

function formatTime(time: number): string {
	return new Date(time).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** 项目本地知识库：管理 `.flowork/knowledge/*.md`，可引用到输入框供 AI 读取。 */
export function KnowledgeView() {
	const projectId = useApp((s) => s.activeProjectId);
	const project = useApp((s) => s.projects.projects.find((item) => item.id === s.activeProjectId));
	const pushNotice = useApp((s) => s.pushNotice);
	const insertIntoPrompt = useApp((s) => s.insertIntoPrompt);
	const localProject = !!project && !project.hostId && !project.missing;
	const [docs, setDocs] = useState<KnowledgeDocSummary[]>([]);
	const [searchItems, setSearchItems] = useState<KnowledgeSearchItem[] | null>(null);
	const searchSeq = useRef(0);
	const [selected, setSelected] = useState<string | null>(null);
	const [doc, setDoc] = useState<KnowledgeDoc | null>(null);
	const [draft, setDraft] = useState("");
	const [query, setQuery] = useState("");
	const [loading, setLoading] = useState(false);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState("");
	const loadSeq = useRef(0);
	const docSeq = useRef(0);

	const loadList = useCallback(async (preferred?: string | null) => {
		if (!projectId || !localProject) { setDocs([]); return; }
		const seq = ++loadSeq.current;
		try {
			const list = await api.knowledge.list(projectId);
			if (seq !== loadSeq.current) return;
			setDocs(list);
			setSelected((current) => {
				const next = preferred !== undefined ? preferred : (current && list.some((d) => d.name === current) ? current : list[0]?.name ?? null);
				return next;
			});
			setError("");
		} catch (cause) { if (seq === loadSeq.current) setError(errorText(cause)); }
	}, [localProject, projectId]);

	const openDoc = useCallback(async (name: string | null) => {
		setSelected(name);
		const seq = ++docSeq.current;
		if (!projectId || !name) { setDoc(null); setDraft(""); return; }
		setLoading(true);
		try {
			const next = await api.knowledge.read(projectId, name);
			if (seq !== docSeq.current) return;
			setDoc(next);
			setDraft(next.content);
			setError("");
		} catch (cause) {
			if (seq === docSeq.current) { setDoc(null); setError(errorText(cause)); }
		} finally { if (seq === docSeq.current) setLoading(false); }
	}, [projectId]);

	useEffect(() => {
		setDoc(null); setDraft(""); setSelected(null);
		void loadList(undefined);
	}, [loadList]);

	useEffect(() => {
		if (selected && selected !== doc?.name) void openDoc(selected);
		if (!selected && doc) { setDoc(null); setDraft(""); }
		// doc?.name 只用于判断是否已加载同一篇，避免保存后重复读取
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [selected, openDoc]);

	const dirty = !!doc && draft !== doc.content;
	const confirmDiscard = async (): Promise<boolean> => !dirty || await askConfirm({ title: "放弃未保存的修改？", message: `「${doc?.name}」有尚未保存的修改，继续操作会丢失这些修改。`, confirmLabel: "放弃修改", danger: true });
	const choose = async (name: string) => {
		if (name === selected || busy) return;
		if (!(await confirmDiscard())) return;
		setSelected(name);
	};

	const create = async () => {
		if (!projectId || busy) return;
		if (!(await confirmDiscard())) return;
		const raw = await askText({ title: "新建知识文档", placeholder: "例如：前端开发规范、接口说明、项目术语" });
		if (!raw?.trim()) return;
		setBusy("create");
		setError("");
		try {
			const name = raw.trim().replace(/\.md$/i, "").trim();
			const created = await api.knowledge.create(projectId, name, `# ${name}\n\n`);
			await loadList(created.name);
			setDoc(created);
			setDraft(created.content);
			setSelected(created.name);
			pushNotice("info", `已创建知识文档「${created.name}」。`);
		} catch (cause) { setError(errorText(cause)); }
		finally { setBusy(null); }
	};

	const save = async () => {
		if (!projectId || !doc || !dirty || busy) return;
		setBusy("save");
		setError("");
		try {
			const saved = await api.knowledge.save(projectId, doc.name, draft);
			setDoc(saved);
			setDraft(saved.content);
			await loadList(saved.name);
			pushNotice("info", `已保存「${saved.name}」。`);
		} catch (cause) { setError(errorText(cause)); }
		finally { setBusy(null); }
	};

	const remove = async () => {
		if (!projectId || !doc || busy) return;
		if (!(await askConfirm({ title: "删除知识文档？", message: `将删除「${doc.name}」及其在 .flowork/knowledge/ 下的 Markdown 文件，无法撤销。`, confirmLabel: "删除文档", danger: true }))) return;
		setBusy("remove");
		try {
			await api.knowledge.remove(projectId, doc.name);
			setDoc(null); setDraft("");
			await loadList(null);
			pushNotice("info", `已删除「${doc.name}」。`);
		} catch (cause) { setError(errorText(cause)); }
		finally { setBusy(null); }
	};

	useEffect(() => {
		const q = query.trim();
		const seq = ++searchSeq.current;
		if (!projectId || !localProject || !q) { setSearchItems(null); return; }
		const timer = setTimeout(() => {
			api.knowledge.search(projectId, q).then((result) => { if (seq === searchSeq.current) setSearchItems(result.items); }, (cause: unknown) => { if (seq === searchSeq.current) { setSearchItems([]); setError(errorText(cause)); } });
		}, 180);
		return () => clearTimeout(timer);
	}, [docs, localProject, projectId, query]);

	const visible = useMemo(() => query.trim() ? (searchItems ?? []) : docs, [docs, query, searchItems]);

	if (!projectId || !project) return <WorkbenchEmpty icon="book-open" title="先打开一个项目" detail="知识库按项目保存为 Markdown 文件，供你和 AI 在会话中引用。" />;
	if (!localProject) return <WorkbenchEmpty icon="book-open" title="知识库仅支持本地项目" detail="SSH 远程项目暂不支持本地知识库。" />;

	return (
		<div className="fw-knowledge-view flex min-h-0 flex-1 flex-col">
			<PageHeading icon="book-open" title="本地知识库" detail={<p>{projectName(project)} · <code>.flowork/knowledge/*.md</code> · 引用到输入框后 AI 可按需读取</p>}
				actions={<Button variant="primary" size="sm" disabled={!!busy} onClick={() => void create()}><Icon name="plus" className="size-3.5" />新建文档</Button>} />
			{error && <div role="alert" className="fw-knowledge-error">{error}</div>}
			<div className="fw-knowledge-body">
				<aside className="fw-knowledge-sidebar" aria-label="知识文档列表">
					<div className="fw-knowledge-search"><Icon name="search" className="size-3.5 shrink-0" /><Input aria-label="搜索知识文档" placeholder="全文搜索名称与内容" value={query} onChange={(e) => setQuery(e.target.value)} />{query.trim() && <span className="shrink-0 text-[10px] text-faint">{searchItems ? `${searchItems.length} 篇` : "…"}</span>}</div>
					<div className="fw-knowledge-list">
						{visible.map((item) => <button key={item.name} type="button" aria-pressed={item.name === selected} onClick={() => void choose(item.name)} title={item.name}>
							<span className="fw-knowledge-doc-icon"><Icon name="file-code" className="size-3.5" /></span>
							<span className="min-w-0 flex-1"><strong>{item.name}</strong><small>{item.excerpt || "空白文档"}</small><em>{formatTime(item.updatedAt)} · {Math.max(1, Math.round(item.size / 1024))} KB</em></span>
						</button>)}
						{visible.length === 0 && <p className="fw-knowledge-empty">{docs.length === 0 ? "还没有知识文档。新建一篇规范、说明或术语表，之后在会话输入框中引用路径即可。" : "没有匹配的文档。"}</p>}
					</div>
				</aside>
				<main className="fw-knowledge-editor">
					{loading ? <div className="fw-knowledge-placeholder">正在读取文档…</div> : doc ? <>
						<header className="fw-knowledge-editor-head">
							<div className="min-w-0"><h2>{doc.name}{dirty && <span className="fw-knowledge-dirty">未保存</span>}</h2><p title={doc.path}>{doc.path} · 更新于 {formatTime(doc.updatedAt)}</p></div>
							<div className="fw-knowledge-editor-actions">
								<Button size="sm" onClick={() => insertIntoPrompt(doc.path)} title="把知识库路径填入会话输入框"><Icon name="at-sign" className="size-3.5" />引用到输入框</Button>
								<Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void remove()} title="删除文档"><Icon name="trash-2" className="size-3.5" /></Button>
							</div>
						</header>
						<textarea className="fw-knowledge-textarea" aria-label="知识文档内容" value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck={false} placeholder="在这里记录项目规范、接口说明、术语、决策或常用操作步骤…" onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); } }} />
						<footer className="fw-knowledge-editor-foot">
							<span>{draft.length.toLocaleString()} 字符 · 保存为 Markdown；AI 不会自动加载整个知识库，只有引用或读取时才消耗上下文。</span>
							<div><Button size="sm" variant="ghost" disabled={!dirty || !!busy} onClick={() => setDraft(doc.content)}>还原</Button><Button size="sm" variant="primary" disabled={!dirty || !!busy} onClick={() => void save()}><Icon name="check" className="size-3.5" />{busy === "save" ? "保存中…" : "保存"}</Button></div>
						</footer>
					</> : <div className="fw-knowledge-placeholder"><Icon name="book-open" className="size-6" /><strong>{docs.length ? "选择一篇知识文档" : "还没有知识文档"}</strong><p>创建本地 Markdown 文档，记录项目约定、接口说明和常用命令。点击「引用到输入框」可把路径交给 AI 按需读取。</p></div>}
				</main>
			</div>
		</div>
	);
}
