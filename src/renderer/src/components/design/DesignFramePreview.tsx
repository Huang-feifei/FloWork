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

function LiveFrame({ target, retry, onDenied }: { target: DesignTarget; retry: number; onDenied: () => void }) {
	const { projectId, name, frameId } = target;
	const viewport = useRef<HTMLDivElement>(null);
	const ownerRef = useRef<string | null>(null);
	const [phase, setPhase] = useState<DesignPreviewState | null>(null);
	const filesVersion = useApp(s => s.filesVersion);
	const observed = useRef(filesVersion);
	const denied = useRef(onDenied);
	denied.current = onDenied;

	useEffect(() => {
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
	}, [projectId, name, frameId, retry]);

	useLayoutEffect(() => {
		const node = viewport.current;
		const owner = phase?.owner;
		if (!node || !owner || phase.phase !== "ready") return;
		return observeNativeViewport(node, true, bounds => {
			void window.floworkDesignPreview.command({ type: "bounds", owner, bounds }).catch(() => undefined);
		});
	}, [phase]);

	useEffect(() => {
		if (observed.current === filesVersion) return;
		observed.current = filesVersion;
		if (phase?.phase === "error") void window.floworkDesignPreview.command({ type: "refresh", owner: phase.owner }).catch(() => undefined);
	}, [filesVersion, phase]);

	const state = phase?.phase ?? "authorizing";
	return <div className="fw-design-live-viewport" ref={viewport} data-design-preview-state={state} aria-label="实时预览视口" aria-busy={state === "authorizing" || state === "building"}>
		{phase?.phase === "error" ? <div className="fw-design-live-status" role="alert"><strong>实时预览未完成</strong><pre>{phase.message}</pre></div>
			: state === "authorizing" ? <div className="fw-design-live-status" role="status">等待确认实时预览…</div>
			: state === "building" ? <div className="fw-design-live-status" role="status">正在编译画框…</div>
			: state === "ready" ? <span className="sr-only" role="status">实时预览已就绪</span> : null}
	</div>;
}

export function DesignFramePreview({ target, frame, compact }: { target: DesignTarget; frame: DesignFrame; compact: boolean }) {
	const enabled = useDesignWorkspace(s => s.live[designKey(target.projectId, target.name)] === true);
	const [retry, setRetry] = useState(0);
	const [handoff, setHandoff] = useState(false);
	const connecting = useApp(s => s.connecting);
	const enable = (value: boolean) => useDesignWorkspace.getState().enable(target.projectId, target.name, value);
	const askAi = async () => {
		setHandoff(true);
		try { await adjustDesignWithAi(target); }
		catch (error) { useApp.getState().pushNotice("error", errorText(error)); }
		finally { setHandoff(false); }
	};
	return <section className="fw-design-live" aria-label="画框预览">
		<header className="fw-design-live-heading">
			<div className="min-w-0 flex-1"><h2 title={frame.title}>{frame.title}</h2><span>{frame.width} × {frame.height} · {enabled ? "实时预览" : "快照模式"}</span></div>
			{enabled && <Button type="button" size="sm" variant="ghost" aria-label="重新编译画框" title="重新编译画框" onClick={() => setRetry(v => v + 1)}><Icon name="refresh" className="size-4" /></Button>}
		</header>
		{enabled ? <LiveFrame key={frame.id} target={target} retry={retry} onDenied={() => enable(false)} /> : <div className="fw-design-live-viewport fw-design-live-snapshot">
			{frame.snapshot ? <Snapshot key={frame.snapshot} source={target} filename={frame.snapshot} /> : <div className="fw-design-live-status">暂无快照。启用实时预览可查看源码生成的界面。</div>}
		</div>}
		<footer className="fw-design-live-actions">
			<Button size="sm" variant={enabled ? "default" : "primary"} onClick={() => enable(!enabled)}>{enabled ? "关闭实时预览" : "启用实时预览"}</Button>
			<Button size="sm" variant={enabled ? "primary" : "default"} onClick={() => void askAi()} disabled={handoff || connecting}>{handoff ? "准备草稿…" : "让 AI 调整"}</Button>
			{compact && <Button size="sm" variant="ghost" onClick={() => useApp.getState().setView("design")}>打开画布</Button>}
		</footer>
	</section>;
}
