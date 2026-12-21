import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DesignAnnotation, DesignFrame, DesignNavigateAction, DesignPreviewNavigation, DesignPreviewState, DesignTarget, DesignPreviewViewport } from "@shared/design";
import { api, errorText } from "../../api/client";
import { observeNativeViewport } from "../../lib/browser";
import { designKey, useDesignWorkspace } from "../../lib/design-selection";
import { useApp } from "../../store";
import { Button, Input } from "../ui";
import { Icon } from "../Icon";
import { Snapshot } from "./DesignCanvas";
import { adjustDesignWithAi } from "./design-workspace";

const DEVICE_PRESETS: ReadonlyArray<{ id: string; label: string; viewport: DesignPreviewViewport | null }> = [
	{ id: "fit", label: "适应画框", viewport: null },
	{ id: "desktop", label: "桌面 1440×900", viewport: { width: 1440, height: 900 } },
	{ id: "laptop", label: "笔记本 1280×800", viewport: { width: 1280, height: 800 } },
	{ id: "tablet", label: "平板 768×1024", viewport: { width: 768, height: 1024 } },
	{ id: "phone", label: "手机 390×844", viewport: { width: 390, height: 844 } },
];

function useLiveFrame(target: DesignTarget, enabled: boolean, retry: number, onDenied: () => void) {
	const { projectId, name, frameId } = target;
	const viewport = useRef<HTMLDivElement>(null);
	const ownerRef = useRef<string | null>(null);
	const [phase, setPhase] = useState<DesignPreviewState | null>(null);
	const filesVersion = useApp(s => s.filesVersion);
	const observed = useRef(filesVersion);
	const denied = useRef(onDenied);
	denied.current = onDenied;

	useEffect(() => {
		if (!enabled) return;
		const bridge = window.floworkDesignPreview;
		const owner = crypto.randomUUID();
		ownerRef.current = owner;
		setPhase({ owner, phase: "authorizing" });
		const off = bridge.onState(state => {
			if (state.owner !== owner) return;
			setPhase(state);
			if (state.phase === "denied") denied.current();
		});
		// A remount from StrictMode or a quick change of selection shouldn't open a native dialog twice.
		const timer = window.setTimeout(() => {
			void bridge.command({ type: "open", owner, target: { projectId, name, frameId } }).catch(error => {
				if (ownerRef.current === owner) setPhase({ owner, phase: "error", message: errorText(error) });
			});
		}, 0);
		return () => {
			window.clearTimeout(timer);
			ownerRef.current = null;
			off();
			void bridge.command({ type: "close", owner }).catch(() => undefined);
		};
	}, [projectId, name, frameId, retry, enabled]);

	useLayoutEffect(() => {
		const node = viewport.current;
		const owner = phase?.owner;
		if (!enabled || !node || !owner || phase.phase !== "ready") return;
		return observeNativeViewport(node, true, bounds => {
			void window.floworkDesignPreview.command({ type: "bounds", owner, bounds }).catch(() => undefined);
		});
	}, [enabled, phase]);

	useEffect(() => {
		if (observed.current === filesVersion) return;
		observed.current = filesVersion;
		if (phase?.phase === "error") void window.floworkDesignPreview.command({ type: "refresh", owner: phase.owner }).catch(() => undefined);
	}, [filesVersion, phase]);

	return { viewport, phase };
}

function LiveViewport({ viewport, phase }: ReturnType<typeof useLiveFrame>) {
	const state = phase?.phase ?? "authorizing";
	return <div className="fw-design-live-viewport" ref={viewport} data-design-preview-state={state} aria-label="实时预览视口" aria-busy={state === "authorizing" || state === "building"}>
		{phase?.phase === "error" ? <div className="fw-design-live-status" role="alert"><strong>实时预览未完成</strong><pre>{phase.message}</pre></div>
			: state === "authorizing" ? <div className="fw-design-live-status" role="status">等待确认实时预览…</div>
			: state === "building" ? <div className="fw-design-live-status" role="status">正在编译画框…</div>
			: state === "ready" ? <span className="sr-only" role="status">实时预览已就绪</span> : null}
	</div>;
}

interface FramePreviewProps { target: DesignTarget; frame: DesignFrame; compact: boolean }

export function DesignFramePreview(props: FramePreviewProps) {
	const { projectId, name, frameId } = props.target;
	return <FramePreview key={JSON.stringify([projectId, name, frameId])} {...props} />;
}

