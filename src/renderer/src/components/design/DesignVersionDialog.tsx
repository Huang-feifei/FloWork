import { useCallback, useEffect, useState } from "react";
import type { DesignVersionSummary } from "@shared/design";
import { api, errorText } from "../../api/client";
import { useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Icon } from "../Icon";
import { Button, Input, Modal } from "../ui";

function formatTime(value: number): string {
	return new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** 设计历史版本：手动保存当前源码快照，恢复前自动保存当前状态。 */
export function DesignVersionDialog({ projectId, name, onClose, onChanged }: { projectId: string; name: string; onClose: () => void; onChanged: () => void }) {
	const pushNotice = useApp((s) => s.pushNotice);
	const [versions, setVersions] = useState<DesignVersionSummary[] | null>(null);
	const [label, setLabel] = useState("");
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState("");

	const load = useCallback(async () => {
		try {
			setVersions(await api.design.versions.list(projectId, name));
			setError("");
		} catch (cause) { setError(errorText(cause)); setVersions([]); }
	}, [name, projectId]);

	useEffect(() => { void load(); }, [load]);

	const save = async () => {
		if (busy) return;
		setBusy("save"); setError("");
		try {
			const result = await api.design.versions.save(projectId, name, label.trim() || undefined);
			setVersions(result.versions);
			setLabel("");
			pushNotice("info", `已保存设计版本「${result.saved.label}」。`);
		} catch (cause) { setError(errorText(cause)); }
		finally { setBusy(null); }
	};

	const restore = async (version: DesignVersionSummary) => {
		if (busy) return;
		if (!(await askConfirm({ title: "恢复这个设计版本？", message: `将把「${name}」的 DESIGN.md、theme.css、design.json、frames、components 和模板许可恢复为「${version.label}」（${formatTime(version.createdAt)}，${version.fileCount} 个文件）。恢复前会自动保存当前状态为新的版本，不相关的项目文件不受影响。`, confirmLabel: "恢复版本", danger: true }))) return;
		setBusy(version.id); setError("");
		try {
			const result = await api.design.versions.restore(projectId, name, version.id);
			setVersions(result.versions);
			onChanged();
			pushNotice("info", `已恢复设计版本「${version.label}」${result.safetyVersionId ? "；恢复前状态已保存为新的版本" : ""}。`);
		} catch (cause) { setError(errorText(cause)); }
		finally { setBusy(null); }
	};

	return (
		<Modal title="设计版本历史" width="w-[680px]" onClose={onClose}
			footer={<><span className="mr-auto text-[11px] text-faint">最多保留最近 20 个版本 · 保存在设计目录 `.snapshots/design-versions`</span><Button onClick={onClose}>关闭</Button></>}>
			<div className="space-y-4">
				<div className="flex flex-wrap items-end gap-2 rounded-xl border border-border bg-panel-2 p-3">
					<label className="min-w-[180px] flex-1 text-xs text-muted">版本说明（可选）
						<Input aria-label="版本说明" className="mt-1.5" value={label} maxLength={80} onChange={(event) => setLabel(event.target.value)} placeholder="例如：完成首页初稿、调整配色前…" disabled={!!busy} />
					</label>
					<Button variant="primary" size="sm" disabled={!!busy} onClick={() => void save()}><Icon name="plus" className="size-3.5" />{busy === "save" ? "保存中…" : "保存当前版本"}</Button>
				</div>
				{error && <p role="alert" className="rounded-lg bg-err-soft px-3 py-2 text-xs text-err">{error}</p>}
				{versions === null ? <p role="status" className="py-6 text-center text-xs text-muted">正在读取版本历史…</p>
					: versions.length === 0 ? <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-xs leading-6 text-muted">还没有历史版本。点击「保存当前版本」记录当前设计源码；恢复旧版本前也会自动保存当前状态。</div>
					: <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border">
						{versions.map((version) => <li key={version.id} className="flex flex-wrap items-center gap-3 bg-surface-raised px-3 py-3">
							<div className="min-w-0 flex-1"><strong className="block truncate text-[13px] font-medium" title={version.label}>{version.label}</strong><small className="mt-1 block text-[11px] text-muted">{formatTime(version.createdAt)} · {version.fileCount} 个文件 · <code>{version.id}</code></small></div>
							<Button size="sm" disabled={!!busy} onClick={() => void restore(version)}><Icon name="undo" className="size-3.5" />{busy === version.id ? "恢复中…" : "恢复此版本"}</Button>
						</li>)}
					</ul>}
			</div>
		</Modal>
	);
}
