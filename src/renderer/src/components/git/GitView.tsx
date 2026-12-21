import { useCallback, useEffect, useMemo, useState } from "react";
import type { GitCommit, GitFileChange, GitStatus, GitWorktreeInfo } from "@shared/git";
import { api, errorText } from "../../api/client";
import { projectName, useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { DiffRows } from "../diff/DiffRows";
import { Icon } from "../Icon";
import { PageHeading, WorkbenchEmpty } from "../PageHeading";
import { Button } from "../ui";
import { askText } from "../PromptDialog";
import "./git.css";

const STATUS_LABEL: Record<string, string> = {
	M: "修改", A: "新增", D: "删除", R: "重命名", C: "复制", U: "冲突", "?": "未跟踪", " ": "",
};

function statusLabel(file: GitFileChange): string {
	for (const ch of [file.indexStatus, file.worktreeStatus]) if (STATUS_LABEL[ch]) return STATUS_LABEL[ch] ?? "";
	return "变更";
}

function statusTone(file: GitFileChange): string {
	const chars = `${file.indexStatus}${file.worktreeStatus}`;
	if (chars.includes("U") || chars.includes("?")) return "git-status-warn";
	if (chars.includes("A")) return "git-status-add";
	if (chars.includes("D")) return "git-status-del";
	return "git-status-mod";
}

function fileParts(path: string) {
	const index = path.lastIndexOf("/");
	return index >= 0 ? { dir: path.slice(0, index), name: path.slice(index + 1) } : { dir: "", name: path };
}

function formatDate(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function GitView() {
	const projectId = useApp((s) => s.activeProjectId);
	const project = useApp((s) => s.projects.projects.find((p) => p.id === s.activeProjectId));
	const pushNotice = useApp((s) => s.pushNotice);
	const model = useApp((s) => s.state?.model);
	const projects = useApp((s) => s.projects.projects);
	const [status, setStatus] = useState<GitStatus | null>(null);
	const [commits, setCommits] = useState<GitCommit[]>([]);
	const [worktrees, setWorktrees] = useState<GitWorktreeInfo[]>([]);
	const [selectedFile, setSelectedFile] = useState<GitFileChange | null>(null);
	const [selectedCommit, setSelectedCommit] = useState<GitCommit | null>(null);
	const [stagedDiff, setStagedDiff] = useState(false);
	const [diff, setDiff] = useState("");
	const [message, setMessage] = useState("");
	const [loading, setLoading] = useState(false);
	const [busy, setBusy] = useState<string | null>(null);
	const [generating, setGenerating] = useState(false);
	const [error, setError] = useState("");

	const refresh = useCallback(async (quiet = false) => {
		if (!projectId) { setStatus(null); return; }
		if (!quiet) setLoading(true);
		setError("");
		try {
			const [next, log, trees] = await Promise.all([api.git.status(projectId), api.git.log(projectId, 60), api.git.worktrees(projectId)]);
			setStatus(next);
			setCommits(log);
			setWorktrees(trees);
			setSelectedFile((current) => current && next.files.some((f) => f.path === current.path) ? current : next.files[0] ?? null);
		} catch (err) {
			setError(errorText(err));
		} finally { if (!quiet) setLoading(false); }
	}, [projectId]);

	useEffect(() => {
		setSelectedFile(null);
		setSelectedCommit(null);
		setDiff("");
		setMessage("");
		void refresh();
	}, [refresh]);

	const selectedPath = selectedFile?.path;
	useEffect(() => {
		if (!projectId || !selectedFile || selectedCommit) { if (!selectedCommit) setDiff(""); return; }
		let cancelled = false;
		setDiff("");
		api.git.diff(projectId, { path: selectedFile.path, staged: stagedDiff }).then(
			(next) => { if (!cancelled) setDiff(next); },
			(err: unknown) => { if (!cancelled) setError(errorText(err)); },
		);
		return () => { cancelled = true; };
	}, [projectId, selectedPath, stagedDiff, selectedCommit]);

	const loadCommit = (commit: GitCommit) => {
		if (!projectId) return;
		setSelectedCommit(commit);
		setDiff("");
		api.git.diff(projectId, { commit: commit.hash }).then(setDiff, (err: unknown) => setError(errorText(err)));
	};

	const act = async (label: string, action: () => Promise<GitStatus | void>) => {
		if (busy) return;
		setBusy(label);
		setError("");
		try {
			await action();
			setSelectedCommit(null);
			await refresh(true);
		} catch (err) { setError(errorText(err)); }
		finally { setBusy(null); }
	};

	const stageAll = () => status && act("暂存全部", async () => { await api.git.stage(projectId!, status.files.map((f) => f.path)); });
	const generateMessage = async () => {
		if (!projectId || !model || generating) return;
		setGenerating(true);
		setError("");
		try {
			const [staged, unstaged] = await Promise.all([
				api.git.diff(projectId, { staged: true }),
				api.git.diff(projectId, {}),
			]);
			const diff = [staged, unstaged].filter(Boolean).join("\n");
			if (!diff.trim()) throw new Error("当前没有可用于生成提交信息的已跟踪差异，未跟踪文件请先暂存。");
			const result = await api.generateCommitMessage(model.provider, model.id, diff);
			setMessage(result.message);
		} catch (err) { setError(errorText(err)); }
		finally { setGenerating(false); }
	};

	const commit = () => {
		if (!message.trim()) return;
		void act("提交", async () => {
			await api.git.commit(projectId!, message);
			setMessage("");
			pushNotice("info", "已创建 Git 提交。");
		});
	};
	const discard = async (file: GitFileChange) => {
		if (!(await askConfirm({ title: "丢弃文件修改？", message: `将用 HEAD 覆盖工作区中的 ${file.path}，未提交的修改会丢失。`, confirmLabel: "丢弃修改", danger: true }))) return;
		void act("丢弃", () => api.git.discard(projectId!, [file.path]));
	};
	const checkout = async (branch: string) => {
		if (!status || branch === status.branch || branch.startsWith("remotes/")) return;
		if (!(await askConfirm({ title: "切换分支？", message: `切换到 ${branch}。未提交的修改在 Git 允许时会随分支保留。`, confirmLabel: "切换分支" }))) return;
		void act("切换", () => api.git.checkout(projectId!, branch));
	};
	const remote = async (kind: "fetch" | "pull" | "push") => {
		if (kind === "push" && !(await askConfirm({ title: "推送到远端？", message: "将把当前本地分支的提交推送到已配置的远端分支。", confirmLabel: "推送" }))) return;
		void act(kind, () => api.git[kind](projectId!));
	};

	const createWorktree = async () => {
		if (busy || !projectId) return;
		const raw = await askText({ title: "新建 Git 工作树", placeholder: "新分支名称，例如 feature/ui（基于当前 HEAD）" });
		if (!raw?.trim()) return;
		const branch = raw.trim();
		void act("创建工作树", async () => {
			const created = await api.git.worktreeCreate(projectId, branch);
			pushNotice("info", `已创建工作树「${created.branch}」，并登记为项目。`);
		});
	};
	const openWorktree = (worktree: GitWorktreeInfo) => {
		const project = projects.find((item) => item.path.toLowerCase() === worktree.path.toLowerCase());
		if (!project) { pushNotice("warning", "工作树项目尚未出现在项目列表，请稍等片刻后重试。"); return; }
		void useApp.getState().openProject(project.id);
	};
	const removeWorktree = async (worktree: GitWorktreeInfo) => {
		if (!projectId || busy) return;
		if (!(await askConfirm({ title: "移除工作树？", message: `将删除工作树目录 ${worktree.path} 并移除项目登记；未提交的修改会阻止删除，请先提交或清理。`, confirmLabel: "移除工作树", danger: true }))) return;
		void act("移除工作树", async () => {
			try {
				await api.git.worktreeRemove(projectId, worktree.path, false);
			} catch (cause) {
				const message = errorText(cause);
				if (!/modified|untracked|contains|dirty|not clean|未提交/i.test(message)) throw cause;
				if (!(await askConfirm({ title: "强制移除工作树？", message: `${worktree.branch} 中可能还有未提交或未跟踪的文件。强制移除会删除工作树目录，操作不可撤销。`, confirmLabel: "强制移除", danger: true }))) return;
				await api.git.worktreeRemove(projectId, worktree.path, true);
			}
			pushNotice("info", `已移除工作树「${worktree.branch || worktree.path}」。`);
		});
	};
	const localBranches = useMemo(() => status?.branches.filter((b) => !b.remote) ?? [], [status]);
	const stagedCount = status?.files.filter((f) => f.indexStatus !== " " && f.indexStatus !== "?").length ?? 0;
	const changedCount = status?.files.length ?? 0;

	if (!projectId || !project) return <WorkbenchEmpty icon="git-branch" title="先打开一个本地项目" detail="Git 工作台只管理已登记的本地 Git 仓库，不会接管终端或其他程序启动的 Git 操作。" />;
	if (loading && !status) return <div className="fw-git-loading"><Icon name="git-branch" className="size-5" />正在读取仓库…</div>;
	if (error && !status) return <WorkbenchEmpty icon="git-branch" title="无法打开 Git 工作台" detail={error} actions={<Button onClick={() => void refresh()}>重试</Button>} />;
	if (status && !status.isRepo) return <WorkbenchEmpty icon="git-branch" title="当前项目不是 Git 仓库" detail="仍可在项目终端中初始化 Git，或导入一个已有 Git 仓库的文件夹。" />;

	return (
		<div className="fw-git-view flex min-h-0 flex-1 flex-col">
			<PageHeading icon="git-branch" title="Git 工作台" detail={<p className="fw-git-detail"><span className="truncate">{projectName(project)}</span><span className="fw-git-branch-chip"><Icon name="git-branch" className="size-3.5" />{status?.branch || "未识别"}</span>{status && (status.ahead > 0 || status.behind > 0) && <span className="text-muted">↑{status.ahead} ↓{status.behind}</span>}</p>}
				actions={<div className="fw-git-actions">
					<Button size="sm" onClick={() => void refresh()} disabled={!!busy || loading}><Icon name="refresh" className="size-3.5" />刷新</Button>
					<Button size="sm" onClick={() => void remote("fetch")} disabled={!!busy || !status?.remotes.length}>Fetch</Button>
					<Button size="sm" onClick={() => void remote("pull")} disabled={!!busy || !status?.remotes.length}>Pull</Button>
					<Button size="sm" onClick={() => void remote("push")} disabled={!!busy || !status?.remotes.length}>Push</Button>
				</div>} />
			{(error || busy) && <div className="fw-git-banner" role={error ? "alert" : "status"}>{error || `正在执行 ${busy}…`}</div>}
			<div className="fw-git-body">
				<aside className="fw-git-sidebar" aria-label="工作区改动">
					<section className="fw-git-changes">
						<header className="fw-git-section-head">
							<div><h2>工作区改动</h2><span>{changedCount ? `${changedCount} 个文件 · ${stagedCount} 已暂存` : "工作区干净"}</span></div>
							{changedCount > 0 && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void stageAll()}>全部暂存</Button>}
						</header>
						<div className="fw-git-file-list">
							{status?.files.map((file) => {
								const { dir, name } = fileParts(file.path);
								const staged = file.indexStatus !== " " && file.indexStatus !== "?";
								const active = selectedFile?.path === file.path && !selectedCommit;
								return (
									<div key={file.path} className={`fw-git-file ${active ? "is-active" : ""}`}>
										<button type="button" className="fw-git-file-main" title={file.path} onClick={() => { setSelectedCommit(null); setSelectedFile(file); setStagedDiff(staged); }}>
											<Icon name="file-code" className="size-3.5 shrink-0" />
											<span className="min-w-0 flex-1"><strong>{name}</strong>{dir && <small>{dir}</small>}</span>
											<span className={`fw-git-status ${statusTone(file)}`}>{statusLabel(file)}</span>
										</button>
										<div className="fw-git-file-ops">
											{staged
												? <button type="button" title="取消暂存" disabled={!!busy} onClick={() => void act("取消暂存", () => api.git.unstage(projectId, [file.path]))}>−</button>
												: <button type="button" title="暂存" disabled={!!busy} onClick={() => void act("暂存", () => api.git.stage(projectId, [file.path]))}>+</button>}
											{file.indexStatus !== "?" && <button type="button" title="丢弃工作区修改" className="is-danger" disabled={!!busy} onClick={() => void discard(file)}><Icon name="trash-2" className="size-3" /></button>}
										</div>
									</div>
								);
							})}
							{!changedCount && <p className="fw-git-empty-note">没有未提交的改动。</p>}
						</div>
						<div className="fw-git-commit">
							<textarea aria-label="提交信息" value={message} onChange={(e) => setMessage(e.target.value)} placeholder="提交信息（Ctrl+Enter 提交）" rows={3} disabled={!!busy} onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); } }} />
							<div className="fw-git-commit-actions">
								<Button size="sm" disabled={!!busy || generating || !model || !changedCount} onClick={() => void generateMessage()} title={model ? "使用当前会话模型根据改动生成提交信息" : "当前会话尚未选择模型"}><Icon name="sparkles" className="size-3.5" />{generating ? "生成中…" : "AI 生成"}</Button>
								<Button variant="primary" size="sm" disabled={!!busy || !message.trim() || !stagedCount} onClick={commit}><Icon name="check" className="size-3.5" />{busy === "提交" ? "提交中…" : `提交${stagedCount ? ` (${stagedCount})` : ""}`}</Button>
							</div>
						</div>
					</section>
					<section className="fw-git-branches">
						<header className="fw-git-section-head"><div><h2>本地分支</h2><span>{localBranches.length} 个分支 · {status?.remotes.length ?? 0} 个远端</span></div></header>
						<div className="fw-git-branch-list">
							{localBranches.map((branch) => <button key={branch.name} type="button" aria-current={branch.current ? "true" : undefined} disabled={!!busy || branch.current} onClick={() => void checkout(branch.name)} title={branch.current ? "当前分支" : `切换到 ${branch.name}`}><Icon name={branch.current ? "check" : "git-branch"} className="size-3.5" /><span>{branch.name}</span></button>)}
						</div>
					</section>
					<section className="fw-git-worktrees">
						<header className="fw-git-section-head"><div><h2>工作树</h2><span>{worktrees.length} 个 · 并行独立目录</span></div><Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void createWorktree()}><Icon name="plus" className="size-3.5" />新建</Button></header>
						<div className="fw-git-worktree-list">
							{worktrees.map((worktree) => (
								<div key={worktree.path} className={`fw-git-worktree ${worktree.main ? "is-main" : ""}`}>
									<div className="min-w-0 flex-1"><strong title={worktree.branch || "(detached HEAD)"}><Icon name="git-branch" className="size-3.5 shrink-0" />{worktree.branch || "(detached HEAD)"}{worktree.main && <span className="fw-git-worktree-badge">主</span>}{worktree.locked && <span className="fw-git-worktree-badge">锁定</span>}</strong><small title={worktree.path}>{worktree.path}</small></div>
									{!worktree.main && <div className="fw-git-worktree-ops"><Button size="sm" variant="ghost" disabled={!!busy} title="在 Git 工作台打开此工作树项目会话" onClick={() => openWorktree(worktree)}>打开</Button><Button size="sm" variant="ghost" disabled={!!busy} title="移除工作树" onClick={() => void removeWorktree(worktree)}><Icon name="trash-2" className="size-3.5" /></Button></div>}
								</div>
							))}
							{worktrees.length <= 1 && <p className="fw-git-empty-note">还没有额外工作树。新建工作树会基于当前 HEAD 创建新分支和独立目录，可用于并行会话开发。</p>}
						</div>
					</section>
				</aside>
				<section className="fw-git-main" aria-label="Git 内容">
					<div className="fw-git-tabs">
						<button type="button" aria-pressed={!selectedCommit && (!!selectedFile || commits.length === 0)} onClick={() => { setSelectedCommit(null); if (!selectedFile && status?.files[0]) setSelectedFile(status.files[0]); }}><Icon name="file-code" className="size-3.5" />文件差异</button>
						<button type="button" aria-pressed={!!selectedCommit || (!selectedFile && commits.length > 0)} onClick={() => { setSelectedCommit(commits[0] ?? null); if (commits[0]) loadCommit(commits[0]); setSelectedFile(null); }}><Icon name="list-tree" className="size-3.5" />提交历史 <span>{commits.length}</span></button>
					</div>
					<div className="fw-git-content">
						{selectedCommit ? (
							<>
								<header className="fw-git-content-head"><div><h3>{selectedCommit.subject || "(无提交信息)"}</h3><p><code>{selectedCommit.shortHash}</code> · {selectedCommit.author} · {formatDate(selectedCommit.date)}{selectedCommit.refs.length > 0 && <> · {selectedCommit.refs.join(" · ")}</>}</p></div></header>
								<div className="fw-git-diff">{diff ? <DiffRows diff={diff} /> : <p className="fw-git-empty-note">正在读取提交差异…</p>}</div>
							</>
						) : selectedFile ? (
							<>
								<header className="fw-git-content-head">
									<div><h3>{fileParts(selectedFile.path).name}</h3><p title={selectedFile.path}>{selectedFile.path} · {statusLabel(selectedFile)}{selectedFile.indexStatus !== " " && selectedFile.worktreeStatus !== " " ? "（已暂存 + 未暂存）" : stagedDiff ? "（已暂存）" : "（工作区）"}</p></div>
									{selectedFile.indexStatus !== " " && selectedFile.worktreeStatus !== " " && <div className="fw-git-diff-switch"><button type="button" aria-pressed={stagedDiff} onClick={() => setStagedDiff(true)}>已暂存</button><button type="button" aria-pressed={!stagedDiff} onClick={() => setStagedDiff(false)}>工作区</button></div>}
								</header>
								<div className="fw-git-diff">{diff ? <DiffRows diff={diff} /> : <p className="fw-git-empty-note">{selectedFile.indexStatus === "?" ? "未跟踪文件尚未暂存，暂存后可查看完整差异。" : "这个文件没有可显示的逐行差异（可能是空文件、二进制文件或状态变化）。"}</p>}</div>
							</>
						) : <p className="fw-git-empty-note">选择左侧改动文件或右侧提交记录查看差异。</p>}
					</div>
					<div className="fw-git-history">
						<header className="fw-git-section-head"><div><h2>提交历史</h2><span>最近 {commits.length} 条</span></div></header>
						<div className="fw-git-commit-list">
							{commits.map((commit) => <button key={commit.hash} type="button" aria-pressed={selectedCommit?.hash === commit.hash} onClick={() => { setSelectedFile(null); loadCommit(commit); }}>
								<span className="fw-git-graph-dot" aria-hidden="true" />
								<span className="min-w-0 flex-1"><strong>{commit.subject || "(无提交信息)"}</strong><small><code>{commit.shortHash}</code> · {commit.author} · {formatDate(commit.date)}{commit.refs.length > 0 && <> · {commit.refs.join(" · ")}</>}</small></span>
							</button>)}
							{!commits.length && <p className="fw-git-empty-note">还没有提交记录。</p>}
						</div>
					</div>
				</section>
			</div>
		</div>
	);
}
