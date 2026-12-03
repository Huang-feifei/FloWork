import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import {
	TERMINAL_LOG_MAX_BYTES, TERMINAL_LOG_MAX_COUNT, TERMINAL_SNIPPET_MAX_BYTES, TERMINAL_SNIPPET_MAX_COUNT, TERMINAL_SNIPPET_MAX_NAME,
	type TerminalExtrasMethods, type TerminalLogStatus, type TerminalSnippetInput,
} from "@shared/terminal-extras";
import { errorText } from "../../api/client";
import { transport } from "../../api/transport";
import { askConfirm } from "../ConfirmDialog";
import { Badge, Button, Field, Input, Modal, Segmented, TextArea } from "../ui";

function call<M extends keyof TerminalExtrasMethods>(method: M, params: TerminalExtrasMethods[M]["params"]): Promise<TerminalExtrasMethods[M]["result"]> {
	return transport.request(method, params) as Promise<TerminalExtrasMethods[M]["result"]>;
}

const loadSnippets = () => call("terminalExtras.listSnippets", undefined);
const loadLogs = () => call("terminalExtras.listLogs", {});
const PANELS = [{ id: "snippets", label: "命令片段" }, { id: "logs", label: "终端日志" }];
const LOG_STATUS: Record<TerminalLogStatus, { label: string; tone: "muted" | "warn" | "err" }> = {
	recording: { label: "记录中", tone: "warn" },
	stopped: { label: "已停止", tone: "muted" },
	limited: { label: "达上限，已停止", tone: "warn" },
	error: { label: "写入失败，已停止", tone: "err" },
};

function useList<T>(load: () => Promise<T[]>, pollMs?: number) {
	const [items, setItems] = useState<T[] | null>(null);
	const [listError, setListError] = useState("");
	const [actionError, setActionError] = useState("");
	const [busy, setBusy] = useState(false);
	const pending = useRef(false);
	const mounted = useRef(false);
	const sequence = useRef(0);
	const refresh = useCallback(async () => {
		const seq = ++sequence.current;
		try {
			const next = await load();
			if (mounted.current && seq === sequence.current) { setItems(next); setListError(""); }
		} catch (err) {
			if (mounted.current && seq === sequence.current) setListError(errorText(err));
		}
	}, [load]);

	useEffect(() => {
		mounted.current = true;
		let cancelled = false;
		let timer: number | undefined;
		const poll = async () => {
			await refresh();
			if (!cancelled && pollMs !== undefined) timer = window.setTimeout(() => void poll(), pollMs);
		};
		void poll();
		return () => { mounted.current = false; cancelled = true; sequence.current++; window.clearTimeout(timer); };
	}, [pollMs, refresh]);

	const run = async (action: (isOpen: () => boolean) => Promise<void>, reload = true) => {
		if (pending.current) return;
		pending.current = true;
		setBusy(true);
		setActionError("");
		try { await action(() => mounted.current); }
		catch (err) { if (mounted.current) setActionError(errorText(err)); }
		finally {
			if (mounted.current && reload) await refresh();
			pending.current = false;
			if (mounted.current) setBusy(false);
		}
	};
	return { items, listError, actionError, busy, run, refresh };
}

function ListFeedback({ listError, actionError, loading }: { listError: string; actionError: string; loading: boolean }) {
	return <>
		{listError && <p role="status" className="text-[12px] text-err">无法刷新列表：{listError}</p>}
		{actionError && <p role="alert" className="text-[12px] text-err">{actionError}</p>}
		{loading && !listError && <p role="status" className="text-[12px] text-muted">正在读取…</p>}
	</>;
}

