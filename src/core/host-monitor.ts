/**
 * 服务器状态快照：负载 / 内存 / 磁盘 / systemd 服务单元 / 监听端口 / 失败单元与错误日志。
 *
 * 全部是只读命令，一次 SSH 调用取回（用 ##section 分段），任何一段失败都不影响其余段。
 * 解析逻辑单独导出（parseMonitorOutput），便于用样本输出做验证。
 */
import type { HostMonitorSnapshot, SshHost } from "@shared/protocol";
import type { RemoteMonitorReading } from "@shared/remote-monitor";
import { sshRun } from "./ssh";

export type HostMonitorProbe = HostMonitorSnapshot & RemoteMonitorReading;

/** 端口与日志的条数上限，避免面板被刷爆 */
const MAX_PORTS = 60;
const MAX_LOGS = 15;

const SCRIPT = String.raw`
export LC_ALL=C
echo "##cpu_start"
head -n 1 /proc/stat 2>/dev/null || true
echo "##load"
uptime 2>/dev/null || true
nproc 2>/dev/null || true
cat /proc/loadavg 2>/dev/null || true
echo "##mem"
free -m 2>/dev/null || true
echo "##disk"
df -hP 2>/dev/null | grep -vE '^(tmpfs|devtmpfs|overlay|shm|udev|none)' || true
echo "##services"
systemctl list-units --type=service --all --plain --no-legend --no-pager 2>/dev/null || true
echo "##ports"
ss -tulpnH 2>/dev/null || true
echo "##failed"
systemctl --failed --plain --no-legend --no-pager 2>/dev/null || true
echo "##cpu_end"
if [ -r /proc/stat ] && sleep 0.2 2>/dev/null; then
	head -n 1 /proc/stat 2>/dev/null || true
fi
echo "##logs"
journalctl -p err -n ${MAX_LOGS} --no-pager -o short-iso 2>/dev/null | tail -n ${MAX_LOGS} || true
`;

/** 按 ##section 切分脚本输出 */
function sections(text: string): Record<string, string[]> {
	const out: Record<string, string[]> = Object.create(null);
	let current = "";
	for (const line of text.split(/\r?\n/)) {
		// Logs are last and opaque; journal text must not be parsed as resource sections.
		const marker = current === "logs" ? null : /^##(\w+)\s*$/.exec(line);
		if (marker) {
			current = marker[1] ?? "";
			out[current] = [];
			continue;
		}
		if (current && line.trim()) (out[current] as string[]).push(line);
	}
	return out;
}

function nonEmpty(lines: string[] | undefined): string[] {
	return (lines ?? []).map((l) => l.trim()).filter(Boolean);
}

/** 从 ss 的 users:(("nginx",pid=1,fd=6)) 里取进程名 */
function processOf(line: string): string {
	const match = /users:\(\("([^"]+)"(?:,pid=(\d+))?/.exec(line);
	if (!match) return "";
	return match[2] ? `${match[1]}(${match[2]})` : (match[1] as string);
}

