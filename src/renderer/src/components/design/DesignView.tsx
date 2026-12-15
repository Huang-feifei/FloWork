import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { create } from "zustand";
import type { DesignDocument } from "@shared/design";
import { api, errorText } from "../../api/client";
import { projectName, useApp } from "../../store";
import { Icon } from "../Icon";
import { PageHeading, WorkbenchEmpty } from "../PageHeading";
import { askText } from "../PromptDialog";
import { Badge, Button, Select } from "../ui";
import { DesignCanvas } from "./DesignCanvas";
import { DesignFramePreview } from "./DesignFramePreview";
import { DesignTemplateGallery } from "./DesignTemplateGallery";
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
	const [gallery, setGallery] = useState<{ job: Creation; trigger: HTMLButtonElement } | null>(null);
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
	const openGallery = (trigger: HTMLButtonElement) => {
		const job = beginCreation();
		if (job) setGallery({ job, trigger });
	};
	const closeGallery = (job: Creation) => {
		if (ownedJob.current !== job || job.pending) return;
		setGallery(null);
		endCreation(job);
	};

	const names = load.status === "ready" ? load.value : [];
	const selected = selection && names.includes(selection.name) ? selection.name : names[0];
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
		<Button size="sm" title="从模板新建" aria-label="从模板新建" aria-haspopup="dialog" disabled={creating} onClick={event => openGallery(event.currentTarget)}>
			<Icon name="palette" className="size-3.5" />{!compact && " 从模板新建"}
		</Button>
	</>;
	return <>
		{compact ? <div className="fw-design-compact-controls">{controls}</div> : <PageHeading icon="palette" title="设计画布"
			detail={<span className="fw-design-heading-detail"><span className="truncate" title={label}>{label}</span><Badge>本地设计</Badge></span>}
			actions={controls} />}
		{load.status === "error" ? <WorkbenchEmpty icon="palette" title="无法读取项目设计" detail={load.detail} />
			: load.status === "loading" ? <div className="fw-design-loading" role="status">正在查找设计文档…</div>
			: selected ? <OpenDesign key={selected} name={selected} projectId={projectId} requestedFrame={selection?.name === selected ? selection.frameId : undefined} revision={revision} compact={compact} />
			: <WorkbenchEmpty icon="palette" title="没有找到设计文档" detail="新建空白设计或从模板开始，也可以把已有 .vetd 文件夹放到项目根目录再刷新。" />}
		{gallery && <DesignTemplateGallery projectLabel={label} trigger={gallery.trigger} onClose={() => closeGallery(gallery.job)}
			onCreate={async (name, templateId) => {
				if (await createDesign(gallery.job, name, templateId)) closeGallery(gallery.job);
			}} />}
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
