import { type PointerEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DesignDocument, DesignFrame, DesignViewport } from "@shared/design";
import { api } from "../../api/client";
import { Icon } from "../Icon";
import { Button } from "../ui";
import { type CanvasSize, fitFrames, initialViewport, MAX_ZOOM, MIN_ZOOM, visibleFrames, zoomAt } from "./canvas-geometry";

type Source = { projectId: string; name: string };
const IMAGE_SLOTS = 10;

export function Snapshot({ source, filename }: { source: Source; filename: string }) {
	const [url, setUrl] = useState<string | null | undefined>();
	useEffect(() => {
		let active = true;
		// Fast panning shouldn't fetch every thumbnail crossed by the viewport.
		const timer = window.setTimeout(() => {
			void api.design.thumbnail(source.projectId, source.name, filename).then(
				(result) => { if (active) setUrl(result.dataUrl); },
				() => { if (active) setUrl(null); },
			);
		}, 100);
		return () => { active = false; window.clearTimeout(timer); };
	}, [source.projectId, source.name, filename]);
	if (!url) return <span className="fw-design-frame-status">{url === null ? "无法显示快照" : "加载快照…"}</span>;
	return <img src={url} alt="" decoding="async" draggable={false} onError={() => setUrl(null)} />;
}

function Frame({ source, frame, zoom, selected, load }: { source: Source; frame: DesignFrame; zoom: number; selected: boolean; load: boolean }) {
	const label = `${frame.width} × ${frame.height}`;
	const readable = frame.width * zoom >= 80 && frame.height * zoom >= 40;
	return (
		<div className="fw-design-frame" data-frame={frame.id} data-selected={selected} title={frame.title}
			style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height }}>
			{(readable || selected) && <div className="fw-design-frame-caption" style={{ bottom: `calc(100% + ${5 / zoom}px)`, width: frame.width * zoom, transform: `scale(${1 / zoom})` }}>
				<span>{frame.title}</span><small>{label}</small>
			</div>}
			<div className="fw-design-frame-surface" style={{ borderRadius: frame.radius, outlineWidth: (selected ? 2 : 1) / zoom }}>
				{load && frame.snapshot ? <Snapshot source={source} filename={frame.snapshot} /> : readable ? (
					<span className="fw-design-frame-status">{frame.snapshot ? "已保存快照" : "没有快照"}</span>
				) : null}
			</div>
		</div>
	);
}

