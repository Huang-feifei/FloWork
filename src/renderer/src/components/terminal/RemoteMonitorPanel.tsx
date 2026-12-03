import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SshHost } from "@shared/protocol";
import { boundedMonitorHostIds, REMOTE_MONITOR_HOST_LIMIT, REMOTE_MONITOR_REFRESH_MS, sameMonitorHostConfig, type RemoteMonitorEntry, type RemoteMonitorMetrics, type RemoteMonitorReading } from "@shared/remote-monitor";
import { api } from "../../api/client";
import { useApp } from "../../store";
import { Button, Input, Select } from "../ui";

const PENDING_REFRESH_MS = 1_200;
const PROFILES_KEY = "flowork.remoteMonitor.profiles";
const PROFILE_LIMIT = 20;
const PROFILE_NAME_LIMIT = 64;
const METRICS = [
	{ key: "cpuPercent", label: "CPU" },
	{ key: "memoryPercent", label: "内存" },
	{ key: "diskPercent", label: "磁盘" },
	{ key: "latencyMs", label: "SSH 采集耗时" },
] as const satisfies ReadonlyArray<{ key: keyof RemoteMonitorMetrics; label: string }>;

type Metric = keyof RemoteMonitorMetrics;
type MonitorProfile = { name: string; hostIds: string[] };
type MonitorResults = { hosts: SshHost[]; entries: Map<string, RemoteMonitorEntry> };

function loadProfiles(): MonitorProfile[] {
	try {
		const stored: unknown = JSON.parse(localStorage.getItem(PROFILES_KEY) ?? "[]");
		if (!Array.isArray(stored)) return [];
		const profiles = new Map<string, MonitorProfile>();
		for (const item of stored) {
			if (!item || typeof item.name !== "string" || !Array.isArray(item.hostIds)) continue;
			const name = item.name.trim();
			const hostIds = boundedMonitorHostIds(item.hostIds);
			if (name && name.length <= PROFILE_NAME_LIMIT && hostIds.length && !profiles.has(name)) profiles.set(name, { name, hostIds });
			if (profiles.size === PROFILE_LIMIT) break;
		}
		return [...profiles.values()];
	} catch {
		return [];
	}
}

function sameHosts(a: SshHost[], b: SshHost[]): boolean {
	return a.length === b.length && a.every((host, i) => sameMonitorHostConfig(host, b[i]));
}

function metricText(key: Metric, reading: RemoteMonitorReading | null | undefined): string {
	const value = reading?.metrics[key];
	if (value == null) return "不可得";
	return key === "latencyMs" ? (value < 1 ? "<1 ms" : `${Math.round(value)} ms`) : `${value}%`;
}

function Trend({ metric, history }: { metric: Metric; history: RemoteMonitorReading[] }) {
	const values = history.flatMap((point) => {
		const value = point.metrics[metric];
		return value === null ? [] : [value];
	});
	if (values.length < 2) return <span className="text-[11px] text-faint">样本不足</span>;
	const first = history[0]!.probedAt;
	const duration = Math.max(1, history[history.length - 1]!.probedAt - first);
	const max = Math.max(metric === "latencyMs" ? 1 : 100, ...values);
	const points = history.map((point) => {
		const value = point.metrics[metric];
		return value === null ? null : { x: 3 + ((point.probedAt - first) / duration) * 154, y: 29 - (value / max) * 26 };
	});
	return (
		<svg className="h-8 w-full text-accent" viewBox="0 0 160 32" preserveAspectRatio="none" role="img"
			aria-label={`可用样本 ${values.length} 个，最小 ${Math.round(Math.min(...values))}，最大 ${Math.round(Math.max(...values))}${metric === "latencyMs" ? " 毫秒" : "%"}`}>
			{points.map((point, i) => {
				if (!point) return null;
				const previous = points[i - 1];
				return previous
					? <line key={i} x1={previous.x} y1={previous.y} x2={point.x} y2={point.y} stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
					: <circle key={i} cx={point.x} cy={point.y} r="2" fill="currentColor" />;
			})}
		</svg>
	);
}

function hasNoResult(entry: RemoteMonitorEntry | undefined): boolean {
	return !entry?.reading && !entry?.error;
}