function Snippets({ fillCommand, onCopied }: { fillCommand: (command: string) => void; onCopied: () => void }) {
	const { items, listError, actionError, busy, run, refresh } = useList(loadSnippets);
	const [draft, setDraft] = useState<(TerminalSnippetInput & { id?: string }) | null>(null);
	const bytes = draft ? new TextEncoder().encode(draft.command.replaceAll("\r\n", "\n")).length : 0;
	const save = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!draft) return;
		const { id, ...input } = draft;
		void run(async (isOpen) => {
			if (id) await call("terminalExtras.updateSnippet", { id, input });
			else await call("terminalExtras.createSnippet", { input });
			if (isOpen()) setDraft(null);
		});
	};
	return <section className="space-y-3" aria-label="命令片段">
		<div className="flex flex-wrap items-start justify-between gap-2">
			<p className="max-w-[42ch] text-[12px] text-muted">片段以明文保存，不要保存密码或令牌。复制不会向终端发送内容。</p>
			<div className="flex gap-1">
				<Button size="sm" variant="ghost" disabled={busy} onClick={() => void refresh()}>刷新</Button>
				<Button size="sm" variant="primary" disabled={busy || !items || items.length >= TERMINAL_SNIPPET_MAX_COUNT} onClick={() => setDraft({ name: "", command: "" })}>新增片段</Button>
			</div>
		</div>
		<ListFeedback listError={listError} actionError={actionError} loading={items === null} />
		{draft && <form className="rounded-md border border-border p-3" onSubmit={save}>
			<fieldset className="space-y-3" disabled={busy}>
				<Field label={draft.id ? "编辑片段名称" : "片段名称"}><Input required value={draft.name} maxLength={TERMINAL_SNIPPET_MAX_NAME} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></Field>
				<Field label="命令" hint={`${bytes.toLocaleString()} / ${TERMINAL_SNIPPET_MAX_BYTES.toLocaleString()} 字节`}><TextArea required rows={4} value={draft.command} maxLength={TERMINAL_SNIPPET_MAX_BYTES} onChange={(event) => setDraft({ ...draft, command: event.target.value })} /></Field>
				<div className="flex gap-2">
					<Button size="sm" type="submit" variant="primary" disabled={!draft.name.trim() || !draft.command.trim() || bytes > TERMINAL_SNIPPET_MAX_BYTES}>保存</Button>
					<Button size="sm" onClick={() => setDraft(null)}>取消</Button>
				</div>
			</fieldset>
		</form>}
		{items?.length === 0 && <p className="text-sm text-muted">还没有保存的命令片段。</p>}
		{!!items?.length && <ul className="divide-y divide-border rounded-md border border-border">
			{items.map(({ id, name, command }) => <li key={id} className="flex flex-wrap items-start justify-between gap-2 p-3">
				<div className="min-w-[12rem] flex-1">
					<div className="break-all text-sm font-medium text-fg">{name}</div>
					<pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-all text-[12px] text-muted">{command}</pre>
				</div>
				<div className="flex flex-wrap gap-1">
					<Button size="sm" disabled={busy} aria-label={`复制片段 ${name}`} onClick={() => void run(async (isOpen) => {
						const confirmed = await askConfirm({ title: "复制命令片段？", message: `「${name}」只会复制到剪贴板，不会执行。请检查命令和终端提示符后再粘贴，尤其是多行命令。`, confirmLabel: "复制" });
						if (confirmed && isOpen()) { fillCommand(command); onCopied(); }
					}, false)}>复制</Button>
					<Button size="sm" variant="ghost" disabled={busy} aria-label={`编辑片段 ${name}`} onClick={() => setDraft({ id, name, command })}>编辑</Button>
					<Button size="sm" variant="ghost" disabled={busy} aria-label={`删除片段 ${name}`} onClick={() => void run(async (isOpen) => {
						const confirmed = await askConfirm({ title: "删除命令片段？", message: `将永久删除「${name}」。`, confirmLabel: "删除", danger: true });
						if (confirmed && isOpen()) { await call("terminalExtras.removeSnippet", { id }); if (isOpen() && draft?.id === id) setDraft(null); }
					})}>删除</Button>
				</div>
			</li>)}
		</ul>}
	</section>;
}

