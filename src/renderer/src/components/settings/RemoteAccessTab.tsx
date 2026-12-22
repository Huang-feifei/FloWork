import { useCallback, useEffect, useRef, useState } from "react";
import type { RemoteAccessState } from "@shared/remote";
import { api, errorText } from "../../api/client";
import { useApp } from "../../store";
import { askConfirm } from "../ConfirmDialog";
import { Icon } from "../Icon";
import { Button, Input, Toggle } from "../ui";

function formatCode(code: string): string {
	return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

function formatTime(value: number | undefined): string {
	if (!value) return "从未";
	return new Date(value).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** 远程连接设置：局域网配对、移动网页入口与设备管理。 */
export function RemoteAccessTab() {
	const version = useApp((s) => s.remoteVersion);
	const pushNotice = useApp((s) => s.pushNotice);
	const [state, setState] = useState<RemoteAccessState | null>(null);
	const [port, setPort] = useState("47820");
	const [relayUrl, setRelayUrl] = useState("");
	const [relayEnabled, setRelayEnabled] = useState(false);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState("");
	const [now, setNow] = useState(() => Date.now());
	const seq = useRef(0);

	const load = useCallback(async (quiet = false) => {
		const order = ++seq.current;
		try {
			const next = await api.remoteAccess.status();
			if (order !== seq.current) return;
			setState(next);
			if (!quiet) { setPort(String(next.port)); setRelayUrl(next.relayUrl); setRelayEnabled(next.relayEnabled); setError(""); }
		} catch (cause) { if (order === seq.current) setError(errorText(cause)); }
	}, []);

	useEffect(() => { void load(); }, [load, version]);
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, []);
	useEffect(() => {
		if (!state?.enabled) return;
		const timer = setInterval(() => { void load(true); }, 2500);
		return () => clearInterval(timer);
	}, [load, state?.enabled]);

	const run = async (label: string, action: () => Promise<RemoteAccessState | void>): Promise<RemoteAccessState | undefined> => {
		if (busy) return undefined;
		setBusy(label);
		setError("");
		try {
			const next = await action();
			if (next) setState(next);
			return next ?? undefined;
		} catch (cause) { setError(errorText(cause)); return undefined; }
		finally { setBusy(null); }
	};

	const toggle = async () => {
		if (!state) return;
		if (!state.enabled) {
			const parsed = Number(port);
			if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) { setError("端口需为 1024–65535 的整数。"); return; }
			if (!(await askConfirm({ title: "启用局域网远程访问？", message: `FloWork 将在本机 0.0.0.0:${parsed} 启动局域网网页服务，同 Wi-Fi 下拿到一次性连接码的设备可以查看并继续会话。请只在可信网络使用；启用后可继续配置自托管中继，Windows 可按设备另行授权桌面控制。`, confirmLabel: "启用远程访问" }))) return;
			await run("enable", () => api.remoteAccess.enable(true, parsed));
			pushNotice("info", "远程访问已启用，只在 FloWork 运行期间可用。");
		} else {
			await run("disable", () => api.remoteAccess.enable(false));
			pushNotice("info", "远程访问已关闭。");
		}
	};

	const refreshPairing = () => void run("refresh", () => api.remoteAccess.refreshPairing());
	const saveRelay = async () => {
		if (!relayEnabled) { await run("relay", () => api.remoteAccess.configureRelay(false, relayUrl.trim())); return; }
		if (!relayUrl.trim()) { setError("请填写中继地址，例如 https://relay.example.com。"); return; }
		const next = await run("relay", () => api.remoteAccess.configureRelay(true, relayUrl.trim()));
		if (next) { setRelayUrl(next.relayUrl); setRelayEnabled(next.relayEnabled); pushNotice("info", "中继配置已保存。"); }
	};
	const stopRelay = async () => {
		setRelayEnabled(false);
		const next = await run("relay", () => api.remoteAccess.configureRelay(false, relayUrl.trim()));
		if (next) { setRelayUrl(next.relayUrl); setRelayEnabled(next.relayEnabled); }
	};
	const toggleDesktop = async (id: string, name: string, next: boolean) => {
		if (next && !(await askConfirm({ title: "允许这台设备控制桌面？", message: `允许「${name}」查看主屏画面，并发送鼠标、滚轮和键盘输入。只有对方打开桌面画面时才会抓屏；随时可在这里关闭。`, confirmLabel: "允许桌面控制", danger: true }))) return;
		await run("device", () => api.remoteAccess.updateDevice(id, { allowDesktop: next }));
	};
	const removeDevice = async (id: string, name: string) => {
		if (!(await askConfirm({ title: "解除这台设备？", message: `解除后「${name}」会立即断开，之后需要重新配对；电脑上的会话和文件不会删除。`, confirmLabel: "解除配对", danger: true }))) return;
		await run("remove", () => api.remoteAccess.removeDevice(id));
	};

	const copy = async (text: string, label: string) => {
		try { await navigator.clipboard.writeText(text); pushNotice("info", `已复制${label}`); }
		catch { pushNotice("warning", `复制失败，请手动复制${label}`); }
	};

	const pairing = state?.pairing;
	const remaining = pairing ? Math.max(0, pairing.expiresAt - now) : 0;
	const minutes = Math.floor(remaining / 60_000);
	const seconds = Math.floor((remaining % 60_000) / 1000);

	return (
		<div className="space-y-5">
			<section className="fw-card space-y-4 p-5">
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div><h3 className="text-[15px] font-semibold tracking-tight">局域网远程访问</h3><p className="mt-1 text-xs leading-5 text-muted">手机浏览器打开电脑地址，配对后可以查看打开的会话、继续追问、停止运行并处理工具审批。</p></div>
					<Button variant={state?.enabled ? "default" : "primary"} size="sm" disabled={!!busy || !state} onClick={() => void toggle()}>{busy === "enable" ? "正在启动…" : state?.enabled ? "关闭远程访问" : "启用远程访问"}</Button>
				</div>
				<div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
					<label className="flex shrink-0 items-center gap-2 text-xs whitespace-nowrap text-muted">监听端口<Input aria-label="远程访问端口" className="h-8 w-28! shrink-0 text-xs" disabled={!!state?.enabled || !!busy} value={port} inputMode="numeric" onChange={(event) => setPort(event.target.value.replace(/[^\d]/g, ""))} /></label>
					<span className="text-xs text-muted">默认 47820；修改端口后需要重新启用。</span>
				</div>
				{error && <p role="alert" className="rounded-lg bg-err-soft px-3 py-2 text-xs text-err">{error}</p>}
				{state?.enabled && <p role="status" className="text-xs text-ok">远程访问服务运行中（仅在本机应用运行时有效）。</p>}
			</section>

			{state?.enabled && <>
				<section className="fw-card space-y-4 p-5">
					<div className="flex flex-wrap items-center justify-between gap-3">
						<div><h3 className="text-[15px] font-semibold tracking-tight">配对材料</h3><p className="mt-1 text-xs leading-5 text-muted">连接码、密码和配对链接都是一次性的，请只交给要配对的手机，不要截图或发到群聊。</p></div>
						<Button size="sm" disabled={!!busy} onClick={refreshPairing}>刷新配对码</Button>
					</div>
					{pairing ? <>
						<div className="grid gap-3 sm:grid-cols-2">
							<div className="rounded-xl border border-border bg-panel-2 px-4 py-3"><div className="text-[11px] text-muted">连接码</div><div className="mt-1 font-mono text-2xl font-semibold tracking-[.12em]">{formatCode(pairing.code)}</div></div>
							<div className="rounded-xl border border-border bg-panel-2 px-4 py-3"><div className="text-[11px] text-muted">密码</div><div className="mt-1 font-mono text-2xl font-semibold tracking-[.12em]">{pairing.password}</div></div>
						</div>
						<div className="grid gap-3 sm:grid-cols-2">
							{pairing.qrDataUrl && <div className="flex items-center gap-3 rounded-xl border border-border bg-panel-2 p-3"><img src={pairing.qrDataUrl} alt="局域网配对二维码" className="size-32 shrink-0 rounded-lg bg-white p-1.5" /><div className="min-w-0 text-xs text-muted"><strong className="block text-fg">局域网扫码</strong><p className="mt-1 text-[11px] leading-5">手机扫描直接配对，仅限同一 Wi-Fi。</p><Button size="sm" variant="ghost" className="mt-1 px-1!" onClick={() => pairing.pairingUrl && void copy(pairing.pairingUrl, "局域网配对链接")}>复制链接</Button></div></div>}
							{pairing.relayQrDataUrl && <div className="flex items-center gap-3 rounded-xl border border-border bg-panel-2 p-3"><img src={pairing.relayQrDataUrl} alt="中继配对二维码" className="size-32 shrink-0 rounded-lg bg-white p-1.5" /><div className="min-w-0 text-xs text-muted"><strong className="block text-fg">外网中继扫码</strong><p className="mt-1 text-[11px] leading-5">手机通过中继地址配对，需已连接中继。</p><Button size="sm" variant="ghost" className="mt-1 px-1!" onClick={() => pairing.relayPairingUrl && void copy(pairing.relayPairingUrl, "中继配对链接")}>复制链接</Button></div></div>}
						</div>
						<div className="flex flex-wrap items-center gap-2 text-xs text-muted">
							<span>有效期约 {minutes}:{String(seconds).padStart(2, "0")}；用过或过期后自动刷新。</span>
							<Button size="sm" variant="ghost" onClick={() => void copy(`${pairing.code} ${pairing.password}`, "连接码和密码")}>复制连接码和密码</Button>
						</div>
					</> : <p className="text-xs text-muted">正在生成一次性配对码…</p>}
					<div className="space-y-2 border-t border-border pt-4">
						<h4 className="text-xs font-semibold text-fg">局域网访问地址</h4>
						{state.lanUrls.length > 0 ? state.lanUrls.map((url) => <div key={url} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-panel-2 px-3 py-2"><code className="min-w-0 flex-1 break-all text-xs">{url}</code><Button size="sm" variant="ghost" onClick={() => void copy(url, "访问地址")}>复制</Button></div>) : <p className="text-xs text-warn">没有检测到可用的局域网 IPv4 地址，请检查 Wi-Fi / 热点连接。</p>}
						{pairing?.pairingUrl && <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-panel-2 px-3 py-2"><span className="min-w-0 flex-1 truncate text-xs text-muted" title={pairing.pairingUrl}>一次性配对链接：{pairing.pairingUrl}</span><Button size="sm" variant="ghost" onClick={() => void copy(pairing.pairingUrl!, "配对链接")}>复制链接</Button></div>}
						{state.relayEnabled && state.relayUrl && pairing?.relayPairingUrl && <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-panel-2 px-3 py-2"><span className="min-w-0 flex-1 break-all text-xs text-muted" title={pairing.relayPairingUrl}>外网中继配对链接：{pairing.relayPairingUrl}</span><Button size="sm" variant="ghost" onClick={() => void copy(pairing.relayPairingUrl!, "中继配对链接")}>复制链接</Button></div>}
					</div>
				</section>

				<section className="fw-card space-y-4 p-5">
					<div><h3 className="text-[15px] font-semibold tracking-tight">外网中继（自托管）</h3><p className="mt-1 text-xs leading-5 text-muted">电脑主动连出到你的中继服务，手机无论在哪都能通过中继访问；中继仅转发流量，不存储会话内容。部署脚本见项目 <code>relay/server.mjs</code>。</p></div>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex items-center gap-2 text-xs text-muted"><Toggle on={relayEnabled} onChange={(next) => !busy && setRelayEnabled(next)} title="启用外网中继" /><span>启用外网中继</span></div>
						<span className={`text-xs ${state.relayEnabled && state.relayConnected ? "text-ok" : "text-muted"}`}>{!state.relayEnabled ? "未启用中继" : state.relayConnected ? "中继已连接" : state.relayError || "等待连接中继…"}</span>
					</div>
					<label className="flex flex-col gap-1.5 text-xs text-muted"><span>中继地址（HTTPS / WSS）</span><Input aria-label="中继地址" value={relayUrl} disabled={!!busy} onChange={(event) => setRelayUrl(event.target.value)} placeholder="https://relay.example.com" /></label>
					<div className="flex flex-wrap gap-2"><Button size="sm" variant="primary" disabled={!!busy} onClick={() => void saveRelay()}>{busy === "relay" ? "处理中…" : "保存并连接"}</Button><Button size="sm" variant="ghost" disabled={!!busy || (!state.relayEnabled && !relayEnabled)} onClick={() => void stopRelay()}>断开中继</Button></div>
					<p className="text-[11px] leading-5 text-warn">中继通过 HTTPS/WSS 传输；通过 HTTPS 打开 PWA 时会自动启用应用层端到端加密（配对信封与 WS 帧 AES-256-GCM + HMAC 握手），中继只能看到连接元数据与密文。普通 HTTP 局域网访问会回退为可信局域网明文模式。</p>
				</section>

				<section className="fw-card space-y-3 p-5">
					<div><h3 className="text-[15px] font-semibold tracking-tight">已配对设备</h3><p className="mt-1 text-xs text-muted">任何设备接入都会使这里的在线状态变化；不再使用的设备请及时解除。</p></div>
					{state.devices.length === 0 ? <p className="text-xs text-muted">还没有已配对设备。</p> : <ul className="divide-y divide-border">
						{state.devices.map((device) => <li key={device.id} className="flex flex-wrap items-center gap-3 py-3">
							<div className="min-w-0 flex-1"><div className="flex items-center gap-2"><span className={`size-2 rounded-full ${device.online ? "bg-ok" : "bg-border-strong"}`} /><strong className="truncate text-[13px] font-medium">{device.name}</strong><span className="rounded-full bg-panel-2 px-2 py-0.5 text-[10px] text-muted">{device.online ? "在线" : "离线"}</span></div><div className="mt-1 text-[11px] text-muted">配对 {formatTime(device.createdAt)} · 最近活动 {formatTime(device.lastSeenAt)}</div></div>
							{state.desktopSupported ? <div className="flex items-center gap-1.5 text-[11px] text-muted"><Toggle on={device.allowDesktop} onChange={(next) => !busy && void toggleDesktop(device.id, device.name, next)} title={`允许 ${device.name} 控制桌面`} /><span>允许桌面控制</span></div> : <span className="text-[11px] text-faint">桌面控制暂不可用</span>}
							<Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void removeDevice(device.id, device.name)}><Icon name="trash-2" className="size-3.5" />解除配对</Button>
						</li>)}
					</ul>}
				</section>
			</>}

			<section className="fw-card space-y-3 text-[12px] leading-6 text-muted">
				<h3 className="text-[15px] font-semibold tracking-tight text-fg">安全说明</h3>
				<p>手机浏览器可查看并继续会话、停止运行、处理审批 / 提问、查看历史会话、浏览 / 上传 / 下载项目文件；任务完成或等待审批时可发送浏览器通知。</p>
				<p>Windows 桌面版可按设备授权后查看主屏画面并发送鼠标、滚轮和键盘输入；默认关闭，离开桌面页面、取消授权或关闭服务后立即停止抓屏。macOS / Linux 暂未接入桌面控制。</p>
				<p>HTTPS 中继下自动启用端到端加密，配对令牌放在链接 # 片段中；普通 HTTP 局域网使用可信 Wi-Fi 明文模式。原生 iOS / Android 客户端尚未提供。</p>
				<p>关闭 FloWork 或点击「关闭远程访问」后连接立即断开，电脑上的项目与会话不会被手机删除。</p>
			</section>
		</div>
	);
}
