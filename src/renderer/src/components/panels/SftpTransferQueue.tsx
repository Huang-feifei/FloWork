import { useEffect, useState } from "react";
import { HOST_KEY_CHANGED_PREFIX } from "@shared/protocol";
import type { SftpTransferJob, SftpTransferStatus } from "@shared/sftp-transfer";
import { api, errorText } from "../../api/client";
import { useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";

const labels: Record<SftpTransferStatus, string> = {
	queued: "排队中", running: "传输中", cancelling: "正在取消并清理", publishing: "正在保存",
	completed: "已完成", failed: "失败", cancelled: "已取消",
};
const isActive = (job: SftpTransferJob) => ["queued", "running", "cancelling", "publishing"].includes(job.status);

export function formatTransferSize(n: number | undefined): string {
	if (n === undefined) return "";
	if (n < 1024) return `${n} B`;
	const units = ["KB", "MB", "GB", "TB", "PB"];
	let value = n / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
	return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

export function SftpTransferQueue({ hostId, hostLabel }: { hostId: string; hostLabel: string }) {
	const [jobs, setJobs] = useState<SftpTransferJob[]>([]);
	const [loadError, setLoadError] = useState<string>();
	const [expanded, setExpanded] = useState(true);

	useEffect(() => {
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const poll = async () => {
			try {
				const all = await api.transfers.list();
				if (stopped) return;
				setJobs(all.filter((job) => job.hostId === hostId));
				setLoadError(undefined);
			} catch (error) {
				if (!stopped) setLoadError(errorText(error));
			} finally {
				if (!stopped) timer = setTimeout(() => void poll(), 900);
			}
		};
		void poll();
		return () => { stopped = true; clearTimeout(timer); };
	}, [hostId]);

	const active = jobs.filter(isActive);
	const ended = jobs.filter((job) => !isActive(job));
	const failed = ended.filter((job) => job.status === "failed").length;
	return (
		<section className="shrink-0 border-t border-border" aria-label="SFTP 传输队列">
			<button type="button" onClick={() => setExpanded(!expanded)} aria-expanded={expanded} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11.5px] text-muted hover:bg-panel-2">
				<span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
				<span>SFTP 传输队列</span>
				<span className="ml-auto">{active.length ? `${active.length} 项待处理` : "无进行中任务"}{failed > 0 && <span className="ml-2 text-err">{failed} 项失败</span>}</span>
			</button>
			{expanded && (jobs.length > 0 || loadError) && (
				<div className="max-h-44 space-y-1 overflow-y-auto px-2 pb-1.5">
					{loadError && <div role="status" className="px-1 text-[11.5px] text-err">无法刷新队列：{loadError}</div>}
					{[...active, ...ended].map((job) => <TransferRow key={`${job.id}:${job.attempt}`} job={job} hostLabel={hostLabel} />)}
				</div>
			)}
		</section>
	);
}

function TransferRow({ job, hostLabel }: { job: SftpTransferJob; hostLabel: string }) {
	const [pending, setPending] = useState(false);
	const pushNotice = useApp((app) => app.pushNotice);
	const isCopy = job.direction === "copy";
	const direction = isCopy ? "复制" : job.direction === "upload" ? "上传" : "下载";
	const status = isCopy && job.status === "running" ? "复制中" : isCopy && job.status === "publishing" ? "正在保存副本" : labels[job.status];
	const paths = job.remoteTargetPath ? `来源：${job.remotePath}\n目标：${job.remoteTargetPath}` : job.remotePath;
	const total = job.bytesTotal;
	const keyChanged = job.error?.startsWith(`${HOST_KEY_CHANGED_PREFIX}${job.hostId}\n`) ?? false;
	const message = keyChanged ? "服务器的主机密钥与本机记录不一致" : job.error;
	const progressText = `${formatTransferSize(job.bytesTransferred)}${total === null ? "" : ` / ${formatTransferSize(total)}`}`;
	const canCancel = job.status === "queued" || job.status === "running";
	const canRetry = job.status === "failed" || job.status === "cancelled";

	const action = async (kind: "cancel" | "retry") => {
		setPending(true);
		try {
			if (kind === "cancel") await api.transfers.cancel(job.id);
			else if (await askConfirm({
				title: isCopy ? "重试 SFTP 复制" : "重试 SFTP 传输",
				message: isCopy
					? `主机：${hostLabel}\n${paths}\n\n从头复制文件？已有文件不会被覆盖。`
					: `通过 SSH 连接 ${hostLabel}，从头${direction} ${job.remotePath}？已有文件不会被覆盖。`,
				confirmLabel: "重试",
			})) {
				await api.transfers.retry(job.id);
			}
		} catch (error) {
			pushNotice("error", errorText(error));
		} finally {
			setPending(false);
		}
	};

	const buttonStyle = "shrink-0 rounded-full px-2 py-0.5 text-primary hover:bg-highlight disabled:opacity-40";
	return (
		<div className="rounded-[10px] bg-panel-2 px-2 py-1.5 text-[11.5px] text-muted">
			<div className="flex items-center gap-1.5">
				<span className="min-w-0 flex-1 truncate text-fg/85" title={paths}>{direction} · {job.name}</span>
				{canCancel && <button className={buttonStyle} type="button" disabled={pending} onClick={() => void action("cancel")} aria-label={`取消${direction} ${job.name}`}>取消</button>}
				{keyChanged && <button className={buttonStyle} type="button" onClick={() => errorText(job.error)}>核对指纹</button>}
				{canRetry && <button className={buttonStyle} type="button" disabled={pending} onClick={() => void action("retry")} aria-label={`重试${direction} ${job.name}`}>重试</button>}
			</div>
			<div className="flex flex-wrap justify-between gap-x-1.5 text-[11px]">
				<span className={job.status === "failed" ? "text-err" : ""}>{status}{job.attempt > 1 ? ` · 第 ${job.attempt} 次` : ""}</span>
				<span className="tabular-nums">{progressText}</span>
			</div>
			{isActive(job) && <progress className="block h-1 w-full accent-primary" aria-label={`${direction} ${job.name}的进度`} max={total || 1} value={total === null ? undefined : total === 0 ? 1 : job.bytesTransferred} />}
			{message && <div className="break-words text-err">{message}</div>}
			{job.warning && <div className="break-words text-muted">{job.warning}</div>}
		</div>
	);
}