function Logs({ terminalId }: { terminalId: string | null }) {
	const { items, listError, actionError, busy, run, refresh } = useList(loadLogs, 2000);
	const latestTerminal = useRef(terminalId);
	useLayoutEffect(() => { latestTerminal.current = terminalId; }, [terminalId]);
	const activeLog = items?.find((log) => log.terminalId === terminalId && log.status === "recording");
	const stop = (id: string) => void run(async () => { await call("terminalExtras.stopLog", { terminalId: id }); });
	const start = () => {
		if (!terminalId) return;
		void run(async (isOpen) => {
			const confirmed = await askConfirm({
				title: "开启终端日志？",
				message: "只记录当前终端从现在起的输出，不单独记录按键；输入回显、密码、令牌或其他敏感输出仍可能被保存为本地明文。关闭此面板不会停止记录。",
				confirmLabel: "开启记录",
			});
			if (!confirmed || !isOpen()) return;
			if (latestTerminal.current !== terminalId) throw new Error("当前终端已切换，请重新选择是否开启记录");
			await call("terminalExtras.startLog", { terminalId });
		});
	};
	return <section className="space-y-3" aria-label="终端日志">
		<p className="text-[12px] text-muted">默认关闭。日志保存为本地明文，可能包含输入回显、敏感输出和终端控制字符。每份最多 {TERMINAL_LOG_MAX_BYTES / (1024 * 1024)} MiB，最多保留 {TERMINAL_LOG_MAX_COUNT} 份；达到写入上限或终端退出时停止。</p>
		<div className="flex flex-wrap items-center gap-2">
			<Badge tone={activeLog ? "warn" : "muted"}>{activeLog ? "当前终端 · 记录中" : !terminalId ? "没有运行中的当前终端" : !items ? "正在检查记录状态" : "当前终端 · 未记录"}</Badge>
			{activeLog ? <Button size="sm" disabled={busy} onClick={() => stop(activeLog.terminalId)}>停止记录</Button> :
				<Button size="sm" variant="primary" disabled={busy || !terminalId || !items || !!listError || items.length >= TERMINAL_LOG_MAX_COUNT} onClick={start}>开启记录</Button>}
			<Button size="sm" variant="ghost" disabled={busy} onClick={() => void refresh()}>刷新</Button>
		</div>
		<ListFeedback listError={listError} actionError={actionError} loading={items === null} />
		{items?.length === 0 && <p className="text-sm text-muted">还没有终端日志。</p>}
		{!!items?.length && <ul className="divide-y divide-border rounded-md border border-border" aria-label="所有终端日志">
			{items.map((log) => {
				const status = LOG_STATUS[log.status];
				const current = log.terminalId === terminalId;
				const time = new Date(log.startedAt).toLocaleString();
				return <li key={log.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
					<div className="min-w-0 flex-1">
						<div className="flex flex-wrap items-center gap-2 text-sm text-fg">{time}<Badge tone={status.tone}>{status.label}</Badge>{current && <Badge>当前终端</Badge>}</div>
						<p className="mt-1 break-all text-[12px] text-muted">终端 {log.terminalId} · {log.bytes.toLocaleString()} 字节</p>
					</div>
					<div className="flex flex-wrap gap-1">
						{!current && log.status === "recording" && <Button size="sm" disabled={busy} onClick={() => stop(log.terminalId)}>停止</Button>}
						<Button size="sm" disabled={busy} aria-label={`定位日志 ${time}`} onClick={() => void run(async () => {
							await call("terminalExtras.revealLog", { terminalId: log.terminalId, id: log.id });
						}, false)}>在文件管理器中定位</Button>
						<Button size="sm" variant="ghost" disabled={busy || log.status === "recording"} aria-label={`删除日志 ${time}`} onClick={() => void run(async (isOpen) => {
							const confirmed = await askConfirm({ title: "删除终端日志？", message: `将永久删除 ${time} 开始的记录。`, confirmLabel: "删除", danger: true });
							if (confirmed && isOpen()) await call("terminalExtras.removeLog", { terminalId: log.terminalId, id: log.id });
						})}>删除</Button>
					</div>
				</li>;
			})}
		</ul>}
	</section>;
}

export function TerminalExtras({ terminalId, fillCommand }: { terminalId: string | null; fillCommand: (command: string) => void }) {
	const [panel, setPanel] = useState<"snippets" | "logs" | null>(null);
	const close = () => setPanel(null);
	return <>
		<button type="button" className="shrink-0 rounded px-1.5 py-0.5 text-muted hover:bg-panel-2 hover:text-fg" onClick={() => setPanel("snippets")} aria-haspopup="dialog">片段 / 日志</button>
		{panel && <Modal title="命令片段与终端日志" onClose={close} width="w-[660px]">
			<div className="space-y-4 font-sans">
				<Segmented items={PANELS} active={panel} onChange={(id) => setPanel(id === "logs" ? "logs" : "snippets")} />
				{panel === "snippets" ? <Snippets fillCommand={fillCommand} onCopied={close} /> : <Logs terminalId={terminalId} />}
			</div>
		</Modal>}
	</>;
}