function entryStatus(entry: RemoteMonitorEntry | undefined, running: boolean, requestFailed: boolean): string {
	if (running && requestFailed) return entry?.reading ? "进度未知 · 上次读数" : "进度未知";
	if (running && entry?.pending) {
		const progress = entry.error ? "正在重试" : entry.reading ? "正在刷新" : "正在采集";
		return entry.stale ? `${progress} · 读数已过期` : progress;
	}
	if (entry?.error) return entry.reading ? "采集失败 · 读数已过期" : "采集失败";
	if (entry?.stale) return "读数已过期";
	if (!running) return entry?.reading ? "已停止 · 上次读数" : "未采集";
	return entry?.reading ? "已采集" : "等待 SSH 采集";
}

/** Mount only for the visible monitor tab, or pass active=false when keeping the tab mounted. */
export function RemoteMonitorPanel({ active = true }: { active?: boolean }) {
	const hosts = useApp((state) => state.hosts);
	const sshAvailable = useApp((state) => state.info?.ssh);
	const [run, setRun] = useState<SshHost[] | null>(null);
	const [chosenIds, setChosenIds] = useState<string[]>([]);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [results, setResults] = useState<MonitorResults | null>(null);
	const [requestFailed, setRequestFailed] = useState(false);
	const [query, setQuery] = useState("");
	const [profiles, setProfiles] = useState(loadProfiles);
	const [profileName, setProfileName] = useState("");
	const [profileNotice, setProfileNotice] = useState("");
	const currentPoll = useRef<AbortController | null>(null);
	const availableIds = useMemo(() => new Set(hosts.map((host) => host.id)), [hosts]);
	const hostIds = useMemo(() => boundedMonitorHostIds(chosenIds, availableIds), [chosenIds, availableIds]);
	const chosenSet = useMemo(() => new Set(hostIds), [hostIds]);
	const chosenHosts = useMemo(() => {
		const byId = new Map(hosts.map((host) => [host.id, host]));
		return hostIds.map((id) => byId.get(id)!);
	}, [hostIds, hosts]);
	const running = !!run && active && !!sshAvailable && sameHosts(run, chosenHosts);
	const entries = results && sameHosts(results.hosts, chosenHosts) ? results.entries : null;
	const selected = chosenHosts.find((host) => host.id === selectedId) ?? chosenHosts[0];
	const detail = selected ? entries?.get(selected.id) : undefined;
	const filter = query.trim().toLowerCase();
	const matches = hosts.filter((host) => `${host.name ?? ""} ${host.user ?? ""} ${host.host}`.toLowerCase().includes(filter));
	const savedProfile = profiles.find((profile) => profile.name === profileName.trim());
	const stop = useCallback(() => {
		currentPoll.current?.abort();
		setRun(null);
	}, []);

	const choose = (ids: string[]) => {
		setChosenIds(boundedMonitorHostIds(ids, availableIds));
		setResults(null);
		setRequestFailed(false);
	};
	const storeProfiles = (next: MonitorProfile[], notice: string) => {
		setProfiles(next);
		try {
			localStorage.setItem(PROFILES_KEY, JSON.stringify(next));
			setProfileNotice(notice);
		} catch {
			setProfileNotice("无法写入本地存储，配置变更仅在当前页面保留。");
		}
	};

	useEffect(() => {
		const onVisibilityChange = () => { if (document.hidden) stop(); };
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => document.removeEventListener("visibilitychange", onVisibilityChange);
	}, [stop]);

	useEffect(() => {
		if (chosenIds.length !== hostIds.length) setChosenIds(hostIds);
		if (results && !entries) setResults(null);
		if (run && !running) {
			stop();
			setRequestFailed(false);
		}
	}, [chosenIds.length, entries, hostIds, results, run, running, stop]);

	useEffect(() => {
		if (!run || !running || document.hidden) return;
		const ids = run.map((host) => host.id);
		const idsSet = new Set(ids);
		const poll = new AbortController();
		currentPoll.current = poll;
		let timer: ReturnType<typeof setTimeout> | undefined;
		poll.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
		const isCurrent = () => {
			if (poll.signal.aborted || document.hidden) return false;
			const latest = useApp.getState();
			if (!latest.info?.ssh) return false;
			const byId = new Map(latest.hosts.map((host) => [host.id, host]));
			return run.every((host) => sameMonitorHostConfig(host, byId.get(host.id)));
		};
		const tick = async () => {
			if (!isCurrent()) return;
			let delay = REMOTE_MONITOR_REFRESH_MS;
			try {
				const next = await api.monitor.snapshots(ids);
				if (!isCurrent()) return;
				const latest = new Map(next.filter((entry) => idsSet.has(entry.hostId)).map((entry) => [entry.hostId, entry]));
				setResults({ hosts: run, entries: latest });
				setRequestFailed(false);
				if (ids.some((id) => latest.get(id)?.pending || hasNoResult(latest.get(id)))) delay = PENDING_REFRESH_MS;
			} catch {
				// Keep the last readings and never include transport or SSH diagnostics in the UI/logs.
				if (isCurrent()) setRequestFailed(true);
			} finally {
				if (isCurrent()) timer = setTimeout(() => void tick(), delay);
			}
		};
		void tick();
		return () => {
			poll.abort();
			if (currentPoll.current === poll) currentPoll.current = null;
		};
	}, [run, running]);

	const collectingCount = hostIds.filter((id) => entries?.get(id)?.pending).length;
	const waitingCount = hostIds.filter((id) => !entries?.get(id)?.pending && hasNoResult(entries?.get(id))).length;

	return (
		<section className="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-[12.5px]" aria-label="远程主机监控">
			<div className="mb-3 flex flex-wrap items-center justify-between gap-2">
				<div>
					<h2 className="font-semibold text-fg">主机监控</h2>
					<p className="text-muted">仅对选中的主机执行只读 SSH 采集。离开页签后不再发起新采集。</p>
				</div>
				{running ? <Button onClick={stop}>停止监控</Button> : <Button variant="primary"
					disabled={!active || !sshAvailable || !hostIds.length} onClick={() => {
						if (document.hidden) return;
						setRequestFailed(false);
						// A stopped run's pending flags are not current progress.
						setResults((prior) => prior && {
							...prior,
							entries: new Map([...prior.entries].map(([id, entry]) => [id, { ...entry, pending: false }])),
						});
						setRun(chosenHosts);
					}}>启动监控</Button>}
			</div>
			{requestFailed && <p role="status" className="mb-2 text-err">读取监控状态失败；已有读数可能已过期。</p>}
			{sshAvailable === null && <p role="status" className="mb-2 text-warn">未找到可用的 OpenSSH 客户端。</p>}
			{sshAvailable === undefined && hosts.length > 0 && <p role="status" className="mb-2 text-muted">正在检查 SSH 客户端…</p>}
			{hosts.length > 0 && <fieldset disabled={running} className="fw-card mb-3 min-w-0 space-y-2 p-3">
				<legend className="px-1 font-semibold text-fg">选择监控主机 · {hostIds.length} / {REMOTE_MONITOR_HOST_LIMIT}</legend>
				<div className="flex flex-wrap items-center gap-2">
					<Input className="max-w-64" aria-label="搜索可监控的主机" placeholder="搜索名称、地址或用户名" value={query} onChange={(e) => setQuery(e.target.value)} />
					<Button size="sm" onClick={() => choose([...hostIds, ...matches.map((host) => host.id)])}
						disabled={hostIds.length >= REMOTE_MONITOR_HOST_LIMIT || !matches.some((host) => !chosenSet.has(host.id))}>选中搜索结果（最多 {REMOTE_MONITOR_HOST_LIMIT} 台）</Button>
					<Button size="sm" disabled={!hostIds.length} onClick={() => choose([])}>清空选择</Button>
				</div>
				{matches.length ? <div className="grid max-h-36 grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-1 overflow-y-auto">
					{matches.map((host) => {
						const checked = chosenSet.has(host.id);
						return <label key={host.id} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 hover:bg-panel-2">
							<input type="checkbox" checked={checked} disabled={!checked && hostIds.length >= REMOTE_MONITOR_HOST_LIMIT}
								onChange={(e) => choose(e.target.checked ? [...hostIds, host.id] : hostIds.filter((id) => id !== host.id))} />
							<span className="truncate" title={host.host}>{host.name || host.host}</span>
						</label>;
					})}
				</div> : <p className="text-muted">没有匹配的主机。</p>}
				<div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
					{profiles.length > 0 && <Select className="max-w-48" aria-label="载入监控配置" value="" onChange={(e) => {
						const profile = profiles.find((item) => item.name === e.target.value);
						if (!profile) return;
						setProfileName(profile.name);
						const available = boundedMonitorHostIds(profile.hostIds, availableIds);
						choose(available);
						const missing = profile.hostIds.length - available.length;
						setProfileNotice(missing ? `已载入配置，跳过 ${missing} 台已移除的主机。` : "已载入配置。点击启动监控才会采集。");
					}}>
						<option value="">载入监控配置</option>
						{profiles.map((profile) => <option key={profile.name} value={profile.name}>{profile.name}</option>)}
					</Select>}
					<Input className="max-w-48" aria-label="监控配置名称" placeholder="监控配置名称（可选）" maxLength={PROFILE_NAME_LIMIT}
						value={profileName} onChange={(e) => { setProfileName(e.target.value); setProfileNotice(""); }} />
					<Button size="sm" disabled={!profileName.trim() || !hostIds.length || (!savedProfile && profiles.length >= PROFILE_LIMIT)} onClick={() => {
						const profile = { name: profileName.trim(), hostIds };
						storeProfiles(savedProfile ? profiles.map((item) => item === savedProfile ? profile : item) : [...profiles, profile], "已保存监控配置。");
					}}>{savedProfile ? "更新同名配置" : "保存配置"}</Button>
					{savedProfile && <Button size="sm" variant="ghost" onClick={() => {
						setProfileName("");
						storeProfiles(profiles.filter((item) => item !== savedProfile), "已移除监控配置。");
					}}>移除配置</Button>}
					{profiles.length >= PROFILE_LIMIT && !savedProfile && <span className="text-muted">最多保存 {PROFILE_LIMIT} 份配置。</span>}
				</div>
				{profileNotice && <p role="status" className="text-muted">{profileNotice}</p>}
			</fieldset>}
			{running && !requestFailed && <p role="status" className="mb-2 text-muted">SSH：{collectingCount} 台采集中，{waitingCount} 台等待采集，{hostIds.length - collectingCount - waitingCount} 台已有结果。</p>}
			{hosts.length === 0 ? <p className="text-muted">还没有可监控的远程主机。</p> : !hostIds.length ? (
				<p className="text-muted">请选择要监控的主机，然后点击启动监控。</p>
			) : (
				<div className="grid gap-3 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
					<ul className="min-w-0 space-y-1.5" aria-label="监控主机列表">
						{chosenHosts.map((host) => {
							const entry = entries?.get(host.id);
							const isSelected = selected?.id === host.id;
							return (
								<li key={host.id}>
									<button type="button" aria-pressed={isSelected} onClick={() => setSelectedId(host.id)}
										className={`fw-card w-full px-3 py-2 text-left hover:bg-panel-2 ${isSelected ? "outline outline-accent" : ""}`}>
										<span className="flex flex-wrap items-baseline justify-between gap-1">
											<strong className="min-w-0 truncate text-fg">{host.name || host.host}</strong>
											<span className={entry?.error && !(running && entry.pending) ? "text-err" : "text-muted"}>{entryStatus(entry, running, requestFailed)}</span>
										</span>
										{entry?.reading && <span className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] tabular-nums text-muted">
											{METRICS.map(({ key, label }) => <span key={key}>{label} {metricText(key, entry.reading)}</span>)}
										</span>}
									</button>
								</li>
							);
						})}
					</ul>
					{selected && <section className="fw-card min-w-0 self-start p-3" aria-label="主机监控详情">
						<h3 className="truncate font-semibold text-fg">{selected.name || selected.host}</h3>
						<p className="mt-0.5 text-muted">{entryStatus(detail, running, requestFailed)}{detail?.reading && ` · 上次成功 ${new Date(detail.reading.probedAt).toLocaleTimeString()}`}</p>
						{detail?.error && <p className="mt-1 text-err">{running && (requestFailed || detail.pending) && "上次失败："}{detail.error}</p>}
						{!detail?.reading ? <p className="mt-3 text-muted">暂无可显示的采集读数。</p> : (
							<>
								<div className="mt-3 grid grid-cols-2 gap-2">
									{METRICS.map(({ key, label }) => <div key={key} className="min-w-0 rounded-lg bg-panel-2 px-2.5 py-2">
										<p className="truncate text-[11px] text-muted" title={key === "diskPercent" ? detail.reading?.diskMount ?? label : label}>
											{label}{key === "diskPercent" && detail.reading?.diskMount ? ` · ${detail.reading.diskMount}` : ""}
										</p>
										<p className="tabular-nums text-fg">{metricText(key, detail.reading)}</p>
										<Trend metric={key} history={key === "diskPercent" ? detail.history.map((point) => point.diskMount === detail.reading?.diskMount
											? point : { ...point, metrics: { ...point.metrics, diskPercent: null } }) : detail.history} />
									</div>)}
								</div>
								<p className="mt-2 text-[11px] text-faint">采集时保留近 5 分钟最多 24 个成功样本，缺失样本不补零。SSH 采集耗时含连接及远端命令，不是网络 RTT。</p>
							</>
						)}
					</section>}
				</div>
			)}
		</section>
	);
}
