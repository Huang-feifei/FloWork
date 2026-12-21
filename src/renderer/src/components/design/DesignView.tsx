import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { create } from "zustand";
import type { DesignDocument } from "@shared/design";
import { api, errorText } from "../../api/client";
import { projectName, useApp } from "../../store";
import { Icon } from "../Icon";
import { PageHeading, WorkbenchEmpty } from "../PageHeading";
import { askText } from "../PromptDialog";
import { Badge, Button, Select } from "../ui";
import { askConfirm } from "../ConfirmDialog";
import { DesignCanvas } from "./DesignCanvas";
import { DesignFramePreview } from "./DesignFramePreview";
import { DesignTemplateGallery } from "./DesignTemplateGallery";
import { DesignVersionDialog } from "./DesignVersionDialog";
import { useDesignWorkspace } from "../../lib/design-selection";
import "./design.css";

type Load<T> = { status: "loading" } | { status: "ready"; value: T } | { status: "error"; detail: string };

// The canvas and compact inspector share one creation flow per project.
interface Creation { pending: boolean }
const useCreation = create<{ jobs: ReadonlyMap<string, Creation> }>(() => ({ jobs: new Map() }));

function releaseCreation(projectId: string, job: Creation) {
	const { jobs } = useCreation.getState();
	if (jobs.get(projectId) !== job) return;
	const next = new Map(jobs);
	next.delete(projectId);
	useCreation.setState({ jobs: next });
}

function isActiveLocalProject(projectId: string) {
	const { activeProjectId, projects } = useApp.getState();
	const project = projects.projects.find(p => p.id === projectId);
	return activeProjectId === projectId && !!project && !project.hostId && !project.missing;
}

