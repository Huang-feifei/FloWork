import type { SshHost } from "./protocol";

/** Multi-host monitoring transfers resource readings only, not server logs or SSH configuration. */
export const REMOTE_MONITOR_REFRESH_MS = 10_000;
/** Match the monitor.snapshots request limit. */
export const REMOTE_MONITOR_HOST_LIMIT = 100;

export function boundedMonitorHostIds(values: readonly unknown[], available?: ReadonlySet<string>): string[] {
	const ids = new Set<string>();
	for (const id of values) {
		if (typeof id !== "string" || !id || id.length > 128 || (available && !available.has(id))) continue;
		ids.add(id);
		if (ids.size === REMOTE_MONITOR_HOST_LIMIT) break;
	}
	return [...ids];
}

/** Compare host revisions in memory only; never use connection fields as a key or persist them with monitor settings. */
export function sameMonitorHostConfig(a: SshHost | undefined, b: SshHost | undefined): boolean {
	return a === b || (!!a && !!b && a.id === b.id && a.createdAt === b.createdAt && a.name === b.name
		&& a.host === b.host && a.port === b.port && a.user === b.user && a.auth === b.auth
		&& a.keyPath === b.keyPath && a.password === b.password && a.defaultPath === b.defaultPath);
}

export interface RemoteMonitorMetrics {
	cpuPercent: number | null;
	memoryPercent: number | null;
	diskPercent: number | null;
	/** Elapsed time for the whole SSH probe, not network RTT. */
	latencyMs: number | null;
}

export interface RemoteMonitorReading {
	probedAt: number;
	metrics: RemoteMonitorMetrics;
	/** Root filesystem if readable, otherwise the fullest mount reported by df. */
	diskMount: string | null;
}

export interface RemoteMonitorEntry {
	hostId: string;
	/** May be the previous successful reading; check error/stale when displaying it. */
	reading: RemoteMonitorReading | null;
	history: RemoteMonitorReading[];
	pending: boolean;
	stale: boolean;
	/** Safe, non-diagnostic message; never raw SSH output. */
	error: string | null;
}
