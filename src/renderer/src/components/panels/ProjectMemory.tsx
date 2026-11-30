import { useEffect, useRef, useState } from "react";
import { MAX_PROJECT_MEMORY_CHARS, type ProjectMemory as Memory } from "@shared/project-memory";
import { api, errorText } from "../../api/client";
import { useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Button } from "../ui";

/** 切换项目/面板时保留未保存草稿；退出应用不持久化未经确认的内容。 */
const drafts = new Map<string, { base: Memory; content: string }>();

export function ProjectMemory() {
	const project = useApp((s) => s.projects.projects.find((p) => p.id === s.activeProjectId));
	if (!project || project.hostId) return <p className="p-4 text-sm text-muted">项目记忆首版仅支持本地项目。</p>;
	return <MemoryEditor key={project.path} root={project.path} />;
}

function MemoryEditor({ root }: { root: string }) {
	const draft = drafts.get(root);
	const [base, setBase] = useState<Memory | null>(draft?.base ?? null);
	const [content, setContent] = useState(draft?.content ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [changed, setChanged] = useState(false);
	const alive = useRef(true);
	const dirty = base !== null && content !== base.content;
	const dirtyRef = useRef(dirty);
	dirtyRef.current = dirty;

	useEffect(() => {
		alive.current = true;
		const load = async () => {
			try {
				const memory = await api.memory.get(root);
				if (!alive.current) return;
				if (dirtyRef.current) { setChanged(true); return; }
				setBase(memory); setContent(memory.content); setError("");
			} catch (e) { if (alive.current) setError(errorText(e)); }
		};
		void load();
		const unsubscribe = api.onPush((push) => {
			if (push.type === "session_event" && push.event.type === "tool_execution_end" && push.event.toolName === "propose_project_memory") void load();
		});
		return () => { alive.current = false; unsubscribe(); };
	}, [root]);

	function edit(value: string) {
		setContent(value);
		if (base && value !== base.content) drafts.set(root, { base, content: value });
		else drafts.delete(root);
	}

	async function reload() {
		if (dirty && !await askConfirm({ title: "重新加载项目记忆", message: "将放弃此项目尚未保存的草稿，读取最新记忆。", confirmLabel: "放弃草稿并加载", danger: true })) return;
		if (!alive.current) return;
		setBusy(true);
		try {
			const memory = await api.memory.get(root);
			if (!alive.current) return;
			drafts.delete(root); setBase(memory); setContent(memory.content); setChanged(false); setError("");
		} catch (e) { if (alive.current) setError(errorText(e)); }
		finally { if (alive.current) setBusy(false); }
	}

	async function save(clear = false) {
		if (!base) return;
		const next = clear ? "" : content;
		setBusy(true);
		try {
			if (!await askConfirm({ title: clear ? "清空项目记忆？" : "保存项目记忆？", message: clear
				? "将清空本项目已保存的记忆及当前草稿。其他项目与历史聊天不受影响；已发送给模型的内容无法撤回。"
				: "保存后，本项目的会话会自动将这份记忆发送给所选模型。请勿包含密码、API Key 等敏感信息。", confirmLabel: clear ? "清空记忆" : "保存记忆", danger: clear })) return;
			if (!alive.current) return;
			const memory = await api.memory.save(root, next, base.revision);
			drafts.delete(root);
			if (!alive.current) return;
			setBase(memory); setContent(memory.content); setChanged(false); setError("");
			useApp.getState().pushNotice("info", clear ? "项目记忆已清空" : "项目记忆已保存");
		} catch (e) { if (alive.current) setError(errorText(e)); }
		finally { if (alive.current) setBusy(false); }
	}

	return <section className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3" aria-label="项目记忆编辑器">
		<p className="text-xs leading-relaxed text-muted">跨会话保留项目约定、关键决策和常用命令。仅保存在本机，后续模型请求自动加载；AI 更新必须经你审核。</p>
		<p className="truncate text-xs text-faint" title={root}>{root}</p>
		{base?.updatedAt && <p className="text-xs text-faint">更新于 {new Date(base.updatedAt).toLocaleString()}</p>}
		{changed && <p className="text-xs text-warn" role="status">记忆可能已更新。你的草稿仍保留，请重新加载并核对后再保存。</p>}
		{error && <p className="break-words text-xs text-error" role="alert">{error}</p>}
		<label htmlFor="project-memory-content" className="text-xs font-medium">记忆内容（Markdown）{dirty ? " · 未保存" : ""}</label>
		<textarea id="project-memory-content" value={content} onChange={(e) => edit(e.target.value)} disabled={!base || busy} maxLength={MAX_PROJECT_MEMORY_CHARS}
			placeholder={"# 项目概况\n\n# 开发约定\n\n# 关键决策\n\n# 常用命令"}
			className="min-h-64 flex-1 resize-y rounded-lg border border-border bg-surface p-3 font-mono text-xs leading-relaxed text-fg outline-none focus:border-primary disabled:opacity-50" />
		<p className="text-xs text-faint">{content.length.toLocaleString()} / {MAX_PROJECT_MEMORY_CHARS.toLocaleString()} 字符 · 不要存放密钥或凭据</p>
		<div className="flex flex-wrap gap-2">
			<Button variant="primary" disabled={!base || !dirty || busy} onClick={() => void save()}>保存记忆</Button>
			<Button disabled={busy} onClick={() => void reload()}>重新加载</Button>
			<Button variant="danger" disabled={!base || (!base.content && !content) || busy} onClick={() => void save(true)}>清空</Button>
		</div>
	</section>;
}
