import type { ProjectService } from "@shared/project-services";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, errorText } from "../../api/client";
import { projectName, useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Badge, Button, Input } from "../ui";

const LOG_REFRESH_MS = 2_000;

function isProjectPageOpen(projectId: string): boolean {
	const state = useApp.getState();
	return state.activeProjectId === projectId && state.terminalPanel && state.panelTab === "project-processes"
		&& state.view !== "remote" && state.view !== "welcome"
		&& state.projects.projects.some((project) => project.id === projectId && !project.hostId);
}

/** 当前可见查询单飞；请求期间的推送/唤醒合并为一次后续刷新。 */
function watchProject<T>(
	projectId: string,
	load: () => Promise<T>,
	onData: (data: T) => void,
	onError: (error: unknown) => void,
	pollDelay?: () => number | undefined,
) {
	let disposed = false;
	let loading = false;
	let queued = false;
	let timer: number | undefined;
	const visible = () => !disposed && !document.hidden && isProjectPageOpen(projectId);
	const refresh = async () => {
		if (!visible()) return;
		if (loading) {
			queued = true;
			return;
		}
		window.clearTimeout(timer);
		loading = true;
		try {
			const data = await load();
			if (visible() && !queued) onData(data);
		} catch (error) {
			if (visible() && !queued) onError(error);
		} finally {
			loading = false;
			const again = queued;
			queued = false;
			if (visible()) {
				if (again) void refresh();
				else {
					const delay = pollDelay?.();
					if (delay !== undefined) timer = window.setTimeout(() => void refresh(), delay);
				}
			}
		}
	};
	const onVisibility = () => {
		if (document.hidden) window.clearTimeout(timer);
		else void refresh();
	};
	document.addEventListener("visibilitychange", onVisibility);
	return {
		refresh,
		dispose() {
			disposed = true;
			window.clearTimeout(timer);
			document.removeEventListener("visibilitychange", onVisibility);
		},
	};
}

function ProjectProcessLog({ projectId, service }: { projectId: string; service: ProjectService }) {
	const { id, status } = service;
	const live = status !== "exited";
	const [text, setText] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const refresh = useRef<(() => Promise<void>) | null>(null);
	const liveRef = useRef(live);

	// 切换选中项一提交就注销旧日志。退出时在同一查询中排入最后一次读取。
	useLayoutEffect(() => {
		const watcher = watchProject(projectId, () => api.services.log(projectId, id), (log) => {
			setText(log);
			setError(null);
		}, (failure) => setError(errorText(failure)), () => liveRef.current ? LOG_REFRESH_MS : undefined);
		refresh.current = watcher.refresh;
		return () => {
			refresh.current = null;
			watcher.dispose();
		};
	}, [projectId, id]);
	useLayoutEffect(() => {
		liveRef.current = live;
		void refresh.current?.();
	}, [projectId, id, live]);

	return (
		<div className="flex min-h-0 flex-1 flex-col px-3 pb-2 text-[12px]">
			{error !== null && (
				<div className="flex items-start gap-2 text-err">
					<span role="alert" className="max-h-12 overflow-auto [overflow-wrap:anywhere]">读取日志失败：{error}</span>
					<button type="button" className="shrink-0 text-primary underline" onClick={() => void refresh.current?.()}>重试</button>
				</div>
			)}
			{text ? (
				<pre aria-label="进程日志" tabIndex={0} className="min-h-0 flex-1 overflow-auto font-mono leading-relaxed whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">{text}</pre>
			) : error === null ? (
				<p role="status" className="text-muted">{text === null ? "正在读取日志…" : "暂无日志。"}</p>
			) : null}
		</div>
	);
}