function FramePreview({ target, frame, compact }: FramePreviewProps) {
	const enabled = useDesignWorkspace(s => s.live[designKey(target.projectId, target.name)] === true);
	const [retry, setRetry] = useState(0);
	const [handoff, setHandoff] = useState<"text" | "image" | "element" | null>(null);
	const [annotations, setAnnotations] = useState<DesignAnnotation[]>([]);
	const [noteText, setNoteText] = useState("");
	const [noteBusy, setNoteBusy] = useState<string | null>(null);
	const [exporting, setExporting] = useState(false);
	const [exportingPdf, setExportingPdf] = useState(false);
	const [interacting, setInteracting] = useState(true);
	const [device, setDevice] = useState("fit");
	const [navigation, setNavigation] = useState<DesignPreviewNavigation | null>(null);
	const inFlight = useRef<AbortController | null>(null);
	const connecting = useApp(s => s.connecting);
	const enable = (value: boolean) => useDesignWorkspace.getState().enable(target.projectId, target.name, value);
	const live = useLiveFrame(target, enabled, retry, () => enable(false));
	const readyOwner = enabled && live.phase?.phase === "ready" ? live.phase.owner : null;
	const ownerRef = useRef<string | null>(null);
	ownerRef.current = readyOwner;
	useEffect(() => window.floworkDesignPreview.onNavigation((state) => {
		if (state.owner === ownerRef.current) setNavigation(state);
	}), []);
	useEffect(() => {
		if (!readyOwner) { setNavigation(null); return; }
		void window.floworkDesignPreview.command({ type: "interact", owner: readyOwner, enabled: interacting }).catch(() => undefined);
	}, [readyOwner, interacting]);
	useEffect(() => {
		if (!readyOwner) return;
		const preset = DEVICE_PRESETS.find((item) => item.id === device);
		void window.floworkDesignPreview.command({ type: "viewport", owner: readyOwner, viewport: preset?.viewport ?? null }).catch(() => undefined);
	}, [readyOwner, device]);
	const navigate = (action: DesignNavigateAction) => {
		if (!readyOwner) return;
		void window.floworkDesignPreview.command({ type: "navigate", owner: readyOwner, action }).catch((error) => useApp.getState().pushNotice("error", errorText(error)));
	};
	useLayoutEffect(() => () => { inFlight.current?.abort(); }, []);
	useEffect(() => {
		let active = true;
		void api.design.annotations.list(target.projectId, target.name).then((list) => { if (active) setAnnotations(list); }, () => undefined);
		return () => { active = false; };
	}, [target.projectId, target.name]);
	const frameAnnotations = annotations.filter((item) => item.frameId === frame.id);
	const pendingAnnotations = frameAnnotations.filter((item) => !item.resolved);
	const addNote = async () => {
		const text = noteText.trim();
		if (!text || noteBusy) return;
		setNoteBusy("add");
		try { setAnnotations(await api.design.annotations.add(target.projectId, target.name, { frameId: frame.id, text })); setNoteText(""); }
		catch (error) { useApp.getState().pushNotice("error", errorText(error)); }
		finally { setNoteBusy(null); }
	};
	const updateNote = async (item: DesignAnnotation, patch: { resolved?: boolean; text?: string }) => {
		setNoteBusy(item.id);
		try { setAnnotations(await api.design.annotations.update(target.projectId, target.name, item.id, patch)); }
		catch (error) { useApp.getState().pushNotice("error", errorText(error)); }
		finally { setNoteBusy(null); }
	};
	const removeNote = async (id: string) => {
		setNoteBusy(id);
		try { setAnnotations(await api.design.annotations.remove(target.projectId, target.name, id)); }
		catch (error) { useApp.getState().pushNotice("error", errorText(error)); }
		finally { setNoteBusy(null); }
	};
	const exportPng = async () => {
		if (!readyOwner || exporting) return;
		setExporting(true);
		try {
			const image = await window.floworkDesignPreview.capture(readyOwner);
			const binary = atob(image.data);
			const bytes = new Uint8Array(binary.length);
			for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
			const extension = image.mimeType === "image/jpeg" ? "jpg" : "png";
			const url = URL.createObjectURL(new Blob([bytes], { type: image.mimeType }));
			const link = document.createElement("a");
			link.href = url; link.download = `${frame.title || frame.id}.${extension}`; document.body.append(link); link.click(); link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 5000);
			useApp.getState().pushNotice("info", `已导出画框 ${frame.title || frame.id}.${extension}`);
		} catch (error) { useApp.getState().pushNotice("error", errorText(error)); }
		finally { setExporting(false); }
	};
	const exportPdf = async () => {
		if (!readyOwner || exportingPdf) return;
		setExportingPdf(true);
		try {
			const pdf = await window.floworkDesignPreview.exportPdf(readyOwner);
			const binary = atob(pdf.dataBase64);
			const bytes = new Uint8Array(binary.length);
			for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
			const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
			const link = document.createElement("a");
			link.href = url; link.download = `${frame.title || frame.id}.pdf`; document.body.append(link); link.click(); link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 5000);
			useApp.getState().pushNotice("info", `已导出画框 ${frame.title || frame.id}.pdf`);
		} catch (error) { useApp.getState().pushNotice("error", errorText(error)); }
		finally { setExportingPdf(false); }
	};
	const sendAnnotations = async () => {
		if (!pendingAnnotations.length) return;
		const text = `请处理设计画框（设计目录：${JSON.stringify(target.name)}，画框：${JSON.stringify(frame.title)}）中的批注：\n${pendingAnnotations.map((item, index) => `${index + 1}. ${item.text}`).join("\n")}\n保留可预览的 default React 组件；只使用设计目录内的相对导入和内置 React / React Router，样式可用 Tailwind 或本地 CSS，不要安装依赖。`;
		let app = useApp.getState();
		if (app.activeProjectId !== target.projectId) return;
		if (!app.handleId) {
			await app.openSessionIn(target.projectId).catch(() => undefined);
			app = useApp.getState();
		}
		if (!app.handleId || app.activeProjectId !== target.projectId) { app.pushNotice("warning", "请先打开当前项目会话，再发送批注给 AI。"); return; }
		useDesignWorkspace.getState().select(target.projectId, target.name, frame.id);
		app.insertIntoPrompt(text);
		app.openRightPanel("design");
		app.pushNotice("info", "未解决的批注已加入会话输入框，请检查后发送。");
	};
	const askAi = async (mode: "text" | "image" | "element") => {
		if (inFlight.current || (mode !== "text" && !readyOwner)) return;
		const request = new AbortController();
		inFlight.current = request;
		setHandoff(mode);
		try {
			const capture = !readyOwner || mode === "text" ? undefined : mode === "element"
				? () => window.floworkDesignPreview.pickElement(readyOwner)
				: async () => ({ image: await window.floworkDesignPreview.capture(readyOwner) });
			await adjustDesignWithAi(target, capture, request.signal);
		} catch (error) {
			if (!request.signal.aborted) useApp.getState().pushNotice("error", errorText(error));
		} finally {
			if (mode === "element" && readyOwner) void window.floworkDesignPreview.command({ type: "cancel-pick", owner: readyOwner }).catch(() => undefined);
			inFlight.current = null;
			if (!request.signal.aborted) setHandoff(null);
		}
	};
	const cancelPick = () => {
		if (!readyOwner || handoff !== "element") return;
		inFlight.current?.abort();
		setHandoff(null);
		void window.floworkDesignPreview.command({ type: "cancel-pick", owner: readyOwner }).catch(() => undefined);
	};
	return <section className="fw-design-live" aria-label="画框预览">
		<header className="fw-design-live-heading">
			<div className="min-w-0 flex-1"><h2 title={frame.title}>{frame.title}</h2><span>{frame.width} × {frame.height} · {enabled ? "实时预览" : "快照模式"}</span></div>
			{enabled && <Button type="button" size="sm" variant="ghost" aria-label="重新编译画框" title="重新编译画框" disabled={!!handoff} onClick={() => setRetry(v => v + 1)}><Icon name="refresh" className="size-4" /></Button>}
		</header>
		{enabled && <div className="fw-design-nav" role="group" aria-label="预览交互工具栏">
			<Button type="button" size="sm" variant="ghost" aria-label="后退" title="后退" disabled={!readyOwner || !!handoff || !navigation?.canGoBack} onClick={() => navigate("back")}><Icon name="arrow-left" className="size-3.5" /></Button>
			<Button type="button" size="sm" variant="ghost" aria-label="前进" title="前进" disabled={!readyOwner || !!handoff || !navigation?.canGoForward} onClick={() => navigate("forward")}><Icon name="arrow-right" className="size-3.5" /></Button>
			<Button type="button" size="sm" variant="ghost" aria-label="回到首页" title="回到首页" disabled={!readyOwner || !!handoff} onClick={() => navigate("home")}><Icon name="home" className="size-3.5" /></Button>
			<Button type="button" size="sm" variant="ghost" aria-label="刷新预览" title="刷新预览" disabled={!readyOwner || !!handoff} onClick={() => navigate("reload")}><Icon name="refresh" className="size-3.5" /></Button>
			<span className="fw-design-nav-path" title={navigation?.path ?? "/"}>{navigation?.path ?? "/"}</span>
			<select aria-label="设备预设" className="fw-design-nav-device" value={device} disabled={!!handoff} onChange={(event) => setDevice(event.target.value)}>
				{DEVICE_PRESETS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
			</select>
			<Button type="button" size="sm" variant={interacting ? "primary" : "ghost"} aria-label="交互模式" aria-pressed={interacting} title={interacting ? "交互模式已开启：可直接点击、输入和滚动预览" : "交互模式已关闭：预览不会响应鼠标和键盘"} disabled={!!handoff} onClick={() => setInteracting((value) => !value)}><Icon name={interacting ? "play" : "lock"} className="size-3.5" />交互</Button>
		</div>}
		{enabled ? <LiveViewport {...live} /> : <div className="fw-design-live-viewport fw-design-live-snapshot">
			{frame.snapshot ? <Snapshot key={frame.snapshot} source={target} filename={frame.snapshot} /> : <div className="fw-design-live-status">暂无快照。启用实时预览可查看源码生成的界面。</div>}
		</div>}
		{handoff === "element" && <div className="fw-design-pick-hint" role="status">在预览里点选一个元素，或按 Esc 退出。选中后将标记截图加入草稿。</div>}
		<footer className="fw-design-live-actions">
			<Button size="sm" variant={enabled ? "default" : "primary"} disabled={!!handoff} onClick={() => enable(!enabled)}>{enabled ? "关闭实时预览" : "启用实时预览"}</Button>
			{enabled && <>
				<Button size="sm" variant="primary" disabled={handoff !== "element" && (!readyOwner || !!handoff || connecting)}
					onClick={() => handoff === "element" ? cancelPick() : void askAi("element")}
					title="点选元素并加入标记截图；不会自动发送">
					<Icon name="square-pen" className="size-3.5" />{handoff === "element" ? "取消点选" : "点选元素"}
				</Button>
				<Button size="sm" variant="ghost" disabled={!readyOwner || !!handoff || connecting} onClick={() => void askAi("image")}
					title="截取当前实时画框并加入草稿；需要支持图片的模型，不会自动发送">
					<Icon name="image" className="size-3.5" />{handoff === "image" ? "正在截图…" : "截图让 AI 调整"}
				</Button>
				<Button size="sm" variant="ghost" disabled={!readyOwner || !!handoff || exporting} onClick={() => void exportPng()} title="导出当前实时画框为 PNG / JPEG 图片">
					<Icon name="download" className="size-3.5" />{exporting ? "导出中…" : "导出 PNG"}
				</Button>
				<Button size="sm" variant="ghost" disabled={!readyOwner || !!handoff || exportingPdf} onClick={() => void exportPdf()} title="导出当前实时画框为 PDF（页面尺寸跟随画框）">
					<Icon name="download" className="size-3.5" />{exportingPdf ? "生成中…" : "导出 PDF"}
				</Button>
			</>}
			<Button size="sm" variant={enabled ? "ghost" : "default"} onClick={() => void askAi("text")} disabled={!!handoff || connecting}>
				{handoff === "text" ? "准备草稿…" : "让 AI 调整"}
			</Button>
			{compact && <Button size="sm" variant="ghost" onClick={() => useApp.getState().setView("design")}>打开画布</Button>}
		</footer>
		<div className="fw-design-notes" aria-label="画框批注">
			<div className="fw-design-notes-head"><div><strong>批注</strong><span>{frameAnnotations.length ? `${pendingAnnotations.length} 条未解决 / 共 ${frameAnnotations.length} 条` : "记录当前画框的修改意见"}</span></div>{pendingAnnotations.length > 0 && <Button size="sm" variant="ghost" disabled={!!handoff} onClick={() => void sendAnnotations()}><Icon name="at-sign" className="size-3.5" />发送批注给 AI</Button>}</div>
			<div className="fw-design-notes-add"><Input aria-label="添加批注" value={noteText} maxLength={2000} placeholder="写一条针对当前画框的修改意见…" onChange={(event) => setNoteText(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void addNote(); } }} /><Button size="sm" disabled={!noteText.trim() || !!noteBusy} onClick={() => void addNote()}>{noteBusy === "add" ? "添加中…" : "添加批注"}</Button></div>
			{frameAnnotations.map((item) => <div key={item.id} className={`fw-design-note ${item.resolved ? "is-resolved" : ""}`}><input type="checkbox" aria-label={item.resolved ? "标记为未解决" : "标记为已解决"} checked={item.resolved} disabled={!!noteBusy} onChange={(event) => void updateNote(item, { resolved: event.target.checked })} /><span>{item.text}</span><button type="button" aria-label="删除批注" title="删除批注" disabled={!!noteBusy} onClick={() => void removeNote(item.id)}><Icon name="x" className="size-3.5" /></button></div>)}
		</div>
	</section>;
}
