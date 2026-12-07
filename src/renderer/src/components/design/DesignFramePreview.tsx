import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DesignFrame, DesignPreviewState, DesignTarget } from "@shared/design";
import { errorText } from "../../api/client";
import { observeNativeViewport } from "../../lib/browser";
import { designKey, useDesignWorkspace } from "../../lib/design-selection";
import { useApp } from "../../store";
import { Button } from "../ui";
import { Icon } from "../Icon";
import { Snapshot } from "./DesignCanvas";
import { adjustDesignWithAi } from "./design-workspace";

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
	const inFlight = useRef<AbortController | null>(null);
	const connecting = useApp(s => s.connecting);
	const enable = (value: boolean) => useDesignWorkspace.getState().enable(target.projectId, target.name, value);
	const live = useLiveFrame(target, enabled, retry, () => enable(false));
	const readyOwner = enabled && live.phase?.phase === "ready" ? live.phase.owner : null;
	useLayoutEffect(() => () => { inFlight.current?.abort(); }, []);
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
			</>}
			<Button size="sm" variant={enabled ? "ghost" : "default"} onClick={() => void askAi("text")} disabled={!!handoff || connecting}>
				{handoff === "text" ? "准备草稿…" : "让 AI 调整"}
			</Button>
			{compact && <Button size="sm" variant="ghost" onClick={() => useApp.getState().setView("design")}>打开画布</Button>}
		</footer>
	</section>;
}
