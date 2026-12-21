import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentDefinition, AgentInput, AgentScopeSource } from "@shared/agents";
import { api, errorText } from "../../api/client";
import { projectName, useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Icon } from "../Icon";
import { PageHeading, WorkbenchEmpty } from "../PageHeading";
import { Button, Input } from "../ui";
import "./agents.css";

interface Draft extends AgentInput {
	source: AgentScopeSource;
	id?: string;
}
const EMPTY: AgentInput = { name: "", description: "", tools: [], model: "", systemPrompt: "" };

function draftOf(agent: AgentDefinition): Draft {
	return { source: agent.source, id: agent.id, name: agent.name, description: agent.description, tools: agent.tools ?? [], model: agent.model ?? "", systemPrompt: agent.systemPrompt };
}
function sameInput(a: AgentInput, b: AgentInput): boolean {
	return a.name.trim() === b.name.trim() && a.description.trim() === b.description.trim() && a.systemPrompt.trim() === b.systemPrompt.trim()
		&& (a.model ?? "").trim() === (b.model ?? "").trim() && (a.tools ?? []).join(",") === (b.tools ?? []).join(",");
}

/** 智能体中心：可视化创建、编辑、删除子代理定义。 */
export function AgentCenterView() {
	const projectId = useApp((s) => s.activeProjectId);
	const project = useApp((s) => s.projects.projects.find((item) => item.id === s.activeProjectId));
	const info = useApp((s) => s.info);
	const pushNotice = useApp((s) => s.pushNotice);
	const localProject = !!project && !project.hostId && !project.missing;
	const [scope, setScope] = useState<AgentScopeSource>("user");
	const [agents, setAgents] = useState<AgentDefinition[]>([]);
	const [draft, setDraft] = useState<Draft | null>(null);
	const [original, setOriginal] = useState<AgentInput>(EMPTY);
	const [status, setStatus] = useState<"idle" | "loading" | "saving">("loading");
	const [error, setError] = useState("");
	const seq = useRef(0);

	const load = useCallback(async (preferred?: { source: AgentScopeSource; id: string } | null) => {
		const order = ++seq.current;
		setError("");
		try {
			const list = await api.agents.list(localProject ? projectId ?? undefined : undefined);
			if (order !== seq.current) return;
			setAgents(list);
			const next = preferred ? list.find((item) => item.source === preferred.source && item.id === preferred.id) : list.find((item) => item.source === scope) ?? list[0];
			if (next) { setDraft(draftOf(next)); setOriginal(next); }
			else setDraft(null);
		} catch (cause) {
			if (order === seq.current) setError(errorText(cause));
		} finally { if (order === seq.current) setStatus("idle"); }
	}, [localProject, projectId, scope]);

	useEffect(() => { setStatus("loading"); void load(); }, [load]);

	const visible = useMemo(() => agents.filter((item) => item.source === scope), [agents, scope]);
	const dirty = !!draft && !sameInput(draft, original);
	const discard = async (): Promise<boolean> => !dirty || await askConfirm({ title: "放弃未保存的智能体修改？", message: "当前编辑器有尚未保存的修改，继续操作会丢失这些修改。", confirmLabel: "放弃修改", danger: true });
	const choose = async (agent: AgentDefinition) => {
		if (!(await discard())) return;
		setDraft(draftOf(agent));
		setOriginal(agent);
		setError("");
	};
	const switchScope = async (next: AgentScopeSource) => {
		if (next === scope || !(await discard())) return;
		setScope(next);
		setDraft(null);
		setOriginal(EMPTY);
		setError("");
		setStatus("loading");
		seq.current++;
		try {
			const list = await api.agents.list(localProject ? projectId ?? undefined : undefined);
			setAgents(list);
			const first = list.find((item) => item.source === next);
			if (first) { setDraft(draftOf(first)); setOriginal(first); }
		} catch (cause) { setError(errorText(cause)); }
		finally { setStatus("idle"); }
	};
	const createNew = async () => {
		if (scope === "project" && !localProject) return;
		if (!(await discard())) return;
		setDraft({ ...EMPTY, source: scope, tools: [] });
		setOriginal(EMPTY);
		setError("");
	};
	const update = (patch: Partial<Draft>) => setDraft((current) => current ? { ...current, ...patch } : current);
	const save = async () => {
		if (!draft || !dirty || status === "saving") return;
		if (!draft.name.trim() || !draft.description.trim() || !draft.systemPrompt.trim()) { setError("名称、描述和系统提示词都不能为空。"); return; }
		setStatus("saving");
		setError("");
		try {
			const input: AgentInput = { name: draft.name.trim(), description: draft.description.trim(), tools: draft.tools?.length ? draft.tools : undefined, model: draft.model?.trim() || undefined, systemPrompt: draft.systemPrompt };
			const saved = draft.id
				? await api.agents.update(localProject ? projectId ?? undefined : undefined, draft.source, draft.id, input)
				: await api.agents.create(localProject ? projectId ?? undefined : undefined, draft.source, input);
			await load({ source: saved.source, id: saved.id });
			pushNotice("info", `已保存智能体「${saved.name}」；新建或切换会话后可用于子代理调用。`);
		} catch (cause) { setError(errorText(cause)); }
		finally { setStatus("idle"); }
	};
	const remove = async () => {
		if (!draft?.id || status === "saving") return;
		if (!(await askConfirm({ title: "删除智能体？", message: `将删除「${draft.name}」的定义文件（${draft.source === "user" ? "用户级" : "当前项目"}），之后无法通过子代理调用。`, confirmLabel: "删除智能体", danger: true }))) return;
		setStatus("saving");
		setError("");
		try {
			await api.agents.remove(localProject ? projectId ?? undefined : undefined, draft.source, draft.id);
			pushNotice("info", `已删除智能体「${draft.name}」。`);
			setDraft(null); setOriginal(EMPTY);
			await load(null);
		} catch (cause) { setError(errorText(cause)); }
		finally { setStatus("idle"); }
	};
	const copyExample = async () => {
		const example = `请使用 ${draft?.name.trim() || "reviewer"} 子代理处理以下任务：`;
		try { await navigator.clipboard.writeText(example); pushNotice("info", "已复制调用示例"); }
		catch { pushNotice("warning", "复制失败，请手动选择示例文本"); }
	};
	const userPath = info?.agentDir ? `${info.agentDir.replace(/[\\/]+$/, "")}/agents` : "~/.flowork/agent/agents";

	if (status === "loading" && !agents.length && !draft) return <div className="fw-agents-loading"><Icon name="bot" className="size-5" />正在加载智能体…</div>;

	return (
		<div className="fw-agents-view flex min-h-0 flex-1 flex-col">
			<PageHeading icon="bot" title="智能体中心" detail={<p>可视化定义子代理角色、工具与系统提示词；保存为 Markdown 文件，不创建额外会话。</p>}
				actions={<Button variant="primary" size="sm" disabled={status === "saving"} onClick={() => void createNew()}><Icon name="plus" className="size-3.5" />新建智能体</Button>} />
			{error && <div role="alert" className="fw-agents-error">{error}</div>}
			<div className="fw-agents-body">
				<aside className="fw-agents-sidebar">
					<div className="fw-agents-scope" role="tablist" aria-label="智能体范围">
						<button type="button" role="tab" aria-selected={scope === "user"} onClick={() => void switchScope("user")}>用户级 <span>{agents.filter((a) => a.source === "user").length}</span></button>
						<button type="button" role="tab" aria-selected={scope === "project"} disabled={!localProject} title={localProject ? undefined : "先打开本地项目"} onClick={() => void switchScope("project")}>当前项目 <span>{agents.filter((a) => a.source === "project").length}</span></button>
					</div>
					<p className="fw-agents-path" title={scope === "user" ? userPath : project?.path}>{scope === "user" ? `用户级 · ${userPath}` : localProject ? "项目级 · .pi/agents" : "项目级需要先打开本地项目"}</p>
					<div className="fw-agents-list" aria-label="智能体列表">
						{visible.map((agent) => <button key={agent.id} type="button" aria-pressed={draft?.source === agent.source && draft?.id === agent.id} onClick={() => void choose(agent)} title={agent.description}>
							<span className="fw-agents-avatar"><Icon name="bot" className="size-4" /></span>
							<span className="min-w-0 flex-1"><strong>{agent.name}</strong><small>{agent.description}</small><em>{(agent.tools?.length ? agent.tools.join(" · ") : "默认工具") + (agent.model ? ` · ${agent.model}` : " · 继承模型")}</em></span>
						</button>)}
						{visible.length === 0 && <p className="fw-agents-empty-note">还没有{scope === "user" ? "用户级" : "项目级"}智能体。点击右上角「新建智能体」创建角色，例如代码审查员、前端工程师或发布管理员。</p>}
					</div>
				</aside>
				<main className="fw-agents-editor">
					{draft ? <>
						<header className="fw-agents-editor-head">
							<div className="min-w-0"><h2>{draft.id ? "编辑智能体" : "新建智能体"}{dirty && <span className="fw-agents-dirty">未保存</span>}</h2><p>{draft.id ? `${draft.source === "user" ? "用户级" : "项目级"} · ${draft.id}.md` : "创建后可在本地会话中通过 subagent 委派任务。"}</p></div>
							{draft.id && <Button size="sm" variant="ghost" disabled={status === "saving"} onClick={() => void remove()} title="删除智能体"><Icon name="trash-2" className="size-3.5" />删除</Button>}
						</header>
						<div className="fw-agents-form">
							<div className="fw-agents-row">
								<label><span>名称</span><Input aria-label="智能体名称" value={draft.name} onChange={(event) => update({ name: event.target.value })} placeholder="例如 reviewer（用于子代理调用）" disabled={status === "saving"} /></label>
								<label><span>模型（可选）</span><Input aria-label="智能体模型" value={draft.model ?? ""} onChange={(event) => update({ model: event.target.value })} placeholder="留空则继承父会话模型，例如 provider/model" disabled={status === "saving"} /></label>
							</div>
							<label><span>描述</span><Input aria-label="智能体描述" value={draft.description} onChange={(event) => update({ description: event.target.value })} placeholder="一句话说明这个角色擅长做什么" disabled={status === "saving"} /></label>
							<label><span>工具（可选，逗号分隔）</span><Input aria-label="智能体工具" value={(draft.tools ?? []).join(", ")} onChange={(event) => update({ tools: event.target.value.split(/[,，\s]+/).map((tool) => tool.trim()).filter(Boolean) })} placeholder="例如 read, grep, find, ls；留空使用默认工具" disabled={status === "saving"} /></label>
							<label className="fw-agents-prompt"><span>系统提示词</span><textarea aria-label="系统提示词" value={draft.systemPrompt} onChange={(event) => update({ systemPrompt: event.target.value })} placeholder="描述角色、工作边界、输出格式和审查要求…" spellCheck={false} disabled={status === "saving"} /></label>
							<div className="fw-agents-example"><div><strong>调用示例</strong><code>请使用 {draft.name.trim() || "reviewer"} 子代理处理以下任务：</code></div><Button size="sm" variant="ghost" onClick={() => void copyExample()}>复制示例</Button></div>
							<p className="fw-agents-note">子代理拥有独立上下文，内部工具按原有规则执行；连接类操作仍会请求确认。修改定义后，新建或切换会话即可使用。计划模式与 SSH 运维会话不启用子代理。</p>
						</div>
						<footer className="fw-agents-editor-foot"><span>{draft.source === "project" ? "将写入项目 .pi/agents/" : `将写入 ${userPath}`}</span><div><Button size="sm" variant="ghost" disabled={!dirty || status === "saving"} onClick={() => { if (draft.id) setDraft(draftOf(agents.find((a) => a.source === draft.source && a.id === draft.id) ?? { ...EMPTY, id: draft.id, source: draft.source, path: "", updatedAt: 0 })); else { setDraft({ ...EMPTY, source: draft.source, tools: [] }); } setError(""); }}>还原</Button><Button size="sm" variant="primary" disabled={!dirty || status === "saving"} onClick={() => void save()}><Icon name="check" className="size-3.5" />{status === "saving" ? "保存中…" : "保存智能体"}</Button></div></footer>
					</> : <div className="fw-agents-placeholder"><Icon name="bot" className="size-6" /><strong>选择或新建一个智能体</strong><p>智能体定义保存在 Markdown 文件中，可以直接编辑角色提示词和可用工具。已有子代理仍可按原方式在会话中调用。</p></div>}
				</main>
			</div>
		</div>
	);
}