export function DesignCanvas({ source, document, selected, select }: { source: Source; document: DesignDocument; selected: string | null; select: (id: string) => void }) {
	const { frames } = document;
	const stage = useRef<HTMLDivElement>(null);
	const [size, setSize] = useState<CanvasSize>({ width: 0, height: 0 });
	const [customView, setView] = useState<DesignViewport | null>(null);
	const drag = useRef<{ id: number; x: number; y: number; frameId?: string; start: DesignViewport; moved: boolean } | null>(null);
	const [dragging, setDragging] = useState(false);
	useLayoutEffect(() => {
		const element = stage.current;
		if (!element) return;
		const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
		const observer = new ResizeObserver(measure);
		measure();
		observer.observe(element);
		return () => observer.disconnect();
	}, []);

	const initial = useMemo(() => initialViewport(frames, document.viewport, size), [frames, document.viewport, size]);
	const view = customView ?? initial;
	const onScreen = visibleFrames(frames, view, size, 36);
	const center = { x: size.width / 2, y: size.height / 2 };
	const distance = (frame: DesignFrame) => Math.hypot(view.x + (frame.x + frame.width / 2) * view.zoom - center.x, view.y + (frame.y + frame.height / 2) * view.zoom - center.y);
	const images = new Set(onScreen.filter((frame) => frame.snapshot && (frame.width * view.zoom >= 34 || frame.id === selected))
		.sort((a, b) => Number(b.id === selected) - Number(a.id === selected) || distance(a) - distance(b))
		.slice(0, IMAGE_SLOTS).map((frame) => frame.id));

	useEffect(() => {
		const element = stage.current;
		if (!element) return;
		const wheel = (event: WheelEvent) => {
			event.preventDefault();
			if (drag.current) return;
			const box = element.getBoundingClientRect();
			const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 240 : 1);
			const factor = Math.exp(-Math.max(-240, Math.min(240, delta)) * .002);
			setView((value) => zoomAt(value ?? initial, factor, event.clientX - box.left, event.clientY - box.top));
		};
		element.addEventListener("wheel", wheel, { passive: false });
		return () => element.removeEventListener("wheel", wheel);
	}, [initial]);

	const zoom = (factor: number) => setView((value) => zoomAt(value ?? initial, factor, center.x, center.y));
	const focusFrame = (frame: DesignFrame) => {
		select(frame.id);
		setView(fitFrames([frame], size));
	};
	const startPan = (event: PointerEvent<HTMLDivElement>) => {
		if (drag.current || (event.button !== 0 && event.button !== 1)) return;
		const frame = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-frame]") : null;
		event.preventDefault();
		event.currentTarget.focus({ preventScroll: true });
		drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, frameId: event.button === 0 ? frame?.dataset.frame : undefined, start: view, moved: false };
		event.currentTarget.setPointerCapture(event.pointerId);
	};
	const movePan = (event: PointerEvent<HTMLDivElement>) => {
		const current = drag.current;
		if (!current || current.id !== event.pointerId) return;
		const dx = event.clientX - current.x;
		const dy = event.clientY - current.y;
		if (!current.moved && Math.hypot(dx, dy) < 4) return;
		current.moved = true;
		setDragging(true);
		setView({ ...current.start, x: current.start.x + dx, y: current.start.y + dy });
	};
	const endPan = (event: PointerEvent<HTMLDivElement>, canceled: boolean) => {
		const current = drag.current;
		if (!current || current.id !== event.pointerId) return;
		if (!canceled && !current.moved && current.frameId) select(current.frameId);
		drag.current = null;
		setDragging(false);
	};
	const percentage = `${view.zoom < .1 ? Number((view.zoom * 100).toPrecision(2)) : Math.round(view.zoom * 100)}%`;

	return (
		<div className="fw-design-body">
			<aside aria-label="设计画框" className="fw-design-frames">
				<div className="fw-design-list-heading"><span>画框</span><span>{frames.length}</span></div>
				<ul>
					{frames.map((frame) => <li key={frame.id}>
						<button type="button" aria-pressed={selected === frame.id} title={frame.title} onClick={() => focusFrame(frame)}>
							<Icon name={frame.snapshot ? "image" : "file-code"} className="size-4" />
							<span><strong>{frame.title}</strong><small>{frame.width} × {frame.height}{frame.snapshot ? "" : " · 无快照"}</small></span>
						</button>
					</li>)}
				</ul>
			</aside>
			<section className="fw-design-workspace">
				<div ref={stage} className="fw-design-stage" data-dragging={dragging} aria-label="设计画布视口" role="region" tabIndex={0}
					style={{ backgroundPosition: `${view.x % 24}px ${view.y % 24}px` }}
					onPointerDown={startPan} onPointerMove={movePan} onPointerUp={(e) => endPan(e, false)}
					onPointerCancel={(e) => endPan(e, true)} onLostPointerCapture={(e) => endPan(e, true)}
					onKeyDown={(event) => {
						if (event.ctrlKey || event.metaKey || event.altKey) return;
						const delta = 48;
						let dx = 0;
						let dy = 0;
						switch (event.key) {
							case "+": case "=": zoom(1.25); break;
							case "-": zoom(.8); break;
							case "ArrowLeft": dx = delta; break;
							case "ArrowRight": dx = -delta; break;
							case "ArrowUp": dy = delta; break;
							case "ArrowDown": dy = -delta; break;
							default: return;
						}
						event.preventDefault();
						if (dx || dy) setView((value) => ({ zoom: (value ?? initial).zoom, x: (value ?? initial).x + dx, y: (value ?? initial).y + dy }));
					}}>
					<div className="fw-design-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}>
						{onScreen.map((frame) => <Frame key={frame.id} source={source} frame={frame} zoom={view.zoom} selected={frame.id === selected} load={images.has(frame.id)} />)}
					</div>
				</div>
				<div className="fw-design-toolbar" role="group" aria-label="画布操作">
					<Button size="sm" variant="ghost" title="缩小" aria-label="缩小" onClick={() => zoom(.8)} disabled={view.zoom <= MIN_ZOOM}><Icon name="minus" /></Button>
					<output aria-label="画布缩放">{percentage}</output>
					<Button size="sm" variant="ghost" title="放大" aria-label="放大" onClick={() => zoom(1.25)} disabled={view.zoom >= MAX_ZOOM}><Icon name="plus" /></Button>
					<Button size="sm" variant="ghost" title="适应全部画框" aria-label="适应全部画框" onClick={() => setView(fitFrames(frames, size))}><Icon name="maximize" /></Button>
				</div>
			</section>
		</div>
	);
}
