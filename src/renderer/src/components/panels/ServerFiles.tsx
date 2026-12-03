/** 目录浏览与传输可走 SFTP；预览、编辑及文件管理仍走旧 SSH Shell 接口。 */
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ServerDirListing, WorkspaceEntry } from "@shared/protocol";
import { SFTP_HOME_DIRECTORY } from "@shared/sftp-transfer";
import { api, errorText } from "../../api/client";
import { useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Icon } from "../Icon";
import { askText } from "../PromptDialog";
import { Menu, type MenuItem } from "../sidebar/Menu";
import { ServerFileEditor } from "./ServerFileEditor";
import { formatTransferSize, SftpTransferQueue } from "./SftpTransferQueue";

function parentOf(path: string): string {
	const cut = path.replace(/\/+$/, "").lastIndexOf("/");
	return cut <= 0 ? "/" : path.slice(0, cut);
}

export interface ServerFilesProps {
	hostId?: string;
	initialPath?: string;
	dedicated?: boolean;
}

export function ServerFiles({ hostId, initialPath, dedicated = false }: ServerFilesProps = {}) {
	const project = useApp((s) => hostId === undefined ? s.projects.projects.find((p) => p.id === s.activeProjectId) : undefined);
	const selectedHostId = hostId ?? project?.hostId;
	const host = useApp((s) => s.hosts.find((h) => h.id === selectedHostId));
	if (!selectedHostId) return <div className="px-3 py-3 text-[12.5px] text-muted">{dedicated ? "请先选择要浏览的远程主机。" : "当前项目不是远程项目，没有服务器目录。"}</div>;

	const path = initialPath || (hostId !== undefined || dedicated ? SFTP_HOME_DIRECTORY : project?.path || SFTP_HOME_DIRECTORY);
	const hostLabel = host ? host.name || `${host.user ? `${host.user}@` : ""}${host.host}` : "远程主机";
	// The project panel follows the project, never the active terminal's cwd. Explicit hosts are independent of project switches.
	const scope = JSON.stringify([dedicated, selectedHostId, project?.id, path, host?.host, host?.port, host?.user, host?.auth, host?.keyPath, host?.createdAt]);
	return <ServerFilesForHost key={scope} hostId={selectedHostId} hostLabel={hostLabel} initialPath={path} passwordProfile={host?.auth === "password"} dedicated={dedicated} />;
}

type HostFiles = { hostId: string; hostLabel: string; initialPath: string; passwordProfile: boolean };
type Pane = "left" | "right";
type CopyToOtherPane = { targetPath?: string; onCopy: (entry: WorkspaceEntry) => void };

