import type { DesignFrame, DesignViewport } from "@shared/design";

export interface CanvasSize { width: number; height: number }
export const MIN_ZOOM = 0.00001;
export const MAX_ZOOM = 4;

export function zoomAt(view: DesignViewport, factor: number, x: number, y: number): DesignViewport {
	const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, view.zoom * factor));
	const ratio = zoom / view.zoom;
	return { x: x - (x - view.x) * ratio, y: y - (y - view.y) * ratio, zoom };
}

export function fitFrames(frames: readonly DesignFrame[], size: CanvasSize): DesignViewport {
	if (!frames.length) return { x: size.width / 2, y: size.height / 2, zoom: 1 };
	let x = Infinity;
	let y = Infinity;
	let right = -Infinity;
	let bottom = -Infinity;
	for (const frame of frames) {
		x = Math.min(x, frame.x);
		y = Math.min(y, frame.y);
		right = Math.max(right, frame.x + frame.width);
		bottom = Math.max(bottom, frame.y + frame.height);
	}
	const zoom = Math.max(MIN_ZOOM, Math.min(1, Math.max(1, size.width - 96) / (right - x), Math.max(1, size.height - 104) / (bottom - y)));
	return { x: (size.width - (right - x) * zoom) / 2 - x * zoom, y: (size.height - (bottom - y) * zoom) / 2 - y * zoom, zoom };
}

export function visibleFrames(frames: readonly DesignFrame[], view: DesignViewport, size: CanvasSize, margin = 0): DesignFrame[] {
	return frames.filter((frame) => (
		view.x + frame.x * view.zoom < size.width + margin
		&& view.y + frame.y * view.zoom < size.height + margin
		&& view.x + (frame.x + frame.width) * view.zoom > -margin
		&& view.y + (frame.y + frame.height) * view.zoom > -margin
	));
}

export function initialViewport(frames: readonly DesignFrame[], view: DesignViewport | null, size: CanvasSize): DesignViewport {
	if (view) {
		const normalized = zoomAt(view, 1, size.width / 2, size.height / 2);
		if (visibleFrames(frames, normalized, size).length) return normalized;
	}
	return fitFrames(frames.slice(0, 1), size);
}
