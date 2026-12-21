import { useMemo, useState } from "react";
import { type NoticeRecord, useApp } from "../store";
import { askConfirm } from "./ConfirmDialog";
import { Icon } from "./Icon";
import { Button, Modal, Segmented } from "./ui";
import "./notice-center.css";

function formatTime(time: number): string {
	const date = new Date(time);
	if (Number.isNaN(date.getTime())) return "";
	return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

const LEVEL_LABEL: Record<NoticeRecord["level"], string> = { info: "提示", warning: "警告", error: "错误" };

/** 标题栏消息中心入口，显示未读数量。 */
export function NoticeCenterButton() {
	const history = useApp((s) => s.noticeHistory);
	const open = useApp((s) => s.noticeCenterOpen);
	const setOpen = useApp((s) => s.setNoticeCenterOpen);
	const unread = history.filter((item) => !item.read).length;
	return (
		<button type="button" className={`fw-notice-trigger ${open ? "is-open" : ""}`} aria-label={`消息中心${unread ? `（${unread} 条未读）` : ""}`} title={unread ? `消息中心 · ${unread} 条未读` : "消息中心"} aria-expanded={open} onClick={() => setOpen(!open)}>
			<Icon name="bell" className="size-4" />
			{unread > 0 && <span className="fw-notice-badge">{unread > 99 ? "99+" : unread}</span>}
		</button>
	);
}

/** 本机消息历史：保留应用内提示，支持按类别筛选、删除单条和清空。 */
export function NoticeCenterDialog() {
	const open = useApp((s) => s.noticeCenterOpen);
	const history = useApp((s) => s.noticeHistory);
	const setOpen = useApp((s) => s.setNoticeCenterOpen);
	const clear = useApp((s) => s.clearNoticeHistory);
	const remove = useApp((s) => s.removeNoticeRecord);
	const [filter, setFilter] = useState("all");
	const visible = useMemo(() => filter === "error" ? history.filter((item) => item.level === "error") : filter === "warning" ? history.filter((item) => item.level === "warning") : history, [filter, history]);
	if (!open) return null;
	const close = () => setOpen(false);
	const clearAll = async () => {
		if (!(await askConfirm({ title: "清空消息记录？", message: "将清空本机保存的全部历史消息，当前右下角尚未关闭的提示不受影响。", confirmLabel: "清空记录", danger: true }))) return;
		clear();
	};
	return (
		<Modal title="消息中心" width="w-[640px]" onClose={close}
			footer={<><Button variant="ghost" disabled={history.length === 0} onClick={() => void clearAll()}><Icon name="trash-2" className="size-3.5" />清空记录</Button><div className="flex-1" /><Button variant="primary" onClick={close}>关闭</Button></>}>
			<div className="fw-notice-dialog-head">
				<p>保留本机最近 {history.length} 条应用提示；不会上传到网络。</p>
				<Segmented items={[{ id: "all", label: "全部" }, { id: "warning", label: "警告" }, { id: "error", label: "错误" }]} active={filter} onChange={setFilter} />
			</div>
			{visible.length === 0 ? <div className="fw-notice-empty"><Icon name="bell" className="size-6" /><strong>{history.length ? "这个分类没有消息" : "暂时没有消息"}</strong><p>应用运行期间的错误、警告和后台任务提示会记录在这里。</p></div> : (
				<ul className="fw-notice-list">
					{visible.map((item) => (
						<li key={item.id} className="fw-notice-item" data-level={item.level}>
							<span className="fw-notice-dot" aria-hidden="true" />
							<div className="min-w-0 flex-1"><p>{item.text}</p><small>{LEVEL_LABEL[item.level]} · {formatTime(item.at)}</small></div>
							<button type="button" className="fw-notice-remove" aria-label="删除这条消息" title="删除这条消息" onClick={() => remove(item.id)}><Icon name="x" className="size-3.5" /></button>
						</li>
					))}
				</ul>
			)}
		</Modal>
	);
}