function ServerFilesForHost({ dedicated, ...host }: HostFiles & { dedicated: boolean }) {
	const [split, setSplit] = useState(false);
	const [rightPath, setRightPath] = useState(host.initialPath);
	const [preview, setPreview] = useState<string | null>(null);
	const [listings, setListings] = useState<Record<Pane, ServerDirListing | null>>({ left: null, right: null });
	const currentListings = useRef(listings);
	const opener = useRef<HTMLElement | null>(null);
	const splitButton = useRef<HTMLButtonElement>(null);

	const updateListing = useCallback((pane: Pane, listing: ServerDirListing | null) => {
		if (currentListings.current[pane] === listing) return;
		// Invalidate immediately on navigation, even before React renders the disabled menu item.
		currentListings.current = { ...currentListings.current, [pane]: listing };
		setListings(currentListings.current);
	}, []);
	const updateLeft = useCallback((listing: ServerDirListing | null) => updateListing("left", listing), [updateListing]);
	const updateRight = useCallback((listing: ServerDirListing | null) => updateListing("right", listing), [updateListing]);
	useLayoutEffect(() => () => { currentListings.current = { left: null, right: null }; }, []);

	const copyAction = (pane: Pane): CopyToOtherPane | undefined => {
		if (!split) return;
		const other = pane === "left" ? "right" : "left";
		const source = listings[pane];
		const target = listings[other];
		const stillCurrent = () => currentListings.current[pane] === source && currentListings.current[other] === target;
		return {
			targetPath: target?.path,
			onCopy: async (entry) => {
				if (!source || !target || source.path === target.path || entry.type !== "file" || !source.entries.includes(entry) || !stillCurrent()) return;
				const { pushNotice } = useApp.getState();
				const ok = await askConfirm({
					title: "复制到另一栏",
					message: `主机：${host.hostLabel}\n来源：${entry.path}\n目标目录（${other === "right" ? "右侧" : "左侧"}）：${target.path}\n\n通过 SFTP 创建副本，不会覆盖已有文件。`,
					confirmLabel: "排队复制",
				});
				if (!ok) return;
				if (!stillCurrent()) {
					pushNotice("info", "主机或双栏目录已变更，未将复制加入队列。");
					return;
				}
				try {
					const job = await api.transfers.copy(host.hostId, entry.path, target.path);
					pushNotice("info", `已加入 SFTP 复制队列：${job.name}`);
				} catch (error) {
					pushNotice("error", errorText(error));
				}
			},
		};
	};

	const openEditor = (path: string) => {
		opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		setPreview(path);
	};
	useEffect(() => {
		if (preview || !opener.current) return;
		(opener.current.isConnected && opener.current !== document.body ? opener.current : splitButton.current)?.focus();
		opener.current = null;
	}, [preview]);
	const queue = <SftpTransferQueue hostId={host.hostId} hostLabel={host.hostLabel} />;
	const passwordNote = host.passwordProfile && (
		<p className="shrink-0 border-b border-border bg-panel-2 px-3 py-2 text-[11.5px] leading-relaxed text-muted">
			SFTP 传输仅在不使用代理或外部 SSH 助手的直连中支持已保存的密码，并要求主机密钥已受信任。通过 ProxyJump 浏览和传输时请改用 SSH Agent 或私钥。
		</p>
	);

	if (!dedicated) return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			{passwordNote}
			<ServerFilesPane {...host} footer={queue} />
		</div>
	);

	return (
		<section className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col" aria-label="SFTP 文件工作台">
			<div inert={preview !== null} className="flex min-h-0 flex-1 flex-col">
				<div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-term-bar px-3 py-2">
					<h2 className="min-w-0 truncate text-[13px] font-medium" title={host.hostLabel}>服务器文件 · {host.hostLabel}</h2>
					<span className="flex-1 text-[11.5px] text-muted">{split ? "在同一主机上并排查看目录；右键可将文件复制到另一栏。" : "双击打开文件或目录，右键查看更多操作。"}</span>
					<button ref={splitButton} type="button" aria-pressed={split} onClick={() => {
						if (split) updateRight(null);
						setSplit(!split);
					}} className="shrink-0 rounded-full bg-panel-2 px-3 py-1.5 text-[12px] hover:bg-highlight">双栏对比</button>
				</div>
				{passwordNote}
				<div className={`grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] ${split ? "grid-cols-2 divide-x divide-border" : "grid-cols-1"}`}>
					<ServerFilesPane {...host} paneLabel={split ? "左侧目录" : "服务器目录"} onOpenFile={openEditor} onListingChange={updateLeft} copyToOther={copyAction("left")} />
					{split && <ServerFilesPane {...host} initialPath={rightPath} paneLabel="右侧目录" onPathChange={setRightPath} onOpenFile={openEditor} onListingChange={updateRight} copyToOther={copyAction("right")} />}
				</div>
				{queue}
			</div>
			{preview && <ServerFileEditor path={preview} hostId={host.hostId} onClose={() => setPreview(null)} />}
		</section>
	);
}