function OpenDesign({ projectId, name, requestedFrame, revision, compact }: {
	projectId: string; name: string; requestedFrame: string | undefined; revision: number; compact: boolean;
}) {
	const [load, setLoad] = useState<Load<DesignDocument>>({ status: "loading" });
	const filesVersion = useApp(s => s.filesVersion);
	useEffect(() => {
		let active = true;
		void api.design.read(projectId, name).then(
			(value) => { if (active) setLoad({ status: "ready", value }); },
			(error) => { if (active) setLoad({ status: "error", detail: errorText(error) }); },
		);
		return () => { active = false; };
	}, [projectId, name, revision, filesVersion]);
	if (load.status === "loading") return <div className="fw-design-loading" role="status">正在读取设计文档…</div>;
	if (load.status === "error") return <WorkbenchEmpty icon="palette" title="无法打开设计文档" detail={load.detail} />;
	const frame = load.value.frames.find(item => item.id === requestedFrame) ?? load.value.frames[0];
	if (!frame) return <WorkbenchEmpty icon="palette" title="没有可显示的画框" detail="这份设计文档没有有效的画框。" />;
	const select = (id: string) => useDesignWorkspace.getState().select(projectId, name, id);
	return <div className="fw-design-open" data-compact={compact}>
		{compact ? <div className="fw-design-compact-frame">
			<Select aria-label="设计画框" value={frame.id} onChange={event => select(event.target.value)}>
				{load.value.frames.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
			</Select>
		</div> : <DesignCanvas source={{ projectId, name }} document={load.value} selected={frame.id} select={select} />}
		<DesignFramePreview target={{ projectId, name, frameId: frame.id }} frame={frame} compact={compact} />
	</div>;
}

function ProjectDesign({ projectId, label, compact }: { projectId: string; label: string; compact: boolean }) {
	const [load, setLoad] = useState<Load<string[]>>({ status: "loading" });
	const selection = useDesignWorkspace(s => s.selected[projectId]);
	const [revision, setRevision] = useState(0);
	const ownedJob = useRef<Creation | null>(null);
	const [gallery, setGallery] = useState<{ job: Creation; trigger: HTMLButtonElement; mode: "create" | "apply" } | null>(null);
	const [versionsOpen, setVersionsOpen] = useState(false);
	const importInput = useRef<HTMLInputElement>(null);
	const [systemState, setSystemState] = useState<{ templateId: string | null; backupAvailable: boolean; frameCount: number } | null>(null);
	const creating = useCreation(s => s.jobs.has(projectId));
	const filesVersion = useApp(s => s.filesVersion);
	useEffect(() => {
		let active = true;
		void api.design.list(projectId).then(
			(value) => { if (active) setLoad({ status: "ready", value }); },
			(error) => { if (active) setLoad({ status: "error", detail: errorText(error) }); },
		);
		return () => { active = false; };
	}, [projectId, revision, filesVersion]);

	useLayoutEffect(() => () => {
		const job = ownedJob.current;
		ownedJob.current = null;
		// A create RPC cannot be cancelled. Keep its lock until it settles, but ignore stale UI results.
		if (job && !job.pending) releaseCreation(projectId, job);
	}, [projectId]);

	const beginCreation = () => {
		const { jobs } = useCreation.getState();
		if (jobs.has(projectId) || !isActiveLocalProject(projectId)) return;
		const job: Creation = { pending: false };
		ownedJob.current = job;
		useCreation.setState({ jobs: new Map(jobs).set(projectId, job) });
		return job;
	};
	const ownsCreation = (job: Creation) => ownedJob.current === job && isActiveLocalProject(projectId);
	const endCreation = (job: Creation) => {
		if (ownedJob.current === job) ownedJob.current = null;
		releaseCreation(projectId, job);
	};
	const importDesign = async (job: Creation, name: string, dataBase64: string) => {
		if (!ownsCreation(job) || job.pending) return false;
		job.pending = true;
		try {
			const created = await api.design.import(projectId, name, dataBase64);
			if (!isActiveLocalProject(projectId)) return false;
			if (ownedJob.current !== job) { useApp.getState().refreshFiles(); return false; }
			useDesignWorkspace.getState().select(projectId, created.name, created.frameId);
			setLoad(prev => ({ status: "ready", value: [...new Set([...(prev.status === "ready" ? prev.value : []), created.name])].sort((a, b) => a.localeCompare(b)) }));
			setRevision(v => v + 1);
			useApp.getState().refreshFiles();
			return true;
		} finally {
			job.pending = false;
			if (ownedJob.current !== job) releaseCreation(projectId, job);
		}
	};
	const readFileBase64 = (file: File): Promise<string> => new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => { const text = String(reader.result || ""); resolve(text.slice(text.indexOf(",") + 1)); };
		reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
		reader.readAsDataURL(file);
	});
	const exportArchive = async () => {
		if (!selected) return;
		try {
			const archive = await api.design.export(projectId, selected);
			const binary = atob(archive.dataBase64);
			const bytes = new Uint8Array(binary.length);
			for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
			const url = URL.createObjectURL(new Blob([bytes], { type: "application/zip" }));
			const link = document.createElement("a");
			link.href = url; link.download = archive.filename; document.body.append(link); link.click(); link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 5000);
			useApp.getState().pushNotice("info", `已导出 ${archive.filename}（${Math.max(1, Math.round(archive.bytes / 1024))} KB）。`);
		} catch (error) { useApp.getState().pushNotice("error", errorText(error)); }
	};
	const pickImportArchive = async (file: File | undefined) => {
		if (!file || creating) return;
		if (file.size > 32 * 1024 * 1024) { useApp.getState().pushNotice("warning", "导入包不能超过 32 MB。"); return; }
		const job = beginCreation();
		if (!job) return;
		try {
			const dataBase64 = await readFileBase64(file);
			if (!ownsCreation(job)) return;
			const baseName = file.name.replace(/\.vetdz$/i, "").trim() || "导入的设计";
			const name = await askText({ title: "导入 .vetdz 设计", defaultValue: baseName, placeholder: "导入后的设计名称" });
			if (name !== null && ownsCreation(job)) {
				if (await importDesign(job, name, dataBase64)) useApp.getState().pushNotice("info", `已导入设计「${name.trim()}」。`);
			}
		} catch (error) { if (ownsCreation(job)) useApp.getState().pushNotice("error", errorText(error)); }
		finally { endCreation(job); }
	};
	const createDesign = async (job: Creation, name: string, templateId?: string) => {
		if (!ownsCreation(job) || job.pending) return false;
		job.pending = true;
		try {
			const created = await api.design.create(projectId, name, templateId);
			if (!isActiveLocalProject(projectId)) return false;
			if (ownedJob.current !== job) {
				// Another view of this project may still be open; update its list, not its selection.
				useApp.getState().refreshFiles();
				return false;
			}
			useDesignWorkspace.getState().select(projectId, created.name, created.frameId);
			setLoad(prev => ({ status: "ready", value: [...new Set([...(prev.status === "ready" ? prev.value : []), created.name])].sort((a, b) => a.localeCompare(b)) }));
			setRevision(v => v + 1);
			useApp.getState().refreshFiles();
			return true;
		} finally {
			job.pending = false;
			if (ownedJob.current !== job) releaseCreation(projectId, job);
		}
	};
	const createBlank = async () => {
		const job = beginCreation();
		if (!job) return;
		try {
			const input = await askText({ title: "新建设计", placeholder: "例如：产品控制台（自动添加 .vetd）" });
			if (input !== null) await createDesign(job, input);
		} catch (error) {
			if (ownsCreation(job)) useApp.getState().pushNotice("error", errorText(error));
		} finally { endCreation(job); }
	};
	const openGallery = (trigger: HTMLButtonElement, mode: "create" | "apply") => {
		const job = beginCreation();
		if (job) setGallery({ job, trigger, mode });
	};
	const closeGallery = (job: Creation) => {
		if (ownedJob.current !== job || job.pending) return;
		setGallery(null);
		endCreation(job);
	};

	const names = load.status === "ready" ? load.value : [];
	const selected = selection && names.includes(selection.name) ? selection.name : names[0];

	useEffect(() => {
		if (!selected) { setSystemState(null); return; }
		let active = true;
		void api.design.system(projectId, selected).then(
			(state) => { if (active) setSystemState(state); },
			() => { if (active) setSystemState(null); },
		);
		return () => { active = false; };
	}, [projectId, selected, revision, filesVersion]);

	const applyTemplate = async (job: Creation, templateId: string): Promise<boolean> => {
		if (!selected || !ownsCreation(job) || job.pending) return false;
		const current = systemState;
		const message = `项目：${label}\n设计：${selected}\n\n将写入选中的 DESIGN.md，并先备份现有 theme.css、DESIGN.md、frames 和 components。`
			+ (current && current.frameCount > 0
				? `\n当前有 ${current.frameCount} 个画框：不会直接重写视觉代码，而是把按规范重设的提示加入会话输入框，由你检查后发送。`
				: "\n当前设计没有画框：会直接写入规范与主题色。");
		if (!(await askConfirm({ title: "应用设计体系？", message, confirmLabel: "应用设计体系" }))) return false;
		if (!ownsCreation(job)) return false;
		job.pending = true;
		try {
			const result = await api.design.applyTemplate(projectId, selected, templateId);
			if (!isActiveLocalProject(projectId)) return false;
			if (ownedJob.current !== job) {
				useApp.getState().refreshFiles();
				return false;
			}
			setSystemState({ templateId: result.templateId, backupAvailable: result.backupAvailable, frameCount: result.frameCount });
			setRevision(v => v + 1);
			useApp.getState().refreshFiles();
			if (result.mode === "restyle" && result.prompt) {
				let app = useApp.getState();
				if (!app.handleId) {
					await app.openSessionIn(projectId).catch(() => undefined);
					app = useApp.getState();
				}
				if (app.handleId && app.activeProjectId === projectId) {
					app.insertIntoPrompt(result.prompt);
					app.openRightPanel("design");
					app.pushNotice("info", "设计体系规范已写入并完成备份；重设提示已加入输入框，请检查后发送。");
				} else {
					app.pushNotice("info", "设计体系规范已写入并完成备份。请打开会话后让 AI 按规范重设画框。");
				}
			} else {
				useApp.getState().pushNotice("info", "已应用设计体系并写入主题样式。");
			}
			return true;
		} finally {
			job.pending = false;
			if (ownedJob.current !== job) releaseCreation(projectId, job);
		}
	};

	const restoreBackup = async (job: Creation): Promise<void> => {
		if (!selected || !ownsCreation(job) || job.pending) return;
		if (!(await askConfirm({ title: "还原应用前备份？", message: `将恢复「${selected}」在应用设计体系前的 theme.css、DESIGN.md、frames 和 components。应用体系后新增或修改的画框源码会被还原。`, confirmLabel: "还原备份", danger: true }))) return;
		if (!ownsCreation(job)) return;
		job.pending = true;
		try {
			const state = await api.design.restoreBackup(projectId, selected);
			if (!isActiveLocalProject(projectId) || ownedJob.current !== job) return;
			setSystemState(state);
			setRevision(v => v + 1);
			useApp.getState().refreshFiles();
			useApp.getState().pushNotice("info", "已还原应用设计体系前的备份。");
		} finally {
			job.pending = false;
			if (ownedJob.current !== job) releaseCreation(projectId, job);
		}
	};

	const controls = <>
		{selected && <Select className="fw-design-select" aria-label="设计文档" value={selected} onChange={(event) => useDesignWorkspace.getState().select(projectId, event.target.value)}>
			{names.map((name) => <option key={name} value={name}>{name}</option>)}
		</Select>}
		<Button size="sm" title="刷新设计文档与快照" aria-label="刷新设计文档与快照" onClick={() => setRevision(v => v + 1)}>
			<Icon name="refresh" className="size-3.5" />{!compact && " 刷新"}
		</Button>
		<Button size="sm" variant="primary" title="新建设计" aria-label="新建设计" disabled={creating} onClick={() => void createBlank()}>
			<Icon name="plus" className="size-3.5" />{!compact && " 新建设计"}
		</Button>
		<Button size="sm" title="从模板新建" aria-label="从模板新建" aria-haspopup="dialog" disabled={creating} onClick={event => openGallery(event.currentTarget, "create")}>
			<Icon name="palette" className="size-3.5" />{!compact && " 从模板新建"}
		</Button>
		{selected && <Button size="sm" title="设计体系" aria-label="设计体系" aria-haspopup="dialog" disabled={creating} onClick={event => openGallery(event.currentTarget, "apply")}>
			<Icon name="sparkles" className="size-3.5" />{!compact && " 设计体系"}
		</Button>}
		{selected && <Button size="sm" title="版本历史" aria-label="版本历史" aria-haspopup="dialog" disabled={creating} onClick={() => setVersionsOpen(true)}>
			<Icon name="clock" className="size-3.5" />{!compact && " 版本"}
		</Button>}
		{selected && <Button size="sm" title="导出 .vetdz" aria-label="导出 .vetdz" disabled={creating} onClick={() => void exportArchive()}>
			<Icon name="download" className="size-3.5" />{!compact && " 导出"}
		</Button>}
		<Button size="sm" title="导入 .vetdz" aria-label="导入 .vetdz" disabled={creating} onClick={() => importInput.current?.click()}>
			<Icon name="upload" className="size-3.5" />{!compact && " 导入"}
		</Button>
		<input ref={importInput} type="file" accept=".vetdz,application/zip" className="hidden" aria-label="选择要导入的 .vetdz 文件" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; void pickImportArchive(file); }} />
	</>;
	return <>
		{compact ? <div className="fw-design-compact-controls">{controls}</div> : <PageHeading icon="palette" title="设计画布"
			detail={<span className="fw-design-heading-detail"><span className="truncate" title={label}>{label}</span><Badge>本地设计</Badge></span>}
			actions={controls} />}
		{load.status === "error" ? <WorkbenchEmpty icon="palette" title="无法读取项目设计" detail={load.detail} />
			: load.status === "loading" ? <div className="fw-design-loading" role="status">正在查找设计文档…</div>
			: selected ? <OpenDesign key={selected} name={selected} projectId={projectId} requestedFrame={selection?.name === selected ? selection.frameId : undefined} revision={revision} compact={compact} />
			: <WorkbenchEmpty icon="palette" title="没有找到设计文档" detail="新建空白设计或从模板开始，也可以把已有 .vetd 文件夹放到项目根目录再刷新。" />}
		{versionsOpen && selected && <DesignVersionDialog projectId={projectId} name={selected} onClose={() => setVersionsOpen(false)} onChanged={() => { setRevision(v => v + 1); useApp.getState().refreshFiles(); }} />}
		{gallery && <DesignTemplateGallery projectLabel={label} trigger={gallery.trigger} mode={gallery.mode}
			currentTemplateId={gallery.mode === "apply" ? systemState?.templateId ?? null : null}
			backupAvailable={gallery.mode === "apply" && !!systemState?.backupAvailable}
			onClose={() => closeGallery(gallery.job)}
			onCreate={gallery.mode === "create" ? async (name, templateId) => {
				if (await createDesign(gallery.job, name, templateId)) closeGallery(gallery.job);
			} : undefined}
			onApply={gallery.mode === "apply" ? async (templateId) => {
				if (await applyTemplate(gallery.job, templateId)) closeGallery(gallery.job);
			} : undefined}
			onRestore={gallery.mode === "apply" ? () => restoreBackup(gallery.job) : undefined} />}
	</>;
}

export function DesignView({ compact = false }: { compact?: boolean }) {
	const project = useApp((s) => s.projects.projects.find((p) => p.id === s.activeProjectId));
	return <div className="fw-design-view" data-compact={compact}>
		{project && !project.hostId && !project.missing ? <ProjectDesign key={project.id} projectId={project.id} label={projectName(project)} compact={compact} /> : <>
			{!compact && <PageHeading icon="palette" title="设计画布" />}
			<WorkbenchEmpty icon="folder-open" title={project?.hostId ? "设计画布仅支持本地项目" : "先打开一个本地项目"}
				detail="FloWork 可以新建或打开项目根目录下的 .vetd 设计。"
				actions={!compact && <Button onClick={() => useApp.getState().setView("chat")}>返回会话</Button>} />
		</>}
	</div>;
}