function LocalProjectProcesses({ projectId, name, path }: { projectId: string; name: string; path: string }) {
	const [services, setServices] = useState<ProjectService[] | null>(null);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [command, setCommand] = useState("");
	const [listError, setListError] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [action, setAction] = useState<"启动" | "停止" | null>(null);
	const busy = useRef(false);
	const refreshList = useRef<(() => Promise<void>) | null>(null);
	const selected = services?.find((service) => service.id === selectedId) ?? services?.[0];

	useEffect(() => {
		const watcher = watchProject(projectId, () => api.services.list(projectId), (list) => {
			setServices(list.filter((service) => service.projectId === projectId));
			setListError(null);
		}, (failure) => setListError(errorText(failure)));
		refreshList.current = watcher.refresh;
		const unsubscribe = api.onPush((push) => {
			if (push.type === "project_services_changed" && push.projectId === projectId) void watcher.refresh();
		});
		void watcher.refresh();
		return () => {
			refreshList.current = null;
			unsubscribe();
			watcher.dispose();
		};
	}, [projectId]);

	async function runAction(
		kind: "启动" | "停止",
		run: () => Promise<ProjectService | null>,
		confirm?: Parameters<typeof askConfirm>[0],
	) {
		const refresh = refreshList.current;
		if (!refresh || busy.current || !isProjectPageOpen(projectId)) return;
		busy.current = true;
		setAction(kind);
		setActionError(null);

		// 确认期间离开本页即失效；即使之后切回同一项目，也不能确认旧请求。
		let left = false;
		const unsubscribe = useApp.subscribe(() => { if (!isProjectPageOpen(projectId)) left = true; });
		const current = () => !left && refreshList.current === refresh && isProjectPageOpen(projectId);
		let attempted = false;
		try {
			if (confirm && !(await askConfirm(confirm))) return;
			if (!current()) return;
			attempted = true;
			const started = await run();
			if (current() && started?.projectId === projectId) {
				setSelectedId(started.id);
				setCommand("");
			}
		} catch (error) {
			if (current()) setActionError(`${kind}失败：${errorText(error)}`);
		} finally {
			unsubscribe();
			busy.current = false;
			if (refreshList.current === refresh) setAction(null);
			if (attempted && current()) void refresh();
		}
	}

	function stop(service: ProjectService) {
		if (service.projectId !== projectId || service.status !== "running") return;
		void runAction("停止", () => api.services.stop(projectId, service.id), {
			title: "停止项目进程？",
			message: `项目：${name}（${path}）\nPID：${service.pid}\n命令：${service.command}`,
			confirmLabel: "停止进程",
			danger: true,
		});
	}

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			<div className="shrink-0 border-b border-border px-3 py-2">
				<form className="flex items-center gap-2" onSubmit={(event) => {
					event.preventDefault();
					if (command.trim()) void runAction("启动", () => api.services.start(projectId, command));
				}}>
					<span className="max-w-[25%] shrink-0 truncate font-medium text-fg" title={path}>{name}</span>
					<Input className="h-8 min-w-0 font-mono" aria-label="前台服务命令" placeholder="前台命令，例如 npm run dev" autoComplete="off" spellCheck={false} value={command} disabled={action !== null} onChange={(event) => setCommand(event.target.value)} />
					<Button size="sm" variant="primary" type="submit" disabled={action !== null || !command.trim()}>{action === "启动" ? "启动中…" : "启动"}</Button>
					<Button size="sm" variant="ghost" onClick={() => void refreshList.current?.()}>刷新</Button>
				</form>
				<p className="mt-1 text-[11.5px] text-muted">在项目目录用 Windows CMD 或 POSIX sh 执行；仅支持无需交互的前台命令，不接管其他进程。</p>
				{actionError !== null && <p role="alert" className="mt-1 max-h-12 overflow-auto text-[12px] text-err [overflow-wrap:anywhere]">{actionError}</p>}
			</div>
			<div className="grid min-h-0 flex-1 grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
				<div className="min-w-0 overflow-auto border-r border-border" aria-label="进程列表">
					{listError !== null && <p role="alert" className="px-3 py-2 text-[12px] text-err [overflow-wrap:anywhere]">加载进程失败：{listError}</p>}
					{listError === null && !services?.length && <p role="status" className="px-3 py-2 text-[12px] text-muted">{services === null ? "正在加载进程…" : "本项目暂无受管理的进程。"}</p>}
					<ul>
						{services?.map((service) => (
							<li key={service.id}>
								<button type="button" aria-pressed={selected?.id === service.id} className="block w-full border-b border-border px-3 py-1.5 text-left hover:bg-panel-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary aria-pressed:bg-primary-soft" onClick={() => setSelectedId(service.id)}>
									<span className="block truncate font-mono text-[12px] text-fg" title={service.command}>{service.command}</span>
									<span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-muted">
										<Badge tone={service.status === "running" ? "ok" : service.status === "stopping" ? "warn" : "muted"}>
											{service.status === "running" ? "运行中" : service.status === "stopping" ? "停止中" : "已退出"}
										</Badge>
										<span>{service.source === "agent" ? "由 Agent 启动" : "手动启动"}</span>
										<span className="tabular-nums">PID {service.pid}</span>
										{service.status === "exited" && <span className="tabular-nums">退出码 {service.exitCode ?? "—"}</span>}
									</span>
								</button>
							</li>
						))}
					</ul>
				</div>
				{selected ? (
					<div className="flex min-h-0 min-w-0 flex-col">
						<div className="flex min-h-9 shrink-0 items-center justify-between gap-2 px-3 text-[12px]">
							<span className="truncate font-medium text-muted" title={selected.command}>进程日志 · PID {selected.pid}</span>
							{selected.status === "running" && <Button size="sm" variant="ghost" disabled={action !== null} onClick={() => stop(selected)}>停止</Button>}
						</div>
						<ProjectProcessLog key={selected.id} projectId={projectId} service={selected} />
					</div>
				) : <p className="px-3 py-2 text-[12px] text-muted">选中进程后可查看日志。</p>}
			</div>
		</div>
	);
}

export function ProjectProcessesTab() {
	const project = useApp((state) => state.projects.projects.find((item) => item.id === state.activeProjectId));
	if (!project || project.hostId) {
		return <p className="px-4 py-3 text-muted">项目进程仅支持本地项目。请先打开一个本地项目。</p>;
	}
	// 清除旧项目的命令、进程选择、日志和错误，避免首帧出现旧项目的数据。
	return <LocalProjectProcesses key={project.id} projectId={project.id} name={projectName(project)} path={project.path} />;
}