function ServerFilesPane({ hostId, hostLabel, initialPath, paneLabel, footer, onPathChange, onOpenFile, onListingChange, copyToOther }: Omit<HostFiles, "passwordProfile"> & {
	paneLabel?: string;
	footer?: ReactNode;
	onPathChange?: (path: string) => void;
	onOpenFile?: (path: string) => void;
	onListingChange?: (listing: ServerDirListing | null) => void;
	copyToOther?: CopyToOtherPane;
}) {
	const { openPreview, pushNotice } = useApp.getState();
	const [startPath] = useState(initialPath);
	const [listing, setListing] = useState<ServerDirListing | null>(null);
	const [draft, setDraft] = useState(startPath);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [menu, setMenu] = useState<{ x: number; y: number; entry: WorkspaceEntry | null } | null>(null);
	const [picking, setPicking] = useState(false);
	const loadSequence = useRef(0);

	const load = useCallback(
		async (target: string) => {
			const sequence = ++loadSequence.current;
			onListingChange?.(null);
			setMenu(null);
			setBusy(true);
			try {
				const next = await api.server.list(hostId, target);
				if (sequence !== loadSequence.current) return;
				setListing(next);
				setDraft(next.path);
				setError(null);
				onPathChange?.(next.path);
				onListingChange?.(next);
			} catch (e) {
				if (sequence !== loadSequence.current) return;
				setListing(null);
				setError(errorText(e));
				// 读不到也要把路径显示出来，方便改一个可用的路径
				setDraft(target);
			} finally {
				if (sequence === loadSequence.current) setBusy(false);
			}
		},
		[hostId, onPathChange, onListingChange],
	);

	useLayoutEffect(() => () => { loadSequence.current++; }, []);
	useEffect(() => { void load(startPath); }, [startPath, load]);

	const current = listing?.path ?? startPath;
	const canManage = !busy && listing !== null;
	const canTransfer = !picking && canManage;
	const refresh = () => { if (!busy) void load(listing?.path ?? (draft || "/")); };
	const pickTransfer = async (entry?: WorkspaceEntry) => {
		if (!canTransfer || !listing) return;
		setPicking(true);
		try {
			const job = entry
				? await api.transfers.pickDownload(hostId, entry.path)
				: await api.transfers.pickUpload(hostId, listing.path);
			if (job) pushNotice("info", `已加入 SFTP ${entry ? "下载" : "上传"}队列：${job.name}`);
		} catch (e) {
			pushNotice("error", errorText(e));
		} finally {
			setPicking(false);
		}
	};

	const changeEntry = async (sequence: number, change: () => Promise<unknown>) => {
		if (sequence !== loadSequence.current) return;
		try {
			await change();
			if (sequence === loadSequence.current) await load(current);
		} catch (e) {
			pushNotice("error", errorText(e));
		}
	};

	const createEntry = async (type: "file" | "dir") => {
		if (!canManage) return;
		const sequence = loadSequence.current;
		const name = (
			await askText({
				title: type === "file" ? "新建文件" : "新建文件夹",
				placeholder: type === "file" ? "文件名，例如 app.conf" : "文件夹名",
			})
		)?.trim();
		if (name) await changeEntry(sequence, () => api.server.create(hostId, `${current.replace(/\/$/, "")}/${name}`, type));
	};

	const renameEntry = async (entry: WorkspaceEntry) => {
		const sequence = loadSequence.current;
		const name = (await askText({ title: "重命名", defaultValue: entry.name }))?.trim();
		if (name && name !== entry.name) await changeEntry(sequence, () => api.server.rename(hostId, entry.path, name));
	};

	const removeEntry = async (entry: WorkspaceEntry) => {
		const sequence = loadSequence.current;
		const ok = await askConfirm({
			title: `删除${entry.type === "dir" ? "文件夹" : "文件"}`,
			message: `确定永久删除 ${entry.path}？服务器上没有回收站，无法恢复${entry.type === "dir" ? "，目录内容会一并删除" : ""}。`,
			confirmLabel: "永久删除",
			danger: true,
		});
		if (ok) await changeEntry(sequence, () => api.server.remove(hostId, entry.path));
	};

	const moveEntry = async (entry: WorkspaceEntry) => {
		const sequence = loadSequence.current;
		const target = (
			await askText({
				title: "移动到目录（服务器绝对路径）",
				defaultValue: parentOf(entry.path),
				placeholder: "/etc/nginx",
			})
		)?.trim();
		if (target) await changeEntry(sequence, () => api.server.move(hostId, entry.path, target));
	};

	const openEntry = (entry: WorkspaceEntry) => {
		if (!canManage) return;
		if (entry.type === "dir") void load(entry.path);
		else if (onOpenFile) onOpenFile(entry.path);
		else openPreview(entry.path, hostId);
	};

	const menuItems: MenuItem[] = (() => {
		const entry = menu?.entry ?? null;
		const items: MenuItem[] = [];
		if (entry) {
			items.push({ label: entry.type === "dir" ? "打开目录" : "预览（SSH Shell）", onClick: () => openEntry(entry) });
			if (entry.type === "file" && canTransfer) items.push({ label: "SFTP 下载到本地…", onClick: () => void pickTransfer(entry) });
			if (entry.type === "file" && copyToOther) {
				const hint = !canManage || !copyToOther.targetPath ? "需两栏均读取成功" : current === copyToOther.targetPath ? "同一目录" : undefined;
				items.push({ label: "复制到另一栏…", hint, disabled: hint !== undefined, onClick: () => copyToOther.onCopy(entry) });
			}
			items.push({ separator: true, label: "" });
			items.push({ label: "重命名…", onClick: () => void renameEntry(entry) });
			items.push({ label: "移动到…", onClick: () => void moveEntry(entry) });
			items.push({ label: "复制绝对路径", onClick: () => void navigator.clipboard.writeText(entry.path) });
			items.push({ label: "删除", danger: true, onClick: () => void removeEntry(entry) });
			return items;
		}
		if (canTransfer) items.push({ label: "SFTP 上传文件到此处…", onClick: () => void pickTransfer() });
		if (canManage) {
			items.push({ label: "新建文件…", onClick: () => void createEntry("file") });
			items.push({ label: "新建文件夹…", onClick: () => void createEntry("dir") });
			items.push({ separator: true, label: "" });
		}
		items.push({ label: "刷新", onClick: refresh });
		return items;
	})();

	return (
		<div role={paneLabel ? "region" : undefined} aria-label={paneLabel} className="flex min-h-0 min-w-0 flex-1 flex-col">
			{/* 路径栏 */}
			<div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1.5">
				<button
					type="button"
					title="返回上一级"
					disabled={busy || !listing?.parent}
					onClick={() => listing?.parent && void load(listing.parent)}
					className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-30"
				>
					<Icon name="arrow-up" className="size-4" />
				</button>
				<button
					type="button"
					title="回到登录目录"
					disabled={busy}
					onClick={() => void load(SFTP_HOME_DIRECTORY)}
					className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-30"
				>
					<Icon name="server" className="size-4" />
				</button>
				<input
					aria-label={`${paneLabel ?? "服务器目录"}路径`}
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !busy) void load(draft || "/");
						if (e.key === "Escape") setDraft(current);
					}}
					spellCheck={false}
					className="term min-w-0 flex-1 rounded-full bg-panel-2 px-3 py-1.5 text-[11.5px] outline-none focus:ring-4 focus:ring-primary/10"
				/>
				{paneLabel && <button type="button" title="复制当前目录路径" disabled={!canManage} onClick={() => void navigator.clipboard.writeText(current).then(() => pushNotice("info", "已复制目录路径"), (e) => pushNotice("error", errorText(e)))} className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-30">
					<Icon name="copy" className="size-4" />
				</button>}
				<button
					type="button"
					title="刷新"
					disabled={busy}
					onClick={refresh}
					className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-30"
				>
					<Icon name="refresh" className="size-4" />
				</button>
			</div>

			<div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-[11.5px] text-muted">
				<span className="truncate">{paneLabel ?? hostLabel}</span>
				<div className="flex-1" />
				<span aria-live="polite">{busy ? "读取中…" : error ? "读取失败" : `${listing?.entries.length ?? 0} 项`}</span>
			</div>

			<div
				onContextMenu={(e) => {
					if (e.target === e.currentTarget) {
						e.preventDefault();
						setMenu({ x: e.clientX, y: e.clientY, entry: null });
					}
				}}
				className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5 text-[12.5px] leading-6"
			>
				{!busy && error && <div className="break-words px-3 py-2 text-err">{error}</div>}
				{!busy && listing && listing.entries.length === 0 && <div className="px-3 py-2 text-muted">没有可浏览的条目。通过 SFTP 浏览时不会显示符号链接、特殊文件或不可表示的名称。</div>}
				{listing?.entries.map((entry) => (
					<button
						key={entry.path}
						type="button"
						disabled={!canManage}
						onClick={(e) => {
							setMenu(null);
							if (e.detail === 0) openEntry(entry); // Keyboard activation; pointer uses double-click.
						}}
						onDoubleClick={() => openEntry(entry)}
						onKeyDown={(e) => {
							if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
							e.preventDefault();
							const rect = e.currentTarget.getBoundingClientRect();
							setMenu({ x: rect.left, y: rect.bottom, entry });
						}}
						onContextMenu={(e) => {
							e.preventDefault();
							if (canManage) setMenu({ x: e.clientX, y: e.clientY, entry });
						}}
						title={entry.path}
						className={`group flex h-8 w-full cursor-default items-center gap-2 rounded-[10px] px-2 text-left hover:bg-panel-2 ${entry.ignored ? "text-muted/70" : "text-fg/85"}`}
					>
						<Icon
							name={entry.type === "dir" ? "folder" : "file-code"}
							className={`size-4 shrink-0 ${entry.type === "dir" ? "text-muted" : "text-faint"}`}
						/>
						<span className="min-w-0 flex-1 truncate">{entry.name}</span>
						{entry.type === "file" && <span className="shrink-0 text-[11px] text-faint">{formatTransferSize(entry.size)}</span>}
					</button>
				))}
			</div>

			{footer}

			{/* 底部操作条 */}
			<div className={`flex shrink-0 items-center gap-2 border-t border-border px-3 py-2.5 text-[12.5px] ${paneLabel ? "flex-wrap" : ""}`}>
				<button
					type="button"
					disabled={!canTransfer}
					onClick={() => void pickTransfer()}
					className="flex h-8 items-center rounded-full bg-panel-2 px-3.5 hover:bg-highlight disabled:opacity-40"
				>
					SFTP 上传…
				</button>
				<button
					type="button"
					onClick={() => void createEntry("dir")}
					disabled={!canManage}
					className="flex h-8 items-center rounded-full px-3.5 text-muted hover:bg-panel-2 hover:text-fg disabled:opacity-40"
				>
					新建文件夹
				</button>
				{!paneLabel && <div className="flex-1" />}
				<span className="truncate text-[11.5px] text-faint" title="文件预览、编辑、新建、移动与删除仍需要 SSH Shell">管理需 SSH Shell</span>
			</div>

			{menu && <Menu items={menuItems} position={{ x: menu.x, y: menu.y }} onClose={() => setMenu(null)} />}
		</div>
	);
}
