import { HOST_KEY_CHANGED_PREFIX, type SshHost } from "@shared/protocol";
import { boundedMonitorHostIds, REMOTE_MONITOR_REFRESH_MS, type RemoteMonitorEntry, type RemoteMonitorReading } from "@shared/remote-monitor";
import { probeHostMonitor, type HostMonitorProbe } from "./host-monitor";

const RECENT_REUSE_MS = 2_000;
const HISTORY_AGE_MS = 5 * 60_000;
const HISTORY_LIMIT = 24;
const RETAIN_MS = 15 * 60_000;
const PROBE_FAILED = "读取主机状态失败，请检查主机配置或 SSH 连接。";
const BUSY = "监控采集繁忙，请稍后重试。";
const CLOSED = "监控已停止。";
const INVALIDATED = "主机配置已修改或删除，请重新读取状态。";

interface HostState {
	lastStarted: number;
	lastFinishedAt: number | null;
	pending: Promise<HostMonitorProbe> | null;
	snapshot: HostMonitorProbe | null;
	history: RemoteMonitorReading[];
	error: string | null;
}

interface HostMonitorSchedulerOptions {
	concurrency?: number;
	/** Dependency overrides for local tests. */
	probe?: typeof probeHostMonitor;
	now?: () => number;
}

function summary({ probedAt, metrics, diskMount }: RemoteMonitorReading): RemoteMonitorReading {
	return { probedAt, metrics: { ...metrics }, diskMount };
}

/** One shared instance per backend. Demand-driven only: no timer and no queued SSH after a caller stops polling. */
export class HostMonitorScheduler {
	private readonly states = new Map<string, HostState>();
	// Invalidating a state does not cancel a probe that already started or free its SSH slot.
	private readonly inFlight = new Set<string>();
	private readonly concurrency: number;
	private readonly probe: typeof probeHostMonitor;
	private readonly now: () => number;
	private sequence = 0;
	private closed = false;

	constructor(private readonly requireHost: (hostId: string) => Promise<SshHost>, options: HostMonitorSchedulerOptions = {}) {
		const concurrency = options.concurrency ?? 3;
		if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError("无效的监控并发限制");
		this.concurrency = concurrency;
		this.probe = options.probe ?? probeHostMonitor;
		this.now = options.now ?? Date.now;
	}

	/** Detailed legacy server.monitor result, sharing the in-flight probe and recent cache. */
	async snapshot(hostId: string): Promise<HostMonitorProbe> {
		if (this.closed) throw new Error(CLOSED);
		const now = this.now();
		this.prune(now);
		const state = this.states.get(hostId);
		if (state?.pending) return state.pending;
		if (state?.snapshot && !state.error && now - state.snapshot.probedAt < RECENT_REUSE_MS) return state.snapshot;
		if (this.inFlight.has(hostId) || this.inFlight.size >= this.concurrency) throw new Error(BUSY);
		return this.start(hostId);
	}

	/** Latest resource-only readings. Starts at most the free slots; oldest attempts get the next slots. */
	snapshots(hostIds: string[]): RemoteMonitorEntry[] {
		if (this.closed) throw new Error(CLOSED);
		const now = this.now();
		this.prune(now);
		const uniqueIds = boundedMonitorHostIds(hostIds);
		const due = uniqueIds.filter((id) => {
			const state = this.states.get(id);
			return !this.inFlight.has(id) && (state?.lastFinishedAt == null || now - state.lastFinishedAt >= REMOTE_MONITOR_REFRESH_MS);
		});
		due.sort((a, b) => (this.states.get(a)?.lastStarted ?? 0) - (this.states.get(b)?.lastStarted ?? 0));
		for (const hostId of due) {
			if (this.inFlight.size >= this.concurrency) break;
			// Failure is represented by state.error; neither the SSH error nor remote output is logged.
			void this.start(hostId).catch(() => {});
		}
		return uniqueIds.map((hostId) => {
			const state = this.states.get(hostId);
			const reading = state?.snapshot ? summary(state.snapshot) : null;
			return {
				hostId,
				reading,
				history: state?.history.filter((point) => now - point.probedAt <= HISTORY_AGE_MS).map(summary) ?? [],
				pending: !!state?.pending,
				stale: reading !== null && (!!state?.error || now - reading.probedAt >= 2 * REMOTE_MONITOR_REFRESH_MS),
				error: state?.error ?? null,
			};
		});
	}

	/** Drop cached readings and detach pending responses after a host is edited or deleted. */
	invalidate(hostId: string): void {
		this.states.delete(hostId);
	}

	/** Prevent new requests. Already started SSH probes can finish or hit their existing timeout. */
	dispose(): void {
		this.closed = true;
		this.states.clear();
	}

	private prune(now: number): void {
		for (const [id, state] of this.states) {
			if (!state.pending && state.lastFinishedAt !== null && now - state.lastFinishedAt >= RETAIN_MS) this.states.delete(id);
		}
	}

	private start(hostId: string): Promise<HostMonitorProbe> {
		const state = this.states.get(hostId) ?? { lastStarted: 0, lastFinishedAt: null, pending: null, snapshot: null, history: [], error: null };
		this.states.set(hostId, state);
		state.lastStarted = ++this.sequence;
		this.inFlight.add(hostId);
		const assertCurrent = () => {
			if (this.closed) throw new Error(CLOSED);
			if (this.states.get(hostId) !== state) throw new Error(INVALIDATED);
		};
		const pending = (async () => {
			try {
				// Yield so state.pending is published even if requireHost throws synchronously.
				const host = await Promise.resolve().then(() => {
					assertCurrent();
					return this.requireHost(hostId);
				});
				assertCurrent();
				const snapshot = await this.probe(host);
				assertCurrent();
				state.snapshot = snapshot;
				state.history = [...state.history.filter((point) => snapshot.probedAt - point.probedAt <= HISTORY_AGE_MS), summary(snapshot)].slice(-HISTORY_LIMIT);
				state.error = null;
				return snapshot;
			} catch (error) {
				assertCurrent();
				// The single-host UI knows how to prompt on this marker. Never forward the diagnostic body.
				const keyMarker = `${HOST_KEY_CHANGED_PREFIX}${hostId}`;
				const keyChanged = /^[\w-]+$/.test(hostId) && error instanceof Error && error.message.split("\n", 1)[0] === keyMarker;
				state.error = keyChanged ? "主机密钥校验失败，请在单机状态中核对指纹。" : PROBE_FAILED;
				throw new Error(keyChanged ? keyMarker : PROBE_FAILED);
			} finally {
				this.inFlight.delete(hostId);
				state.pending = null;
				state.lastFinishedAt = this.now();
			}
		})();
		state.pending = pending;
		return pending;
	}
}
