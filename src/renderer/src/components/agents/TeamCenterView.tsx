import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentDefinition, AgentTeam, AgentTeamMember } from "@shared/agents";
import { api, errorText } from "../../api/client";
import { useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Icon } from "../Icon";
import { PageHeading } from "../PageHeading";
import { Button, Input } from "../ui";
import "./agents.css";

interface TeamDraft { id?: string; name: string; description: string; members: AgentTeamMember[] }
const EMPTY: TeamDraft = { name: "", description: "", members: [] };

function draftOf(team: AgentTeam): TeamDraft {
	return { id: team.id, name: team.name, description: team.description, members: team.members.map((member) => ({ ...member })) };
}
function sameDraft(a: TeamDraft, b: TeamDraft): boolean {
	return a.name.trim() === b.name.trim() && a.description.trim() === b.description.trim() && JSON.stringify(a.members) === JSON.stringify(b.members);
}

/** 智能体团队：组合多个代理定义，会话中由 subagent 的 team 模式并行运行。 */
export function TeamCenterView() {
	const projectId = useApp((s) => s.activeProjectId);
	const project = useApp((s) => s.projects.projects.find((item) => item.id === s.activeProjectId));
	const pushNotice = useApp((s) => s.pushNotice);
	const localProject = !!project && !project.hostId && !project.missing;
	const [teams, setTeams] = useState<AgentTeam[]>([]);
	const [agents, setAgents] = useState<AgentDefinition[]>([]);
	const [draft, setDraft] = useState<TeamDraft>(EMPTY);
	const [original, setOriginal] = useState<TeamDraft>(EMPTY);
	const originalRef = useRef<TeamDraft>(EMPTY);
	const [status, setStatus] = useState<"idle" | "loading" | "saving">("loading");
	const [error, setError] = useState("");
	const seq = useRef(0);

	const setBaseline = (next: TeamDraft) => { originalRef.current = next; setOriginal(next); };
	const load = useCallback(async (preferredId?: string) => {
		const order = ++seq.current;
		setError("");
		try {
			const [nextTeams, nextAgents] = await Promise.all([api.teams.list(), api.agents.list(localProject ? projectId ?? undefined : undefined)]);
			if (order !== seq.current) return;
			setTeams(nextTeams);
			setAgents(nextAgents);
			setDraft((current) => {
				const target = preferredId ? nextTeams.find((team) => team.id === preferredId) : (current.id ? nextTeams.find((team) => team.id === current.id) : undefined) ?? nextTeams[0];
				if (current.id && !preferredId && target && !sameDraft(current, originalRef.current)) return current;
				if (target) { const next = draftOf(target); originalRef.current = next; setOriginal(next); return next; }
				if (current.id) { originalRef.current = EMPTY; setOriginal(EMPTY); return EMPTY; }
				return current;
			});
		} catch (cause) { if (order === seq.current) setError(errorText(cause)); }
		finally { if (order === seq.current) setStatus("idle"); }
	}, [localProject, projectId]);

	useEffect(() => { void load(); }, [load]);
	const dirty = !sameDraft(draft, original);
	const discard = async (): Promise<boolean> => !dirty || await askConfirm({ title: "放弃未保存的团队修改？", message: "当前团队有尚未保存的修改，继续操作会丢失这些修改。", confirmLabel: "放弃修改", danger: true });
	const choose = async (team: AgentTeam) => { if (!(await discard())) return; const next = draftOf(team); setDraft(next); setBaseline(next); setError(""); };
	const createNew = async () => {
		if (!(await discard())) return;
		const next = { ...EMPTY, members: [] as AgentTeamMember[] };
		setDraft(next); setBaseline(EMPTY); setError("");
	};
	const update = (patch: Partial<TeamDraft>) => setDraft((current) => ({ ...current, ...patch }));
	const updateMember = (index: number, patch: Partial<AgentTeamMember>) => setDraft((current) => ({ ...current, members: current.members.map((member, i) => i === index ? { ...member, ...patch } : member) }));
	const addMember = () => setDraft((current) => current.members.length >= 8 ? current : ({ ...current, members: [...current.members, { agent: agents[0]?.name ?? "" }] }));
	const removeMember = (index: number) => setDraft((current) => ({ ...current, members: current.members.filter((_, i) => i !== index) }));
	const save = async () => {
		if (status === "saving") return;
		if (!draft.name.trim() || !draft.description.trim()) { setError("团队名称和描述不能为空。"); return; }
		if (!draft.members.length) { setError("团队至少需要一名成员。"); return; }
		if (draft.members.some((member) => !member.agent)) { setError("请为每名成员选择智能体。"); return; }
		setStatus("saving"); setError("");
		try {
			const next = await api.teams.save(draft.id, { name: draft.name.trim(), description: draft.description.trim(), members: draft.members.map((member) => ({ agent: member.agent.trim(), ...(member.role?.trim() ? { role: member.role.trim() } : {}), ...(member.instruction?.trim() ? { instruction: member.instruction.trim() } : {}) })) });
			setTeams(next);
			const saved = next.find((team) => team.id === draft.id) ?? next.find((team) => team.name === draft.name.trim());
			if (saved) { const nextDraft = draftOf(saved); setDraft(nextDraft); setBaseline(nextDraft); }
			pushNotice("info", `已保存团队「${draft.name.trim()}」。`);
		} catch (cause) { setError(errorText(cause)); }
		finally { setStatus("idle"); }
	};
	const remove = async () => {
		if (!draft.id) return;
		if (!(await askConfirm({ title: "删除团队？", message: `将删除团队「${draft.name}」的配置，不会删除智能体定义或已有的会话记录。`, confirmLabel: "删除团队", danger: true }))) return;
		setStatus("saving"); setError("");
		try {
			const next = await api.teams.remove(draft.id);
			setTeams(next);
			const first = next[0] ? draftOf(next[0]) : EMPTY;
			setDraft(first); setBaseline(first);
			pushNotice("info", `已删除团队「${draft.name}」。`);
		} catch (cause) { setError(errorText(cause)); }
		finally { setStatus("idle"); }
	};
	const copyExample = async () => {
		const text = `请使用 ${draft.name.trim() || "团队名"} 团队完成以下任务：`;
		try { await navigator.clipboard.writeText(text); pushNotice("info", "已复制调用示例"); }
		catch { pushNotice("warning", "复制失败，请手动复制示例"); }
	};

	return (
		<div className="fw-agents-view flex min-h-0 flex-1 flex-col">
			<PageHeading icon="git-fork" title="智能体团队" detail={<p>把多个智能体组合成团队；会话中通过 subagent 的 team 模式并行运行成员，各自使用独立上下文。</p>}
				actions={<Button variant="primary" size="sm" disabled={status === "saving"} onClick={() => void createNew()}><Icon name="plus" className="size-3.5" />新建团队</Button>} />
			{error && <div role="alert" className="fw-agents-error">{error}</div>}
			<div className="fw-agents-body">
				<aside className="fw-agents-sidebar">
					<header className="fw-auto-sidebar-head"><div><strong>团队</strong><small>{teams.length} 个团队 · 用户级</small></div></header>
					<div className="fw-agents-list" aria-label="团队列表">
						{teams.map((team) => <button key={team.id} type="button" aria-pressed={draft.id === team.id} onClick={() => void choose(team)} title={team.description}>
							<span className="fw-agents-avatar"><Icon name="git-fork" className="size-4" /></span>
							<span className="min-w-0 flex-1"><strong>{team.name}</strong><small>{team.description}</small><em>{team.members.length} 名成员 · {team.members.map((member) => member.agent).slice(0, 3).join("、")}{team.members.length > 3 ? "…" : ""}</em></span>
						</button>)}
						{teams.length === 0 && <p className="fw-agents-empty-note">还没有团队。先创建一些智能体，再把它们组合成前端、后端、测试、审查等角色团队。</p>}
					</div>
				</aside>
				<main className="fw-agents-editor">
					<header className="fw-agents-editor-head">
						<div className="min-w-0"><h2>{draft.id ? "编辑团队" : "新建团队"}{dirty && <span className="fw-agents-dirty">未保存</span>}</h2><p>{draft.id ? `用户级 · ${draft.id}.json` : "创建后可在本地会话中通过 subagent 调用。"}</p></div>
						{draft.id && <Button size="sm" variant="ghost" disabled={status === "saving"} onClick={() => void remove()} title="删除团队"><Icon name="trash-2" className="size-3.5" />删除</Button>}
					</header>
					<div className="fw-agents-form">
						<div className="fw-agents-row">
							<label><span>团队名称</span><Input aria-label="团队名称" value={draft.name} onChange={(event) => update({ name: event.target.value })} placeholder="例如：全栈开发团队" disabled={status === "saving"} /></label>
							<label><span>描述</span><Input aria-label="团队描述" value={draft.description} onChange={(event) => update({ description: event.target.value })} placeholder="一句话说明团队目标" disabled={status === "saving"} /></label>
						</div>
						<div className="flex items-center justify-between gap-2"><span className="text-xs font-medium text-muted">成员（{draft.members.length}/8）</span><Button size="sm" variant="ghost" disabled={status === "saving" || draft.members.length >= 8 || agents.length === 0} onClick={addMember}><Icon name="plus" className="size-3.5" />添加成员</Button></div>
						{!agents.length && <p className="fw-agents-note">还没有可用的智能体，请先到「智能体」中心创建角色定义。</p>}
						<div className="space-y-2">
							{draft.members.map((member, index) => <div key={index} className="space-y-2 rounded-xl border border-border bg-panel-2 p-3">
								<div className="fw-team-member-row">
									<select aria-label={`成员 ${index + 1} 智能体`} className="fw-team-agent" value={member.agent} disabled={status === "saving"} onChange={(event) => updateMember(index, { agent: event.target.value })}>
										{!agents.some((agent) => agent.name === member.agent) && member.agent && <option value={member.agent}>{member.agent}（未找到定义）</option>}
										{agents.map((agent) => <option key={`${agent.source}:${agent.id}`} value={agent.name}>{agent.name} · {agent.source === "user" ? "用户级" : "项目级"}{agent.description ? ` · ${agent.description}` : ""}</option>)}
									</select>
									<Input aria-label={`成员 ${index + 1} 角色`} className="fw-team-role" value={member.role ?? ""} disabled={status === "saving"} onChange={(event) => updateMember(index, { role: event.target.value })} placeholder="角色，如：前端" />
									<Button size="sm" variant="ghost" disabled={status === "saving"} onClick={() => removeMember(index)} aria-label={`移除成员 ${index + 1}`}><Icon name="trash-2" className="size-3.5" /></Button>
								</div>
								<Input aria-label={`成员 ${index + 1} 分工`} value={member.instruction ?? ""} disabled={status === "saving"} onChange={(event) => updateMember(index, { instruction: event.target.value })} placeholder="可选：该成员的具体职责与要求" />
							</div>)}
							{draft.members.length === 0 && <div className="rounded-xl border border-dashed border-border px-4 py-5 text-center text-xs text-muted">还没有成员。点击「添加成员」选择智能体，并可为不同成员填写角色和分工。</div>}
						</div>
						<div className="fw-agents-example"><div><strong>调用示例</strong><code>请使用 {draft.name.trim() || "全栈开发团队"} 团队完成以下任务：检查项目并给出改进建议</code></div><Button size="sm" variant="ghost" onClick={() => void copyExample()}>复制示例</Button></div>
						<p className="fw-agents-note">团队模式会并行运行全部成员（受子代理最大并行数限制），每名成员独立上下文、自动执行内部工具；数据库 / SSH 连接仍逐次确认。团队保存在用户级 teams.json，调用前请确认团队定义与任务范围。</p>
					</div>
					<footer className="fw-agents-editor-foot"><span>{draft.id ? "团队配置保存在用户级 agent 目录" : "新建后可由会话通过 subagent 调用"}</span><div><Button size="sm" variant="ghost" disabled={!dirty || status === "saving"} onClick={() => setDraft(originalRef.current)}>还原</Button><Button size="sm" variant="primary" disabled={!dirty || status === "saving"} onClick={() => void save()}><Icon name="check" className="size-3.5" />{status === "saving" ? "保存中…" : "保存团队"}</Button></div></footer>
				</main>
			</div>
		</div>
	);
}
