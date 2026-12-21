import { useCallback, useEffect, useState } from "react";
import type { GithubIssue, GithubIssueDetail, GithubMergeMethod, GithubPull, GithubPullDetail, GithubReviewEvent, GithubStatus } from "@shared/github";
import type { ModelEntry } from "@shared/protocol";
import { api, errorText } from "../../api/client";
import { projectName, useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Icon } from "../Icon";
import { PageHeading, WorkbenchEmpty } from "../PageHeading";
import { Button, Input, Segmented } from "../ui";
import "./github.css";

function formatTime(value: string): string {
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** GitHub 工作台：读取当前本地项目 GitHub 远程仓库的 Issue / PR / 文件差异；Token 由主进程保管。 */
export function GithubView() {
	const projectId = useApp((s) => s.activeProjectId);
	const project = useApp((s) => s.projects.projects.find((item) => item.id === s.activeProjectId));
	const pushNotice = useApp((s) => s.pushNotice);
	const [status, setStatus] = useState<GithubStatus | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const [tab, setTab] = useState<"issues" | "pulls">("issues");
	const [filter, setFilter] = useState<"open" | "closed" | "all">("open");
	const [issues, setIssues] = useState<GithubIssue[]>([]);
	const [pulls, setPulls] = useState<GithubPull[]>([]);
	const [selected, setSelected] = useState<number | null>(null);
	const [issueDetail, setIssueDetail] = useState<GithubIssueDetail | null>(null);
	const [pullDetail, setPullDetail] = useState<GithubPullDetail | null>(null);
	const [listLoading, setListLoading] = useState(false);
	const [detailLoading, setDetailLoading] = useState(false);
	const [token, setToken] = useState("");
	const [savingToken, setSavingToken] = useState(false);
	const [showToken, setShowToken] = useState(false);
	const [models, setModels] = useState<ModelEntry[]>([]);
	const [modelKey, setModelKey] = useState("");
	const [draft, setDraft] = useState("");
	const [aiError, setAiError] = useState("");
	const [aiBusy, setAiBusy] = useState(false);
	const [posting, setPosting] = useState(false);
	const [actionBusy, setActionBusy] = useState<string | null>(null);
	const [actionError, setActionError] = useState("");
	const [labelsInput, setLabelsInput] = useState("");
	const [reviewEvent, setReviewEvent] = useState<GithubReviewEvent>("COMMENT");
	const [mergeMethod, setMergeMethod] = useState<GithubMergeMethod>("merge");

	const loadStatus = useCallback(async () => {
		if (!projectId) { setStatus(null); return; }
		setLoading(true); setError("");
		try { setStatus(await api.github.status(projectId)); }
		catch (cause) { setError(errorText(cause)); }
		finally { setLoading(false); }
	}, [projectId]);

	useEffect(() => { setStatus(null); setIssues([]); setPulls([]); setSelected(null); setIssueDetail(null); setPullDetail(null); void loadStatus(); }, [loadStatus]);
	useEffect(() => {
		void api.service({ type: "list_models", availableOnly: true }).then((list) => {
			setModels(list);
			if (list[0]) setModelKey(`${list[0].provider}/${list[0].id}`);
		}, () => undefined);
	}, []);
	useEffect(() => { setDraft(""); setAiError(""); setActionError(""); setLabelsInput(""); setReviewEvent("COMMENT"); setMergeMethod("merge"); }, [selected, tab]);

	const loadList = useCallback(async () => {
		if (!projectId || !status) return;
		setListLoading(true); setError("");
		try {
			if (tab === "issues") {
				const list = await api.github.issues(projectId, filter);
				setIssues(list);
				setPulls([]);
				setSelected((current) => current !== null && list.some((item) => item.number === current) ? current : list[0]?.number ?? null);
			} else {
				const list = await api.github.pulls(projectId, filter);
				setPulls(list);
				setIssues([]);
				setSelected((current) => current !== null && list.some((item) => item.number === current) ? current : list[0]?.number ?? null);
			}
		} catch (cause) { setError(errorText(cause)); setIssues([]); setPulls([]); setSelected(null); }
		finally { setListLoading(false); }
	}, [filter, projectId, status, tab]);

	useEffect(() => { if (status) void loadList(); }, [loadList, status]);

	useEffect(() => {
		if (!projectId || selected === null) { setIssueDetail(null); setPullDetail(null); return; }
		let cancelled = false;
		setDetailLoading(true);
		setIssueDetail(null); setPullDetail(null);
		const request = tab === "issues" ? api.github.issue(projectId, selected).then((value) => { if (!cancelled) setIssueDetail(value); }) : api.github.pull(projectId, selected).then((value) => { if (!cancelled) setPullDetail(value); });
		request.catch((cause: unknown) => { if (!cancelled) setError(errorText(cause)); }).finally(() => { if (!cancelled) setDetailLoading(false); });
		return () => { cancelled = true; };
	}, [projectId, selected, tab]);

	const generateDraft = async () => {
		if (aiBusy) return;
		const model = models.find((item) => `${item.provider}/${item.id}` === modelKey) ?? models[0];
		if (!model) { setAiError("请先在设置中配置可用模型。"); return; }
		if (tab === "issues" && !issueDetail) return;
		if (tab === "pulls" && !pullDetail) return;
		setAiBusy(true); setAiError("");
		try {
			const repoName = status?.repo?.fullName ?? "";
			const systemPrompt = tab === "issues"
				? "你是资深软件工程师，请根据 GitHub Issue 内容起草一条清晰、有帮助的中文回复评论。只输出评论正文，不要 Markdown 代码围栏，不要解释，不要编造上下文中没有的事实；需要信息时明确提出澄清问题。"
				: "你是资深代码审查者，请根据 Pull Request 标题、说明和文件差异起草一条中文审查评论。优先指出具体风险、缺陷、缺失测试或可维护性问题，建议要可执行，不要编造未提供的代码；只输出评论正文，不要代码围栏或解释。";
			let prompt: string;
			if (tab === "issues" && issueDetail) {
				prompt = `仓库：${repoName}\nIssue #${issueDetail.number}：${issueDetail.title}\n状态：${issueDetail.state}\n作者：${issueDetail.user?.login ?? "未知"}\n\n正文：\n${issueDetail.body || "（没有正文）"}\n\n已有评论：\n${issueDetail.commentsList.map((comment) => `- ${comment.user?.login ?? "未知"}：${comment.body}`).join("\n") || "（暂无）"}`;
			} else if (pullDetail) {
				prompt = `仓库：${repoName}\nPR #${pullDetail.number}：${pullDetail.title}\n状态：${pullDetail.merged ? "已合并" : pullDetail.state === "open" ? "打开中" : "已关闭"}${pullDetail.draft ? "（草稿）" : ""}\n分支：${pullDetail.headRef} → ${pullDetail.baseRef}\n作者：${pullDetail.user?.login ?? "未知"}\n\n正文：\n${pullDetail.body || "（没有正文）"}\n\n文件差异（共 ${pullDetail.changedFiles} 个文件）：\n${pullDetail.files.map((file) => `### ${file.filename} (+${file.additions} -${file.deletions})\n${file.patch ?? "（无文本差异）"}`).join("\n\n")}`;
			} else return;
			const result = await api.service({ type: "generate_text", provider: model.provider, modelId: model.id, systemPrompt, prompt: prompt.slice(0, 30_000), maxTokens: 1400 });
			setDraft(result.text);
		} catch (cause) { setAiError(errorText(cause)); }
		finally { setAiBusy(false); }
	};
	const postComment = async () => {
		if (!projectId || selected === null || !draft.trim() || posting) return;
		if (!status?.configured) { setAiError("发布 GitHub 评论需要先在顶部配置 Token。"); return; }
		const text = draft.trim();
		if (!(await askConfirm({ title: "发布 GitHub 评论？", message: `将向 ${status.repo?.fullName ?? ""} #${selected} 发布评论：\n\n${text.slice(0, 800)}${text.length > 800 ? "…" : ""}`, confirmLabel: "发布评论", danger: true }))) return;
		setPosting(true); setAiError("");
		try {
			await api.github.comment(projectId, selected, text);
			setDraft("");
			pushNotice("info", "GitHub 评论已发布。");
			if (tab === "issues") setIssueDetail(await api.github.issue(projectId, selected));
			else setPullDetail(await api.github.pull(projectId, selected));
		} catch (cause) { setAiError(errorText(cause)); }
		finally { setPosting(false); }
	};
	const requireToken = (): boolean => {
		if (status?.configured) return true;
		setActionError("此操作需要先在顶部配置 GitHub Token。");
		return false;
	};
	const reloadDetail = async () => {
		if (!projectId || selected === null) return;
		if (tab === "issues") setIssueDetail(await api.github.issue(projectId, selected));
		else setPullDetail(await api.github.pull(projectId, selected));
		void loadList();
	};
	const toggleIssueState = async () => {
		if (!projectId || !issueDetail || actionBusy || !requireToken()) return;
		const next = issueDetail.state === "open" ? "closed" : "open";
		if (!(await askConfirm({ title: next === "closed" ? "关闭 Issue？" : "重新打开 Issue？", message: `将把 Issue #${issueDetail.number}「${issueDetail.title}」标记为${next === "closed" ? "已关闭" : "打开"}。`, confirmLabel: next === "closed" ? "关闭 Issue" : "重新打开", danger: next === "closed" }))) return;
		setActionBusy("state"); setActionError("");
		try { await api.github.updateIssue(projectId, issueDetail.number, next); pushNotice("info", `Issue #${issueDetail.number} 已${next === "closed" ? "关闭" : "重新打开"}。`); await reloadDetail(); }
		catch (cause) { setActionError(errorText(cause)); }
		finally { setActionBusy(null); }
	};
	const addLabels = async () => {
		if (!projectId || !issueDetail || actionBusy || !requireToken()) return;
		const labels = [...new Set(labelsInput.split(/[,，]/).map((item) => item.trim()).filter(Boolean))];
		if (!labels.length) { setActionError("请输入至少一个标签名称。"); return; }
		if (!(await askConfirm({ title: "添加 GitHub 标签？", message: `将向 Issue #${issueDetail.number} 添加标签：${labels.join("、")}`, confirmLabel: "添加标签" }))) return;
		setActionBusy("labels"); setActionError("");
		try { await api.github.addLabels(projectId, issueDetail.number, labels); setLabelsInput(""); pushNotice("info", `已添加标签：${labels.join("、")}。`); await reloadDetail(); }
		catch (cause) { setActionError(errorText(cause)); }
		finally { setActionBusy(null); }
	};
	const submitReview = async () => {
		if (!projectId || !pullDetail || actionBusy || !requireToken()) return;
		const body = draft.trim();
		const event = reviewEvent;
		if (!body && event !== "APPROVE") { setAiError("提交评论或请求修改时，请先填写或生成草稿内容。"); return; }
		const label = event === "APPROVE" ? "批准" : event === "REQUEST_CHANGES" ? "请求修改" : "评论";
		if (!(await askConfirm({ title: `提交 PR 审查：${label}？`, message: `将向 PR #${pullDetail.number}「${pullDetail.title}」提交审查结论「${label}」${body ? `：

${body.slice(0, 800)}${body.length > 800 ? "…" : ""}` : "（无正文）"}`, confirmLabel: "提交审查", danger: event !== "COMMENT" }))) return;
		setActionBusy("review"); setAiError("");
		try { await api.github.reviewPull(projectId, pullDetail.number, event, body); setDraft(""); pushNotice("info", `已提交 PR #${pullDetail.number} 审查：${label}。`); await reloadDetail(); }
		catch (cause) { setAiError(errorText(cause)); }
		finally { setActionBusy(null); }
	};
	const mergePull = async () => {
		if (!projectId || !pullDetail || actionBusy || !requireToken()) return;
		if (!(await askConfirm({ title: "合并 Pull Request？", message: `将使用 ${mergeMethod} 方式合并 PR #${pullDetail.number}「${pullDetail.title}」（${pullDetail.headRef} → ${pullDetail.baseRef}）。合并后通常难以撤销，请确认 CI、审查与分支保护已满足。`, confirmLabel: "合并 PR", danger: true }))) return;
		setActionBusy("merge"); setActionError("");
		try { const result = await api.github.mergePull(projectId, pullDetail.number, mergeMethod); pushNotice("info", `PR #${pullDetail.number} 已合并${result.sha ? `（${result.sha.slice(0, 7)}）` : ""}。`); await reloadDetail(); }
		catch (cause) { setActionError(errorText(cause)); }
		finally { setActionBusy(null); }
	};
	const saveToken = async () => {
		if (!projectId || savingToken || !token.trim()) return;
		setSavingToken(true); setError("");
		try {
			const next = await api.github.saveToken(projectId, token.trim());
			setToken(""); setShowToken(false);
			setStatus(next && "configured" in next ? next : await api.github.status(projectId));
			pushNotice("info", "GitHub Token 已保存并校验成功。");
		} catch (cause) { setError(errorText(cause)); }
		finally { setSavingToken(false); }
	};
	const clearToken = async () => {
		if (savingToken) return;
		setSavingToken(true); setError("");
		try {
			await api.github.clearToken();
			await loadStatus();
			pushNotice("info", "已清除保存的 GitHub Token。");
		} catch (cause) { setError(errorText(cause)); }
		finally { setSavingToken(false); }
	};

	if (!projectId || !project) return <WorkbenchEmpty icon="github" title="先打开一个本地项目" detail="GitHub 工作台根据项目的 origin 远程地址显示仓库、Issue、PR 和文件差异。" />;
	if (project.hostId) return <WorkbenchEmpty icon="github" title="GitHub 工作台暂不支持远程项目" detail="请在本地项目中打开 GitHub 工作台。" />;

	const renderAiDraft = () => <section className="fw-github-ai">
		<div className="fw-github-ai-head"><div><strong>AI 草稿</strong><span>只生成草稿，发布前会再次确认</span></div><select aria-label="AI 模型" className="fw-github-select" value={modelKey} onChange={(event) => setModelKey(event.target.value)} disabled={aiBusy || models.length === 0}>{models.length === 0 && <option value="">未配置可用模型</option>}{models.map((item) => <option key={`${item.provider}/${item.id}`} value={`${item.provider}/${item.id}`}>{item.name} · {item.provider}</option>)}</select><Button size="sm" variant="primary" disabled={aiBusy || models.length === 0} onClick={() => void generateDraft()}><Icon name="sparkles" className="size-3.5" />{aiBusy ? "生成中…" : tab === "issues" ? "AI 起草回复" : "AI 审查 PR"}</Button></div>
		{aiError && <p role="alert" className="fw-github-ai-error">{aiError}</p>}
		<textarea aria-label="AI 草稿" rows={5} value={draft} onChange={(event) => setDraft(event.target.value)} placeholder={tab === "issues" ? "点击「AI 起草回复」生成评论草稿，可手动修改后发布…" : "点击「AI 审查 PR」生成审查草稿，可手动修改后发布评论或审查…"} disabled={aiBusy || posting || actionBusy !== null} />
		{tab === "pulls" ? <div className="fw-github-ai-actions"><span>{status?.configured ? "评论会公开发布；审查结论可选择评论、批准或请求修改，提交前会二次确认。" : "当前未配置 Token：草稿可复制到 GitHub 网页发布，或先在顶部配置 Token。"}</span><div className="fw-github-ai-review"><select aria-label="审查结论" className="fw-github-select" value={reviewEvent} onChange={(event) => setReviewEvent(event.target.value as GithubReviewEvent)} disabled={actionBusy !== null || !status?.configured}><option value="COMMENT">评论</option><option value="APPROVE">批准</option><option value="REQUEST_CHANGES">请求修改</option></select><Button size="sm" disabled={posting || actionBusy !== null || aiBusy || (!draft.trim() && reviewEvent !== "APPROVE") || !status?.configured} onClick={() => void submitReview()}><Icon name="check" className="size-3.5" />{actionBusy === "review" ? "提交中…" : "提交审查"}</Button><Button size="sm" disabled={posting || actionBusy !== null || aiBusy || !draft.trim() || !status?.configured} onClick={() => void postComment()}><Icon name="messages" className="size-3.5" />{posting ? "发布中…" : "发布评论"}</Button></div></div>
			: <div className="fw-github-ai-actions"><span>{status?.configured ? "发布后会作为当前 Issue 的评论发送到 GitHub。" : "当前未配置 Token：草稿可复制到 GitHub 网页发布，或先在顶部配置 Token。"}</span><Button size="sm" disabled={posting || aiBusy || actionBusy !== null || !draft.trim() || !status?.configured} onClick={() => void postComment()}><Icon name="messages" className="size-3.5" />{posting ? "发布中…" : "发布评论"}</Button></div>}
	</section>;
	const list = tab === "issues" ? issues : pulls;
	const detail = tab === "issues" ? issueDetail : pullDetail;

	return (
		<div className="fw-github-view flex min-h-0 flex-1 flex-col">
			<PageHeading icon="github" title="GitHub 工作台" detail={<p className="fw-github-heading-detail"><span className="truncate">{projectName(project)}</span>{status?.repo ? <a href={status.repo.htmlUrl} target="_blank" rel="noreferrer" className="fw-github-repo-link">{status.repo.fullName}{status.repo.private ? " · Private" : ""}</a> : status?.remoteUrl ? <span className="text-muted">{status.remoteUrl}</span> : null}{status?.user && <span className="text-muted">@{status.user.login}</span>}</p>}
				actions={<div className="fw-github-actions">
					<Button size="sm" onClick={() => { void loadStatus(); void loadList(); }} disabled={loading || listLoading}><Icon name="refresh" className="size-3.5" />刷新</Button>
					<Button size="sm" variant={showToken || !status?.user ? "primary" : "default"} onClick={() => setShowToken((value) => !value)}><Icon name="settings" className="size-3.5" />{status?.user ? "Token" : "配置 Token"}</Button>
				</div>} />
			{(error || status?.error) && <div role="alert" className="fw-github-banner">{status?.error || error}</div>}
			{(showToken || !status?.user) && <section className="fw-github-token">
				<div className="min-w-0 flex-1"><strong>GitHub Personal Access Token</strong><p>用于读取私有仓库或提高 API 速率限制；Token 由主进程保管，界面不会读回。公开仓库可留空直接查看。建议只授予 repo 只读权限。</p></div>
				<div className="flex flex-wrap items-center gap-2">
					<Input aria-label="GitHub Token" type="password" value={token} onChange={(event) => setToken(event.target.value)} placeholder="ghp_… 或 github_pat_…" disabled={savingToken} onKeyDown={(event) => { if (event.key === "Enter") void saveToken(); }} />
					<Button size="sm" variant="primary" disabled={savingToken || !token.trim()} onClick={() => void saveToken()}>{savingToken ? "校验中…" : "保存并校验"}</Button>
					{status?.configured && <Button size="sm" variant="ghost" disabled={savingToken} onClick={() => void clearToken()}>清除 Token</Button>}
				</div>
			</section>}
			<section className="fw-github-repo-card">
				{status?.repo ? <>
					<div className="min-w-0 flex-1"><h2>{status.repo.fullName}</h2><p>{status.repo.description || "没有仓库描述"}</p></div>
					<div className="fw-github-stats"><span><Icon name="git-branch" className="size-3.5" />{status.repo.defaultBranch}</span><span>★ {status.repo.stars}</span><span>Issues {status.repo.openIssues}</span></div>
				</> : <p className="text-xs text-muted">{loading ? "正在读取仓库…" : status?.error ? "无法读取仓库信息，请检查远程地址或 Token。" : "尚未读取到 GitHub 仓库信息。"}</p>}
			</section>
			<div className="fw-github-body">
				<aside className="fw-github-sidebar">
					<div className="fw-github-controls">
						<Segmented items={[{ id: "issues", label: "Issues" }, { id: "pulls", label: "Pull Requests" }]} active={tab} onChange={(next) => { setTab(next as "issues" | "pulls"); setSelected(null); }} />
						<select aria-label="状态筛选" className="fw-github-select" value={filter} onChange={(event) => setFilter(event.target.value as typeof filter)}>
							<option value="open">打开中</option><option value="closed">已关闭</option><option value="all">全部</option>
						</select>
					</div>
					<div className="fw-github-list">
						{listLoading && <p className="fw-github-empty">正在加载…</p>}
						{!listLoading && list.length === 0 && <p className="fw-github-empty">{status?.repo ? `没有${filter === "open" ? "打开中" : filter === "closed" ? "已关闭" : ""}的 ${tab === "issues" ? "Issue" : "Pull Request"}。` : "配置仓库和可选 Token 后可查看列表。"}</p>}
						{list.map((item) => {
							const isPull = "baseRef" in item;
							return <button key={item.number} type="button" aria-pressed={selected === item.number} onClick={() => setSelected(item.number)} title={item.title}>
								<span className={`fw-github-state ${item.state === "open" ? "is-open" : "is-closed"}`} aria-hidden="true" />
								<span className="min-w-0 flex-1"><strong>#{item.number} {item.title}</strong><small>{item.user?.login || "未知"} · {formatTime(item.updatedAt)}{isPull ? ` · ${item.headRef} → ${item.baseRef}` : ""}{!isPull && item.labels.length ? ` · ${item.labels.map((label) => label.name).join(" / ")}` : ""}</small></span>
							</button>;
						})}
					</div>
				</aside>
				<main className="fw-github-detail">
					{selected === null ? <div className="fw-github-empty-detail"><Icon name="github" className="size-6" /><strong>选择左侧条目查看详情</strong><p>支持查看 Issue 正文和评论、Pull Request 正文与文件差异；点击右上角链接可到 GitHub 网页继续操作。</p></div>
						: detailLoading ? <div className="fw-github-empty-detail">正在读取详情…</div>
						: detail ? tab === "issues" && issueDetail ? <article className="fw-github-article">
							<header><h2>#{issueDetail.number} {issueDetail.title}</h2><p><span className={`fw-github-state ${issueDetail.state === "open" ? "is-open" : "is-closed"}`} aria-hidden="true" />{issueDetail.state === "open" ? "打开中" : "已关闭"} · {issueDetail.user?.login || "未知"} · {formatTime(issueDetail.createdAt)}{issueDetail.htmlUrl && <a href={issueDetail.htmlUrl} target="_blank" rel="noreferrer">在 GitHub 打开</a>}</p></header>
							<div className="fw-github-body-text">{issueDetail.body || "（没有正文）"}</div>
							<div className="fw-github-write">
								<Button size="sm" disabled={actionBusy !== null || !status?.configured} onClick={() => void toggleIssueState()}><Icon name={issueDetail.state === "open" ? "check" : "refresh"} className="size-3.5" />{actionBusy === "state" ? "处理中…" : issueDetail.state === "open" ? "关闭 Issue" : "重新打开 Issue"}</Button>
								<Input aria-label="添加标签" value={labelsInput} onChange={(event) => setLabelsInput(event.target.value)} placeholder="标签（逗号分隔）" disabled={actionBusy !== null || !status?.configured} onKeyDown={(event) => { if (event.key === "Enter") void addLabels(); }} />
								<Button size="sm" disabled={actionBusy !== null || !status?.configured || !labelsInput.trim()} onClick={() => void addLabels()}><Icon name="plus" className="size-3.5" />{actionBusy === "labels" ? "添加中…" : "添加标签"}</Button>
							</div>
							{actionError && <p role="alert" className="fw-github-ai-error">{actionError}</p>}
							<h3 className="fw-github-comments-title">评论 · {issueDetail.commentsList.length}</h3>
							{issueDetail.commentsList.map((comment) => <section key={comment.id} className="fw-github-comment"><header><strong>{comment.user?.login || "未知"}</strong><span>{formatTime(comment.createdAt)}</span></header><div className="fw-github-body-text">{comment.body || "（空评论）"}</div></section>)}
							{renderAiDraft()}
						</article>
							: pullDetail ? <article className="fw-github-article">
								<header><h2>#{pullDetail.number} {pullDetail.title}</h2><p><span className={`fw-github-state ${pullDetail.state === "open" ? "is-open" : "is-closed"}`} aria-hidden="true" />{pullDetail.merged ? "已合并" : pullDetail.state === "open" ? "打开中" : "已关闭"}{pullDetail.draft ? " · 草稿" : ""} · {pullDetail.user?.login || "未知"} · {pullDetail.headRef} → {pullDetail.baseRef}{pullDetail.htmlUrl && <a href={pullDetail.htmlUrl} target="_blank" rel="noreferrer">在 GitHub 打开</a>}</p></header>
								<div className="fw-github-body-text">{pullDetail.body || "（没有正文）"}</div>
								<div className="fw-github-write">
									<select aria-label="合并方式" className="fw-github-select" value={mergeMethod} onChange={(event) => setMergeMethod(event.target.value as GithubMergeMethod)} disabled={actionBusy !== null || pullDetail.merged || pullDetail.state !== "open"}><option value="merge">Merge commit</option><option value="squash">Squash</option><option value="rebase">Rebase</option></select>
									<Button size="sm" disabled={actionBusy !== null || !status?.configured || pullDetail.merged || pullDetail.state !== "open"} onClick={() => void mergePull()}><Icon name="git-branch" className="size-3.5" />{actionBusy === "merge" ? "合并中…" : pullDetail.merged ? "已合并" : pullDetail.state !== "open" ? "已关闭" : "合并 PR"}</Button>
									<span>{pullDetail.merged ? "该 PR 已合并。" : pullDetail.state !== "open" ? "已关闭的 PR 不能合并。" : !status?.configured ? "合并需要先配置 Token。" : "合并前请确认审查、CI 与分支保护已满足。"}</span>
								</div>
								{actionError && <p role="alert" className="fw-github-ai-error">{actionError}</p>}
								<h3 className="fw-github-comments-title">文件变更 · {pullDetail.changedFiles} 个 · <span className="text-diff-add-fg">+{pullDetail.additions}</span> <span className="text-diff-del-fg">−{pullDetail.deletions}</span></h3>
								{pullDetail.files.map((file) => <details key={file.filename} className="fw-github-file" open={pullDetail.files.length <= 3}>
									<summary><span className="truncate">{file.filename}</span><span className="fw-github-file-stat"><span className="text-diff-add-fg">+{file.additions}</span> <span className="text-diff-del-fg">−{file.deletions}</span></span></summary>
									{file.patch ? <pre>{file.patch}</pre> : <p className="fw-github-empty">没有文本差异（二进制文件或改动过大）。</p>}
								</details>)}
								<h3 className="fw-github-comments-title">评论 · {pullDetail.commentsList.length}</h3>
								{pullDetail.commentsList.map((comment) => <section key={comment.id} className="fw-github-comment"><header><strong>{comment.user?.login || "未知"}</strong><span>{formatTime(comment.createdAt)}</span></header><div className="fw-github-body-text">{comment.body || "（空评论）"}</div></section>)}
								{renderAiDraft()}
							</article>
								: <div className="fw-github-empty-detail">暂时无法读取详情。</div>
						: <div className="fw-github-empty-detail">{error ? "读取详情失败。" : "选择左侧条目查看详情"}</div>}
				</main>
			</div>
		</div>
	);
}
