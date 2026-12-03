import { useEffect, useState } from "react";
import type { DesignDocument } from "@shared/design";
import { api, errorText } from "../../api/client";
import { projectName, useApp } from "../../store";
import { Icon } from "../Icon";
import { PageHeading, WorkbenchEmpty } from "../PageHeading";
import { Badge, Button, Select } from "../ui";
import { DesignCanvas } from "./DesignCanvas";
import "./design.css";

type Load<T> = { status: "loading" } | { status: "ready"; value: T } | { status: "error"; detail: string };

function OpenDesign({ projectId, name }: { projectId: string; name: string }) {
	const [load, setLoad] = useState<Load<DesignDocument>>({ status: "loading" });
	useEffect(() => {
		let active = true;
		void api.design.read(projectId, name).then(
			(value) => { if (active) setLoad({ status: "ready", value }); },
			(error) => { if (active) setLoad({ status: "error", detail: errorText(error) }); },
		);
		return () => { active = false; };
	}, [projectId, name]);
	if (load.status === "loading") return <div className="fw-design-loading" role="status">正在读取设计文档…</div>;
	if (load.status === "error") return <WorkbenchEmpty icon="palette" title="无法打开设计文档" detail={load.detail} />;
	if (!load.value.frames.length) return <WorkbenchEmpty icon="palette" title="没有可显示的画框" detail="这份设计文档没有有效的画框。" />;
	return <DesignCanvas source={{ projectId, name }} document={load.value} />;
}

function ProjectDesign({ projectId, label }: { projectId: string; label: string }) {
	const [load, setLoad] = useState<Load<string[]>>({ status: "loading" });
	const [requested, setRequested] = useState("");
	const [revision, setRevision] = useState(0);
	useEffect(() => {
		let active = true;
		void api.design.list(projectId).then(
			(value) => { if (active) setLoad({ status: "ready", value }); },
			(error) => { if (active) setLoad({ status: "error", detail: errorText(error) }); },
		);
		return () => { active = false; };
	}, [projectId, revision]);

	const names = load.status === "ready" ? load.value : [];
	const selected = names.includes(requested) ? requested : names[0];
	return <>
		<PageHeading icon="palette" title="设计画布" detail={<span className="fw-design-heading-detail"><span className="truncate" title={label}>{label}</span><Badge>只读快照</Badge></span>}
			actions={<>
				{selected && <Select className="fw-design-select" aria-label="设计文档" value={selected} onChange={(event) => setRequested(event.target.value)}>
					{names.map((name) => <option key={name} value={name}>{name}</option>)}
				</Select>}
				<Button size="sm" title="刷新设计文档与快照" onClick={() => { setLoad({ status: "loading" }); setRevision((value) => value + 1); }}>
					<Icon name="refresh" className="size-3.5" /> 刷新
				</Button>
			</>} />
		{load.status === "error" ? <WorkbenchEmpty icon="palette" title="无法读取项目设计" detail={load.detail} />
			: load.status === "loading" ? <div className="fw-design-loading" role="status">正在查找设计文档…</div>
			: selected ? <OpenDesign key={selected} name={selected} projectId={projectId} />
			: <WorkbenchEmpty icon="palette" title="没有找到设计文档" detail="把包含 design.json 的 .vetd 文件夹放到项目根目录，再点击刷新。不会执行其中的代码。" />}
	</>;
}

export function DesignView() {
	const project = useApp((s) => s.projects.projects.find((p) => p.id === s.activeProjectId));
	return <div className="fw-design-view">
		{project && !project.hostId && !project.missing ? <ProjectDesign key={project.id} projectId={project.id} label={projectName(project)} /> : <>
			<PageHeading icon="palette" title="设计画布" />
			<WorkbenchEmpty icon="folder-open" title={project?.hostId ? "设计画布仅支持本地项目" : "先打开一个本地项目"}
				detail="FloWork 可以查看项目根目录下的 .vetd 文档和已经保存的快照。"
				actions={<Button onClick={() => useApp.getState().setView("chat")}>返回会话</Button>} />
		</>}
	</div>;
}
