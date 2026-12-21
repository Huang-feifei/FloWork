import { useCallback, useEffect, useState } from "react";
import type { CheckpointSummary } from "@shared/checkpoints";
import { api, errorText } from "../../api/client";
import { useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Icon } from "../Icon";
import { Button } from "../ui";

function formatTime(value: number): string {
	return new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** 会话检查点：展示每轮 AI 修改前备份的文件，并可一键恢复。 */
export function CheckpointsPanel() {
	const sessionId = useApp((s) => s.state?.sessionId);
	const projectId = useApp((s) => s.activeProjectId);
	const project = useApp((s) => s.projects.projects.find((item) => item.id === s.activeProjectId));
	const filesVersion = useApp((s) => s.filesVersion);
	const pushNotice = useApp((s) => s.pushNotice);
	const refreshFiles = useApp((s) => s.refreshFiles);
	const [items, setItems] = useState<CheckpointSummary[] | null>(null);
	const [error, setError] = useState("");
	const [restoring, setRestoring] = useState<string | null>(null);

	const load = useCallback(async () => {
		if (!sessionId || project?.hostId) { setItems([]); return; }
		try {
			const next = await api.checkpoints.list(sessionId);
			setItems(next);
			setError("");
		} catch (cause) { setError(errorText(cause)); }
	}, [project?.hostId, sessionId]);

	useEffect(() => { void load(); }, [load, filesVersion]);

	const restore = async (checkpoint: CheckpointSummary) => {
		if (!projectId || !sessionId || restoring) return;
		const ok = await askConfirm({
			title: "恢复到这个检查点？",
			message: `将恢复「${checkpoint.title}」修改前的 ${checkpoint.files.length} 个文件；AI 之后新建的文件会被移除。恢复前会自动保存当前状态作为安全备份，不相关的文件和当前会话记录不受影响。`,
			confirmLabel: "恢复检查点",
			danger: true,
		});
		if (!ok) return;
		setRestoring(checkpoint.id);
		setError("");
		try {
			const result = await api.checkpoints.restore(projectId, sessionId, checkpoint.id);
			refreshFiles();
			await load();
			pushNotice("info", `已恢复 ${result.restored} 个文件${result.removed ? `，移除 ${result.removed} 个新建文件` : ""}${result.safetyCheckpointId ? "；恢复前状态已保存为新的检查点" : ""}。`);
		} catch (cause) { setError(errorText(cause)); }
		finally { setRestoring(null); }
	};

	if (!sessionId) return <div className="fw-checkpoints-empty">打开本地会话后，这里会列出每轮 AI 修改前的文件检查点。</div>;
	if (project?.hostId) return <div className="fw-checkpoints-empty">AI 修改检查点仅支持本地项目。</div>;
	if (items === null) return <div className="fw-checkpoints-empty" role="status">正在读取检查点…</div>;

	return (
		<div className="fw-checkpoints">
			<div className="fw-checkpoints-head">
				<div><h3>AI 修改检查点</h3><p>每次用户消息开始时建立；恢复会先自动备份当前状态。</p></div>
				<Button size="sm" variant="ghost" onClick={() => void load()} title="刷新检查点"><Icon name="refresh" className="size-3.5" /></Button>
			</div>
			{error && <p role="alert" className="fw-checkpoints-error">{error}</p>}
			{items.length === 0 ? <div className="fw-checkpoints-empty">本会话还没有可恢复的修改。AI 通过 write / edit 修改文件前，会自动保存原文件。</div> : (
				<ul className="fw-checkpoints-list">
					{items.map((checkpoint) => (
						<li key={checkpoint.id} className="fw-checkpoint-card">
							<div className="fw-checkpoint-heading">
								<div className="min-w-0"><strong title={checkpoint.title}>{checkpoint.title}</strong><small>{formatTime(checkpoint.createdAt)} · {checkpoint.files.length} 个文件</small></div>
							</div>
							<ul className="fw-checkpoint-files">
								{checkpoint.files.map((file) => (
									<li key={file.path} title={file.path}><Icon name="file-code" className="size-3.5 shrink-0" /><span className="min-w-0 flex-1 truncate">{file.path}</span><span className="fw-checkpoint-kind">{file.existed ? "恢复原文件" : "删除新建"}</span></li>
								))}
							</ul>
							<Button size="sm" disabled={!!restoring} onClick={() => void restore(checkpoint)} className="fw-checkpoint-restore"><Icon name="undo" className="size-3.5" />{restoring === checkpoint.id ? "正在恢复…" : "恢复到此检查点"}</Button>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
