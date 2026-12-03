import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { PORT_FORWARD_BIND_HOST, type PortForward, type PortForwardInput, type PortForwardStatus } from "@shared/port-forward";
import { api, errorText, hostKeyErrorHost } from "../../api/client";
import { useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Icon } from "../Icon";
import { WorkbenchEmpty } from "../PageHeading";
import { Badge, Button, Field, Input, Select } from "../ui";

const STATUS: Record<PortForwardStatus, { label: string; tone: "muted" | "ok" | "warn" | "err" }> = {
	stopped: { label: "已停止", tone: "muted" },
	starting: { label: "启动中", tone: "warn" },
	running: { label: "监听中", tone: "ok" },
	stopping: { label: "停止中", tone: "warn" },
	failed: { label: "启动失败", tone: "err" },
	disconnected: { label: "已断开", tone: "err" },
};

function endpoint(forward: PortForward): string {
	return `${PORT_FORWARD_BIND_HOST}:${forward.listenPort}`;
}

function destination(forward: PortForward): string {
	if (forward.kind === "dynamic") return "SOCKS5 代理";
	const host = forward.destinationHost.includes(":") ? `[${forward.destinationHost}]` : forward.destinationHost;
	return `${host}:${forward.destinationPort}`;
}

export function PortForwardPanel() {
	const hosts = useApp((s) => s.hosts);
	const sshAvailable = useApp((s) => s.info?.ssh);
	const [forwards, setForwards] = useState<PortForward[] | null>(null);
	const [error, setError] = useState("");
	const [listError, setListError] = useState("");
	const [hostId, setHostId] = useState("");
	const [name, setName] = useState("");
	const [kind, setKind] = useState<PortForwardInput["kind"]>("local");
	const [listenPort, setListenPort] = useState("");
	const [destinationHost, setDestinationHost] = useState("127.0.0.1");
	const [destinationPort, setDestinationPort] = useState("");
	const activeHost = hosts.find((host) => host.id === hostId)?.id ?? hosts[0]?.id ?? "";
	const request = useRef(0);
	const mounted = useRef(false);
	const pending = useRef(new Set<string>());
	const [busy, setBusy] = useState<string[]>([]);

	const refresh = useCallback(async () => {
		const sequence = ++request.current;
		try {
			const list = await api.forwards.list();
			if (mounted.current && sequence === request.current) { setForwards(list); setListError(""); }
		} catch (err) {
			if (mounted.current && sequence === request.current) setListError(errorText(err));
		}
	}, []);

	useEffect(() => {
		mounted.current = true;
		let cancelled = false;
		let timer: number;
		const poll = async () => {
			await refresh();
			if (!cancelled) timer = window.setTimeout(() => void poll(), 2000);
		};
		void poll();
		return () => { mounted.current = false; cancelled = true; window.clearTimeout(timer); request.current++; };
	}, [refresh]);

	const operate = async (key: string, action: () => Promise<void>) => {
		if (pending.current.has(key)) return;
		pending.current.add(key);
		setBusy([...pending.current]);
		setError("");
		try { await action(); }
		catch (err) { if (mounted.current) setError(errorText(err)); }
		finally {
			pending.current.delete(key);
			if (mounted.current) { setBusy([...pending.current]); void refresh(); }
		}
	};

	const save = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const base = { name: name.trim(), hostId: activeHost, listenPort: Number(listenPort) };
		const input: PortForwardInput = kind === "local" ? { ...base, kind, destinationHost, destinationPort: Number(destinationPort) } : { ...base, kind };
		void operate("create", async () => {
			await api.forwards.create(input);
			if (mounted.current) { setName(""); setListenPort(""); }
		});
	};

	const start = (forward: PortForward) => void operate(`start:${forward.id}`, async () => {
		const host = hosts.find((item) => item.id === forward.hostId);
		if (!host) return;
		const target = host.name ? `${host.name} (${host.host})` : host.host;
		const message = forward.kind === "local"
			? `通过「${target}」建立连接，将 FloWork 后端所在设备的 ${endpoint(forward)} 转发到 SSH 主机可访问的 ${destination(forward)}。`
			: `通过「${target}」在 FloWork 后端所在设备的 ${endpoint(forward)} 启用 SOCKS5 代理。能访问该回环端口的本机程序无需密码即可通过 SSH 主机连接目的地址。`;
		if (await askConfirm({ title: `启动「${forward.name}」？`, message, confirmLabel: "启动转发" }) && mounted.current) await api.forwards.start(forward.id);
	});

	const remove = (forward: PortForward) => void operate(`remove:${forward.id}`, async () => {
		if (await askConfirm({ title: "删除转发定义", message: `删除「${forward.name}」？如果正在监听，也会停止转发。`, confirmLabel: "删除", danger: true }) && mounted.current) await api.forwards.remove(forward.id);
	});

	return (
		<section className="fw-remote-content space-y-4" aria-label="端口转发">
			<header className="flex flex-wrap items-start justify-between gap-2">
				<div>
					<h2 className="text-sm font-semibold text-fg">端口转发</h2>
					<p className="mt-1 text-[12px] text-muted">仅监听 FloWork 后端所在设备的 {PORT_FORWARD_BIND_HOST}。保存定义不会启动转发，断线后不会自动重连。</p>
					<p className="mt-1 text-[12px] text-muted">只支持直连 OpenSSH，不支持 ProxyJump 或 ProxyCommand。若提示主机密钥未验证，请先在本机核对并保存该主机的密钥。</p>
				</div>
				<Button size="sm" variant="ghost" onClick={() => void refresh()}><Icon name="refresh" className="size-4" />刷新</Button>
			</header>
			{sshAvailable === null && <p className="fw-remote-warning" role="status">未找到 OpenSSH 客户端。仍可保存定义，但不能启动转发。</p>}
			{listError && <p role="status" className="text-[12px] text-err">无法刷新转发列表：{listError}</p>}
			{error && <p role="alert" className="text-[12px] text-err">{error}</p>}
			{hosts.length > 0 && <form onSubmit={save} className="fw-card p-4">
				<fieldset disabled={busy.includes("create")} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
					<Field label="名称"><Input required maxLength={100} value={name} onChange={(event) => setName(event.target.value)} /></Field>
					<Field label="SSH 主机"><Select value={activeHost} onChange={(event) => setHostId(event.target.value)}>{hosts.map((host) => <option key={host.id} value={host.id}>{host.name || host.host}</option>)}</Select></Field>
					<Field label="转发类型"><Select value={kind} onChange={(event) => setKind(event.target.value === "dynamic" ? "dynamic" : "local")}>
						<option value="local">本地转发</option><option value="dynamic">动态转发（SOCKS5）</option>
					</Select></Field>
					<Field label="本地监听端口"><Input required type="number" min={1} max={65535} value={listenPort} onChange={(event) => setListenPort(event.target.value)} /></Field>
					{kind === "local" && <>
						<Field label="目的地址（从 SSH 主机访问）"><Input required maxLength={254} value={destinationHost} onChange={(event) => setDestinationHost(event.target.value)} /></Field>
						<Field label="目的端口"><Input required type="number" min={1} max={65535} value={destinationPort} onChange={(event) => setDestinationPort(event.target.value)} /></Field>
					</>}
					<div className="flex items-end sm:col-span-2 lg:col-span-3"><Button type="submit" variant="primary" size="sm" disabled={!activeHost || !name.trim() || busy.includes("create")}>
						<Icon name="plus" className="size-4" />{busy.includes("create") ? "保存中…" : "保存定义"}
					</Button></div>
				</fieldset>
			</form>}
			{!forwards && !listError && <p role="status" className="text-[12px] text-muted">正在读取端口转发…</p>}
			{forwards?.length === 0 && <WorkbenchEmpty icon="server" title="还没有转发定义" detail={hosts.length ? "保存定义后，从列表中手动启动转发。" : "请先在远程工作台添加一台 SSH 主机。"} />}
			{!!forwards?.length && <ul className="divide-y divide-border rounded-md border border-border" aria-label="已保存的转发">
				{forwards.map((forward) => {
					const host = hosts.find((item) => item.id === forward.hostId);
					const status = STATUS[forward.status];
					const removable = busy.includes(`remove:${forward.id}`);
					const startPending = busy.includes(`start:${forward.id}`);
					const stopPending = busy.includes(`stop:${forward.id}`);
					const canStop = forward.status === "starting" || forward.status === "running";
					return <li key={forward.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
						<div className="min-w-0 flex-1">
							<div className="flex flex-wrap items-center gap-2"><strong className="break-all text-sm text-fg">{forward.name}</strong><Badge tone={status.tone}>{status.label}</Badge></div>
							<p className="mt-1 break-all font-mono text-[12px] text-muted">{endpoint(forward)} → {destination(forward)} · {host?.name || host?.host || "主机已删除"}</p>
							{forward.error && <p className="mt-1 break-words text-[12px] text-err">{hostKeyErrorHost(forward.error) ? "服务器的主机密钥与本机记录不一致" : forward.error}</p>}
						</div>
						<div className="flex flex-wrap gap-1">
							{canStop || forward.status === "stopping" ? <Button size="sm" onClick={() => void operate(`stop:${forward.id}`, async () => { await api.forwards.stop(forward.id); })}
								disabled={!canStop || stopPending || removable} aria-label={`停止 ${forward.name}`}>{forward.status === "stopping" || stopPending ? "停止中…" : "停止"}</Button> :
								<Button size="sm" onClick={() => start(forward)} disabled={!host || sshAvailable === null || startPending || stopPending || removable}
									aria-label={`启动 ${forward.name}`}>{startPending ? "启动中…" : "启动"}</Button>}
							<Button size="sm" variant="ghost" disabled={removable || startPending || stopPending} onClick={() => remove(forward)} aria-label={`删除 ${forward.name}`}>删除</Button>
						</div>
					</li>;
				})}
			</ul>}
		</section>
	);
}
