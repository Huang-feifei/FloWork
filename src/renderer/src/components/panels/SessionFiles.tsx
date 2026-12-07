/** 会话文件：本会话读取、修改、新建过的文件 */
import { useMemo } from "react";
import { collectSessionFiles, isInsideWorkspace, type SessionFile } from "../../lib/session-files";
import { artifactKind, collectTurnArtifacts } from "../../lib/artifacts";
import { useApp } from "../../store";
import { Icon } from "../Icon";

export function SessionFiles() {
	const messages = useApp((s) => s.messages);
	const cwd = useApp((s) => s.cwd);
	const preview = useApp((s) => s.preview);
	const { openPreview, insertIntoPrompt } = useApp.getState();
	const files = useMemo(() => collectSessionFiles(messages, cwd), [messages, cwd]);
	const artifacts = useMemo(() => collectTurnArtifacts(messages, cwd), [messages, cwd]);
	const artifactPaths = new Set(artifacts.map(f => f.path.toLowerCase()));
	const changedFiles = files.filter(f => f.changes.some(c => !c.isError));
	const newFiles = changedFiles.filter(f => artifactPaths.has(f.path.toLowerCase()));
	const otherChanges = changedFiles.filter(f => !artifactPaths.has(f.path.toLowerCase()));
	const readOnly = files.filter(f => f.reads > 0 && !f.changes.some(c => !c.isError));

	const totals = changedFiles.reduce((t, f) => ({ added: t.added + f.added, removed: t.removed + f.removed }), {
		added: 0,
		removed: 0,
	});

	const row = (f: SessionFile, artifact = false) => {
		const inside = isInsideWorkspace(f.path);
		const name = f.path.split("/").pop() ?? f.path;
		const dir = f.path.slice(0, f.path.length - name.length).replace(/\/$/, "");
		const changed = f.changes.some((c) => !c.isError);
		const kind = artifact ? artifactKind(f.path) : null;
		return (
			<div
				key={f.path}
				className={`group relative flex min-h-11 items-center gap-2 rounded-md px-2 py-2 ${preview === f.path ? "bg-primary-soft" : "hover:bg-panel-2"}`}
			>
				<button
					type="button"
					disabled={!inside}
					onClick={() => openPreview(f.path)}
					className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default"
					title={inside ? f.path : `${f.path}（工作区外，无法预览）`}
				>
					<Icon name={kind === "图片" ? "image" : changed ? "file-code" : "files"} className="size-4 shrink-0 text-muted" />
					<span className="min-w-0 flex-1">
						<span className="block truncate leading-5">{name}</span>
						{dir && <span className="block truncate text-[11px] leading-4 text-muted">{dir}</span>}
					</span>
				</button>
				<span className="shrink-0 text-[11px] group-focus-within:invisible group-hover:invisible">
					{artifact ? <span className="rounded bg-panel-2 px-1.5 py-0.5 text-muted">{kind ?? "新建"}</span> : changed ? (
						<>
							<span className="tabular-nums text-diff-add-fg">+{f.added}</span> <span className="tabular-nums text-diff-del-fg">−{f.removed}</span>
						</>
					) : (
						<span className="text-muted">读取 {f.reads} 次</span>
					)}
				</span>
				<button
					type="button"
					onClick={() => insertIntoPrompt(f.path)}
					title="把路径引用到输入框"
					className="absolute right-2 rounded-md px-2 py-0.5 text-[11.5px] text-primary-strong opacity-0 hover:bg-primary-soft focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100"
				>
					引用
				</button>
			</div>
		);
	};

	return (
		<div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 text-[12.5px] leading-6">
			{newFiles.length > 0 && (
				<section className="mb-2" aria-label="本轮产物">
					<div className="flex h-8 items-center px-2 text-[11.5px] font-semibold text-muted">本轮产物 · {newFiles.length}</div>
					{newFiles.map(f => row(f, true))}
				</section>
			)}
			{changedFiles.length === 0 && readOnly.length === 0 && <div className="px-3 text-muted">本会话还没有成功读取或修改文件</div>}
			{changedFiles.length > 0 && (
				<>
					<div className="flex h-8 items-center px-2 text-[11.5px] font-semibold text-muted">
						<span className="flex-1">已修改 {changedFiles.length} 个文件{newFiles.length > 0 ? "（含产物）" : ""}</span>
						<span className="font-medium tabular-nums text-diff-add-fg">+{totals.added}</span>&nbsp;<span className="font-medium tabular-nums text-diff-del-fg">−{totals.removed}</span>
					</div>
					{otherChanges.map(f => row(f))}
				</>
			)}
			{readOnly.length > 0 && (
				<>
					<div className="mt-3 flex h-8 items-center px-2 text-[11.5px] font-semibold text-muted">只读取过 {readOnly.length} 个文件</div>
					{readOnly.map(f => row(f))}
				</>
			)}
			{(changedFiles.length > 0 || readOnly.length > 0) && (
				<div className="mt-2 border-t border-border px-2 pt-2 text-[11.5px] leading-5 text-faint">
					本轮产物是当前轮次确认新建的工作区文件。只统计 read / write / edit；通过命令生成的文件请到「项目文件」查看。
				</div>
			)}
		</div>
	);
}
