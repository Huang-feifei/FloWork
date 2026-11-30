import { useEffect, useMemo, useState } from "react";
import type { DiscoveredProject, ModelEntry, ShellInfo } from "@shared/protocol";
import { api } from "../../api/client";
import { projectName, useApp } from "../../store";
import { Icon } from "../Icon";
import { isMac } from "../../lib/desktop";
import { Button } from "../ui";

function CheckRow({ ok, label, children }: { ok: boolean; label: string; children: React.ReactNode }) {
	return <div className="fw-home-check">
		<span className={`size-1.5 shrink-0 rounded-full ${ok ? "bg-ok" : "bg-warn"}`} aria-hidden="true" />
		<span className="whitespace-nowrap font-medium">{label}</span>
		<span className="min-w-0 flex-1 truncate text-right text-muted">{children}</span>
	</div>;
}

export function WelcomeView() {
	const info = useApp((s) => s.info);
	const projects = useApp((s) => s.projects.projects);
	const { addProjects, setView, openProject } = useApp.getState();
	const recentProject = [...projects].filter((project) => !project.missing).sort((a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0))[0];

	const [shell, setShell] = useState<ShellInfo | null>(null);
	const [available, setAvailable] = useState<ModelEntry[]>([]);
	const [found, setFound] = useState<DiscoveredProject[] | null>(null);
	const [checked, setChecked] = useState<Set<string>>(new Set());
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		void api
			.service({ type: "get_shell_info" })
			.then(setShell)
			.catch(() => setShell(null));
		void api
			.service({ type: "list_models", availableOnly: true })
			.then((list) => setAvailable(list.slice(0, 6)))
			.catch(() => setAvailable([]));
		void api.projects
			.discover()
			.then((list) => {
				setFound(list);
				setChecked(new Set(list.filter((p) => p.exists).slice(0, 2).map((p) => p.path)));
			})
			.catch(() => setFound([]));
	}, []);

	/** 已配置凭据的供应商，及各自可用的模型数量 */
	const providerSummary = useMemo(() => {
		const byProvider = new Map<string, number>();
		for (const m of available) byProvider.set(m.provider, (byProvider.get(m.provider) ?? 0) + 1);
		return [...byProvider.entries()].sort((a, b) => b[1] - a[1]);
	}, [available]);

	const toggle = (path: string) =>
		setChecked((prev) => {
			const next = new Set(prev);
			if (next.has(path)) next.delete(path);
			else next.add(path);
			return next;
		});

	const pending = [...checked].filter((p) => !projects.some((x) => x.path.toLowerCase() === p.toLowerCase()));

	const importSelected = async () => {
		if (pending.length === 0) return;
		setBusy(true);
		try {
			await addProjects(pending, true);
			setView("chat");
		} finally {
			setBusy(false);
		}
	};

	const node = info?.versions.node;
	const nodeOk = !!node && Number.parseInt(node.split(".")[0] ?? "0", 10) >= 22;
	const shellOk = !!shell?.resolved && !shell.isWsl;
	const pathName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

	return (
		<div className="fw-home-layout">
			<div className="fw-home-start">
				<section className="fw-home-launch" aria-labelledby="fw-home-start-title">
					<div>
						<h1 id="fw-home-start-title">项目工作台</h1>
						<p>从一个目录开启会话，在任务记录中查看执行过程和文件改动。</p>
						<Button variant="primary" onClick={() => void useApp.getState().importProjects()}>
							<Icon name="folder-plus" className="size-4" />打开项目文件夹
						</Button>
					</div>
					{recentProject && <button type="button" className="fw-home-resume" onClick={() => void openProject(recentProject.id)} title={recentProject.path}>
						<Icon name={recentProject.hostId ? "server" : "folder-open"} className="size-4" />
						<span className="min-w-0 flex-1"><small className="block text-[11px]">{recentProject.lastOpenedAt ? "继续最近项目" : "打开已有项目"}</small><strong className="block truncate text-[15px]">{projectName(recentProject)}</strong></span>
						<Icon name="arrow-right" className="size-4" />
					</button>}
				</section>
				<div className="fw-home-columns">
					<section className="fw-home-discovery" aria-labelledby="fw-home-discovery-title">
						<h2 id="fw-home-discovery-title">从会话记录导入</h2>
						<p>从本机的 pi 会话记录导入。会话历史保留在原处，不会复制文件。</p>
						<div className="fw-home-projects" aria-busy={found === null}>
							{found === null && <p>正在读取已有项目…</p>}
							{found?.length === 0 && <p>没有发现尚未导入的项目。</p>}
							{found?.map((project) => {
								const imported = projects.some((item) => item.path.toLowerCase() === project.path.toLowerCase());
								return <label className="fw-home-project" key={project.path}>
									<input type="checkbox" checked={checked.has(project.path) || imported} disabled={busy || imported || !project.exists} onChange={() => toggle(project.path)} />
									<span className="min-w-0 flex-1"><strong className="block truncate font-medium">{pathName(project.path)}</strong><span className="block truncate font-mono text-[11px] text-muted" title={project.path}>{project.path}</span></span>
									<span className="shrink-0 text-[11px] text-muted">{imported ? "已导入" : !project.exists ? "路径不存在" : `${project.sessionCount} 个会话`}</span>
								</label>;
							})}
						</div>
						{!!found?.length && <Button size="sm" disabled={busy || pending.length === 0} onClick={() => void importSelected()}>{busy ? "导入中…" : `导入选中的 ${pending.length} 个项目`}</Button>}
					</section>
					<aside className="fw-home-inspector" aria-label="环境与常用入口">
						<section>
							<h2>本机环境</h2>
							<div className="fw-home-checks">
								<CheckRow label="运行时" ok={nodeOk}>{node ? `Node ${node}${info?.shell === "electron" ? " · 内置" : ""}` : "等待初始化"}</CheckRow>
								<CheckRow label="终端" ok={shellOk}>{shell?.resolved ? (shell.resolved === shell.gitBash && !shell.shellPathSetting ? "Git Bash" : "Bash") : "未找到 Bash"}</CheckRow>
								<CheckRow label="模型" ok={providerSummary.length > 0}>{providerSummary.length ? providerSummary.map(([provider, count]) => `${provider} ${count}`).join("、") : "无可用模型"}</CheckRow>
							</div>
						</section>
						<section>
							<h2>需要时再设置</h2>
							<button type="button" className="fw-side-row" onClick={() => setView("settings", "custom")}><Icon name="cpu" className="size-4" /><span className="flex-1">配置模型</span><Icon name="chevron-right" className="size-3.5" /></button>
							<button type="button" className="fw-side-row" onClick={() => useApp.getState().setPalette(true, "commands")}><Icon name="search" className="size-4" /><span className="flex-1">命令与快捷键</span><kbd className="fw-keycap">{isMac ? "⌘K" : "Ctrl+K"}</kbd></button>
						</section>
					</aside>
				</div>
			</div>
		</div>
	);
}