function cpuCounters(lines: string[] | undefined): number[] | undefined {
	// Account for the first eight Linux counters; guest time is already counted in user/nice.
	const fields = nonEmpty(lines).find((line) => /^cpu\s/.test(line))?.split(/\s+/).slice(1, 9);
	if (!fields || fields.length < 4 || fields.some((value) => !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) return;
	return fields.map(Number);
}

function cpuUsage(start: number[] | undefined, end: number[] | undefined): number | null {
	if (!start || !end || start.length !== end.length) return null;
	const delta = end.map((value, i) => value - start[i]!);
	const total = delta.reduce((a, b) => a + b, 0);
	if (delta.some((value) => value < 0) || total <= 0 || !Number.isSafeInteger(total)) return null;
	return Math.round(((total - delta[3]! - (delta[4] ?? 0)) / total) * 100);
}

function readingNumber(value: string | undefined): number | null {
	return value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

export function parseMonitorOutput(text: string, probedAt = Date.now(), latencyMs: number | null = null): HostMonitorProbe {
	const s = sections(text);

	// 负载：uptime 行里取 "load average: a, b, c"，没有就退回 /proc/loadavg
	const loadLines = nonEmpty(s.load);
	const uptimeLine = loadLines.find((l) => l.includes("load average")) ?? "";
	const avg = /load average[s]?:\s*([\d.,\s]+)/.exec(uptimeLine)?.[1];
	const procLoad = loadLines.find((l) => /^\d+\.\d+\s+\d+\.\d+\s+\d+\.\d+/.test(l))?.split(/\s+/).slice(0, 3).join(" ");
	const load = (avg ? avg.split(",").map((v) => v.trim()).join(" ") : procLoad) ?? "";
	const uptime = uptimeLine
		.replace(/^.*?up\s+/, "up ")
		.replace(/,?\s*\d+\s+users?,.*$/, "")
		.replace(/,?\s*load average.*$/, "")
		.replace(/\s+/g, " ")
		.trim();
	const cores = Number(loadLines.find((l) => /^\d+$/.test(l)) ?? 0) || 0;

	// 内存：free -m 的 Mem 行（total used free shared buff/cache available）
	const memLines = nonEmpty(s.mem);
	const mem = memLines.find((l) => /^Mem:/.test(l))?.split(/\s+/).slice(1) ?? [];
	const availableColumn = memLines.find((l) => /^total\s/.test(l))?.split(/\s+/).indexOf("available") ?? -1;
	const memTotal = readingNumber(mem[0]) ?? 0;
	const memAvailable = readingNumber(mem[availableColumn]);
	const memoryPercent = memTotal > 0 && memAvailable !== null && memAvailable <= memTotal
		? Math.round(((memTotal - memAvailable) / memTotal) * 100)
		: null;
	const memory = {
		totalMb: memTotal,
		usedMb: memoryPercent !== null ? memTotal - memAvailable! : (readingNumber(mem[1]) ?? 0),
		availableMb: memAvailable ?? 0,
		percent: memoryPercent ?? 0, // Compatibility only; new UIs use nullable metrics.memoryPercent.
	};

	// 磁盘：df -hP 的 文件系统 容量 已用 可用 已用% 挂载点
	const disks = nonEmpty(s.disk)
		.filter((l) => !/^Filesystem/i.test(l))
		.map((l) => l.split(/\s+/))
		.filter((parts) => parts.length >= 6)
		.map((parts) => ({
			mount: parts.slice(5).join(" "),
			size: parts[1] as string,
			used: parts[2] as string,
			free: parts[3] as string,
			percent: parts[4] as string,
		}))
		.slice(0, 20);

	let primaryDisk: { mount: string; percent: number } | null = null;
	for (const disk of disks) {
		const pct = /^\d+%$/.test(disk.percent) ? readingNumber(disk.percent.slice(0, -1)) : null;
		if (pct === null) continue;
		if (disk.mount === "/" || !primaryDisk || pct > primaryDisk.percent) primaryDisk = { mount: disk.mount, percent: pct };
		if (disk.mount === "/") break;
	}

	// 服务：UNIT LOAD ACTIVE SUB DESCRIPTION
	const services = nonEmpty(s.services)
		.map((line) => {
			const parts = line.split(/\s+/);
			const descriptionAt = line.indexOf(parts[4] ?? "");
			return {
				name: parts[0] ?? "",
				load: parts[1] ?? "",
				active: parts[2] ?? "",
				sub: parts[3] ?? "",
				description: descriptionAt > 0 ? line.slice(descriptionAt) : "",
			};
		})
		.filter((unit) => unit.name);

	// 监听端口：ss -tulpnH 的 Netid State Recv-Q Send-Q Local Address:Port Peer Process
	const ports = nonEmpty(s.ports)
		.map((line) => {
			const parts = line.split(/\s+/);
			return { proto: parts[0] ?? "", local: parts[4] ?? "", process: processOf(line) };
		})
		.filter((port) => port.proto && port.local)
		.slice(0, MAX_PORTS);

	const failed = nonEmpty(s.failed)
		.map((line) => line.split(/\s+/)[0] ?? "")
		.filter(Boolean);

	const logs = nonEmpty(s.logs).slice(-MAX_LOGS);

	return {
		probedAt, load, cores, uptime, memory, disks, services, ports, failed, logs,
		diskMount: primaryDisk?.mount ?? null,
		metrics: {
			cpuPercent: cpuUsage(cpuCounters(s.cpu_start), cpuCounters(s.cpu_end)),
			memoryPercent,
			diskPercent: primaryDisk?.percent ?? null,
			latencyMs,
		},
	};
}

export async function probeHostMonitor(host: SshHost): Promise<HostMonitorProbe> {
	const started = performance.now();
	const out = await sshRun(host, SCRIPT, { timeoutMs: 30_000 });
	return parseMonitorOutput(out, Date.now(), performance.now() - started);
}
