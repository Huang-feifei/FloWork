/** 能力市场：官方精选技能 / 提示模板的搜索、筛选、安装、更新与卸载。 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { MarketplaceCatalogResult, MarketplaceEntry, MarketplaceSourceInfo } from "@shared/marketplace";
import { api, errorText } from "../../api/client";
import { projectName, useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Badge, Button, Input, Select } from "../ui";

const KIND_LABEL: Record<MarketplaceEntry["kind"], string> = { skill: "技能", prompt: "提示模板" };

export function MarketplaceTab() {
	const projectId = useApp((s) => s.activeProjectId);
	const project = useApp((s) => s.projects.projects.find((p) => p.id === s.activeProjectId));
	const resourcesVersion = useApp((s) => s.resourcesVersion);
	const pushNotice = useApp((s) => s.pushNotice);
	const cwd = project && !project.hostId ? project.path : undefined;
	const [data, setData] = useState<MarketplaceCatalogResult | null>(null);
	const [error, setError] = useState("");
	const [loading, setLoading] = useState(true);
	const [query, setQuery] = useState("");
	const [kind, setKind] = useState<"all" | "skill" | "prompt">("all");
	const [category, setCategory] = useState("all");
	const [scope, setScope] = useState<"user" | "project">("user");
	const [busy, setBusy] = useState<string | null>(null);
	const [syncing, setSyncing] = useState(false);
	const [showSources, setShowSources] = useState(false);
	const [sourceUrl, setSourceUrl] = useState("");
	const [sourceName, setSourceName] = useState("");

	const load = useCallback(async () => {
		setLoading(true);
		try {
			setData(await api.service({ type: "marketplace.catalog", ...(cwd ? { cwd } : {}) }));
			setError("");
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setLoading(false);
		}
	}, [cwd]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: resourcesVersion 触发刷新
	useEffect(() => { void load(); }, [load, resourcesVersion]);
	useEffect(() => { if (scope === "project" && (!cwd || !data?.projectTrusted)) setScope("user"); }, [cwd, data?.projectTrusted, scope]);

	const categoryLabel = (id: string) => data?.categories.find((item) => item.id === id)?.label ?? id;
	const entries = useMemo(() => {
		const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
		return (data?.entries ?? []).filter((entry) => {
			if (kind !== "all" && entry.kind !== kind) return false;
			if (category !== "all" && entry.category !== category) return false;
			if (!terms.length) return true;
			const haystack = `${entry.id} ${entry.name} ${entry.description} ${entry.tags.join(" ")} ${categoryLabel(entry.category)}`.toLocaleLowerCase();
			return terms.every((term) => haystack.includes(term));
		});
	}, [category, data, kind, query]);

	const syncSources = async () => {
		if (syncing || loading) return;
		setSyncing(true);
		try {
			const result = await api.service({ type: "marketplace.sync", ...(cwd ? { cwd } : {}) });
			setData(result);
			const failed = result.sources.filter((source) => source.error);
			if (failed.length) pushNotice("warning", `目录已同步，${failed.length} 个来源失败：${failed.map((source) => source.name).join("、")}`);
			else pushNotice("info", result.sources.length > 1 ? "已同步全部远程目录来源。" : "当前没有远程目录来源，已刷新内置目录。");
		} catch (cause) {
			pushNotice("error", errorText(cause));
		} finally {
			setSyncing(false);
		}
	};

	const addSource = async () => {
		if (busy || !sourceUrl.trim()) return;
		setBusy("source:add");
		try {
			const result = await api.service({ type: "marketplace.addSource", url: sourceUrl.trim(), ...(sourceName.trim() ? { name: sourceName.trim() } : {}) });
			pushNotice("info", `已添加目录来源「${result.source.name}」（${result.source.entryCount} 个能力）。`);
			setSourceUrl("");
			setSourceName("");
			await load();
		} catch (cause) {
			pushNotice("error", errorText(cause));
		} finally {
			setBusy(null);
		}
	};

	const removeSource = async (source: MarketplaceSourceInfo) => {
		if (busy) return;
		if (!(await askConfirm({ title: "移除目录来源", message: `移除目录来源「${source.name}」？
已安装的文件不会被删除；重新添加同一地址可恢复目录。`, confirmLabel: "移除", danger: true }))) return;
		setBusy(`source:${source.id}`);
		try {
			await api.service({ type: "marketplace.removeSource", id: source.id });
			pushNotice("info", `已移除目录来源「${source.name}」。`);
			await load();
		} catch (cause) {
			pushNotice("error", errorText(cause));
		} finally {
			setBusy(null);
		}
	};

	const install = async (entry: MarketplaceEntry, targetScope: "user" | "project", update: boolean) => {
		if (busy) return;
		setBusy(`${entry.id}:${targetScope}`);
		try {
			const result = await api.service({ type: "marketplace.install", ...(cwd ? { cwd } : {}), id: entry.id, scope: targetScope });
			pushNotice("info", update ? `已更新「${entry.name}」到 ${result.version}。` : `已安装「${entry.name}」到${targetScope === "user" ? "全局" : "当前项目"}，各会话会自动重新加载。`);
			await load();
		} catch (cause) {
			pushNotice("error", errorText(cause));
		} finally {
			setBusy(null);
		}
	};

	const uninstall = async (entry: MarketplaceEntry, targetScope: "user" | "project", path: string) => {
		if (busy) return;
		const where = targetScope === "user" ? "全局" : "当前项目";
		if (!(await askConfirm({ title: "卸载能力", message: `从${where}卸载「${entry.name}」？\n会删除安装的文件：${path}`, confirmLabel: "卸载", danger: true }))) return;
		setBusy(`${entry.id}:${targetScope}`);
		try {
			await api.service({ type: "marketplace.uninstall", ...(cwd ? { cwd } : {}), id: entry.id, scope: targetScope });
			pushNotice("info", `已从${where}卸载「${entry.name}」。`);
			await load();
		} catch (cause) {
			pushNotice("error", errorText(cause));
		} finally {
			setBusy(null);
		}
	};

	const projectNote = !project
		? "未打开项目：只能安装到全局（所有项目）。"
		: project.hostId
			? "当前为远程项目：能力市场只支持安装到全局。"
			: !data?.projectTrusted
				? "当前项目尚未信任：请先在「技能与扩展」中信任项目，再安装到项目级。"
				: "项目级能力写入当前项目 .pi 目录，只对该项目生效。";

	return (
		<div className="space-y-5">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="min-w-0">
					<div className="flex flex-wrap items-center gap-2">
						<Badge tone="accent">官方精选</Badge>
						<Badge>离线目录</Badge>
						<span className="text-[12px] text-muted">{loading && !data ? "正在读取目录…" : `${data?.entries.length ?? 0} 个能力 · 已安装 ${data?.entries.reduce((count, entry) => count + entry.installs.length, 0) ?? 0} 项`}</span>
					</div>
					<p className="mt-1.5 text-[12px] leading-5 text-muted">安装技能与提示模板到全局或当前项目；官方精选离线可用，也可添加自己的 HTTPS JSON 目录来源。全部为 Markdown 资源，不执行安装脚本；已安装内容可在「技能与扩展」中启用、禁用或管理。</p>
				</div>
				<div className="flex flex-wrap gap-2"><Button size="sm" variant={showSources ? "primary" : "default"} onClick={() => setShowSources((value) => !value)}>目录来源 ({data?.sources.length ?? 1})</Button><Button size="sm" onClick={() => void syncSources()} disabled={loading || syncing}>{syncing ? "同步中…" : "同步目录"}</Button></div>
			</div>

			{showSources && (
				<section className="rounded-xl border border-border bg-surface-raised p-4">
					<h3 className="text-[13.5px] font-semibold tracking-tight text-fg">目录来源</h3>
					<p className="mt-1 text-[11.5px] leading-5 text-muted">支持 HTTPS JSON 目录（version 1，包含 categories 与 entries，条目用 files 提供 Markdown 内容；本地测试允许 localhost HTTP）。添加后缓存到本机，点「同步目录」获取更新。</p>
					<div className="mt-3 space-y-2">
						{(data?.sources ?? []).map((source) => (
							<div key={source.id} className="flex flex-wrap items-start gap-2 rounded-xl border border-border bg-panel-2/40 px-3 py-2.5">
								<div className="min-w-0 flex-1">
									<div className="flex flex-wrap items-center gap-1.5"><strong className="text-[12.5px] text-fg">{source.name}</strong>{source.builtIn && <Badge tone="primary">内置</Badge>}<Badge>{source.entryCount} 个能力</Badge>{source.updatedAt ? <span className="text-[10.5px] text-muted">更新于 {new Date(source.updatedAt).toLocaleString()}</span> : null}</div>
									{source.url && <div className="mt-1 break-all font-mono text-[10.5px] text-muted">{source.url}</div>}
									{source.error && <div role="alert" className="mt-1 text-[11px] leading-5 text-err">{source.error}</div>}
								</div>
								{!source.builtIn && <Button size="sm" variant="danger" disabled={!!busy} onClick={() => void removeSource(source)}>{busy === `source:${source.id}` ? "移除中…" : "移除"}</Button>}
							</div>
						))}
					</div>
					<div className="mt-3 flex flex-wrap items-center gap-2">
						<Input aria-label="目录地址" value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} placeholder="https://example.com/marketplace.json" className="min-w-[220px] flex-1" disabled={!!busy} />
						<Input aria-label="来源名称" value={sourceName} onChange={(event) => setSourceName(event.target.value)} placeholder="来源名称（可选）" className="w-44 shrink-0" disabled={!!busy} />
						<Button size="sm" variant="primary" disabled={!!busy || !sourceUrl.trim()} onClick={() => void addSource()}>{busy === "source:add" ? "添加中…" : "添加来源"}</Button>
					</div>
				</section>
			)}

			<section className="rounded-xl border border-border bg-surface-raised p-4">
				<div className="flex flex-wrap items-center gap-2">
					<div className="relative min-w-[190px] flex-1">
						<Input aria-label="搜索能力" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索名称、描述或标签" className="w-full" />
					</div>
					<Select aria-label="能力类型" value={kind} onChange={(event) => setKind(event.target.value as typeof kind)} className="w-30! shrink-0">
						<option value="all">全部类型</option>
						<option value="skill">技能</option>
						<option value="prompt">提示模板</option>
					</Select>
					<Select aria-label="能力分类" value={category} onChange={(event) => setCategory(event.target.value)} className="w-32! shrink-0">
						<option value="all">全部分类</option>
						{(data?.categories ?? []).map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
					</Select>
				</div>
				<div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-muted">
					<div className="flex min-w-0 flex-wrap items-center gap-2">
						<Select aria-label="安装范围" value={scope} onChange={(event) => setScope(event.target.value as "user" | "project")} className="w-40! shrink-0">
							<option value="user">全局（所有项目）</option>
							<option value="project" disabled={!cwd || !data?.projectTrusted}>仅当前项目</option>
						</Select>
						<span className="min-w-0 flex-1 leading-5">{project ? <>当前项目：<span className="font-medium text-fg">{projectName(project)}</span> · </> : null}{projectNote}</span>
					</div>
					{(query || kind !== "all" || category !== "all") && <span className="shrink-0">筛选结果 {entries.length} 个</span>}
				</div>
			</section>

			{error && <div role="alert" className="rounded-xl bg-err-soft px-3.5 py-2.5 text-[13px] text-err">{error}</div>}
			{!data && !error && <div className="py-8 text-center text-sm text-muted">正在读取能力目录…</div>}
			{data && entries.length === 0 && (
				<div className="rounded-xl border border-dashed border-border px-4 py-10 text-center text-[13px] text-muted">
					没有匹配的能力，试试其他关键词或筛选条件。
				</div>
			)}
			{data && entries.length > 0 && (
				<div className="grid gap-3 lg:grid-cols-2">
					{entries.map((entry) => {
						const installed = entry.installs.find((item) => item.scope === scope);
						const otherInstalls = entry.installs.filter((item) => item.scope !== scope);
						const busyKey = `${entry.id}:${scope}`;
						const projectBlocked = scope === "project" && (!cwd || !data.projectTrusted || !!project?.hostId);
						return (
							<article key={entry.id} className="flex min-w-0 flex-col rounded-xl border border-border bg-surface-raised p-4">
								<div className="flex flex-wrap items-center gap-1.5">
									<Badge tone="accent">{KIND_LABEL[entry.kind]}</Badge>
									<Badge>{categoryLabel(entry.category)}</Badge>
									<Badge tone={entry.official ? "primary" : "accent"}>{entry.official ? "官方" : entry.sourceName.slice(0, 18)}</Badge>
									{installed && <Badge tone={installed.updateAvailable ? "warn" : "ok"}>{installed.updateAvailable ? "已安装 · 可更新" : "已安装"}</Badge>}
									{otherInstalls.map((item) => <Badge key={item.scope}>{item.scope === "user" ? "全局已安装" : "项目已安装"}</Badge>)}
								</div>
								<h3 className="mt-2 text-[14.5px] font-semibold tracking-tight text-fg">{entry.name}</h3>
								<p className="mt-1 text-[12.5px] leading-5 text-muted">{entry.description}</p>
								<div className="mt-2.5 flex flex-wrap gap-1">
									{entry.tags.map((tag) => <span key={tag} className="rounded-full bg-panel-2 px-2 py-0.5 text-[10.5px] text-muted">{tag}</span>)}
								</div>
								<div className="mt-3 flex flex-wrap items-center gap-2 text-[11px] text-muted">
									<span>v{entry.version}</span><span>·</span><span>{entry.author}</span><span>·</span><span>{entry.license}</span>
									<span className="font-mono text-[10.5px] opacity-75">/{entry.kind === "skill" ? `skill:${entry.id}` : entry.id}</span>
								</div>
								<div className="mt-auto flex flex-wrap items-center justify-end gap-2 pt-4">
									{installed ? (
										<>
											{installed.updateAvailable && (
												<Button size="sm" variant="primary" disabled={!!busy} onClick={() => void install(entry, scope, true)}>
													{busyKey === busy ? "更新中…" : "更新"}
												</Button>
											)}
											<Button size="sm" variant="danger" disabled={!!busy} onClick={() => void uninstall(entry, scope, installed.path)}>
												{busyKey === busy ? "处理中…" : "卸载"}
											</Button>
										</>
									) : (
										<Button size="sm" variant="primary" disabled={!!busy || projectBlocked} onClick={() => void install(entry, scope, false)} title={projectBlocked ? projectNote : undefined}>
											{busyKey === busy ? "安装中…" : scope === "project" ? "安装到项目" : "安装到全局"}
										</Button>
									)}
								</div>
							</article>
						);
					})}
				</div>
			)}
		</div>
	);
}
