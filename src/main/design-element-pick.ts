import { nativeImage, type NativeImage, type WebContents } from "electron";
import type { DesignElementHint } from "@shared/design";

interface Point { x: number; y: number }
export interface ElementBounds { left: number; top: number; right: number; bottom: number }
const PICK_TIMEOUT_MS = 30_000;
const WORLD = 1001;

/** Intercept in Electron before the event reaches any design page listener or default action. */
export function waitForDesignClick(contents: WebContents, onCancel: () => void) {
	let resolve!: (point: Point | null) => void;
	const result = new Promise<Point | null>(done => { resolve = done; });
	let down = false;
	const onMouse = (event: Electron.Event, mouse: Electron.MouseInputEvent) => {
		event.preventDefault();
		if (mouse.button !== "left") return;
		if (mouse.type === "mouseDown") down = true;
		if (mouse.type === "mouseUp" && down) resolve({ x: mouse.x, y: mouse.y });
	};
	const onKey = (event: Electron.Event, input: Electron.Input) => {
		event.preventDefault();
		if (input.key === "Escape") onCancel();
	};
	const timer = setTimeout(onCancel, PICK_TIMEOUT_MS);
	timer.unref();
	function cancel() {
		clearTimeout(timer);
		contents.removeListener("before-mouse-event", onMouse);
		contents.removeListener("before-input-event", onKey);
		contents.removeListener("destroyed", onCancel);
		resolve(null);
	}
	contents.on("before-mouse-event", onMouse);
	contents.on("before-input-event", onKey);
	contents.once("destroyed", onCancel);
	contents.focus();
	return { result, cancel };
}

/** Read only a small semantic hint and the visible rectangle. No page-provided code or HTML crosses the bridge. */
export async function inspectDesignElement(contents: WebContents, point: Point, size: { width: number; height: number }): Promise<{ element: DesignElementHint; bounds: ElementBounds }> {
	if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || size.width <= 0 || size.height <= 0) throw new Error("选取位置无效。");
	const x = point.x / size.width;
	const y = point.y / size.height;
	if (x < 0 || y < 0 || x >= 1 || y >= 1) throw new Error("请在实时画框内点选元素。");
	const hit: unknown = await contents.executeJavaScriptInIsolatedWorld(WORLD, [{ code: `(() => {
		const w = innerWidth, h = innerHeight;
		const hit = document.elementFromPoint(${JSON.stringify(x)} * w, ${JSON.stringify(y)} * h);
		if (!hit || !w || !h || hit === document.body || hit === document.documentElement) return null;
		const element = hit.closest('button, a[href], input, textarea, select, [role="button"], [role="tab"], svg') || hit;
		const rect = element.getBoundingClientRect();
		const tag = element.localName;
		const sensitive = ['input', 'textarea', 'select'].includes(tag) || Boolean(element.closest('[contenteditable]:not([contenteditable="false"])'));
		let label = element.getAttribute('aria-label') || element.getAttribute('alt') || '';
		if (!label && !sensitive) {
			const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
			for (let count = 0; count < 20 && label.length < 120 && text.nextNode(); count++) {
				if (text.currentNode.parentElement?.closest('script, style, template, [hidden], [aria-hidden="true"], textarea, select, [contenteditable]')) continue;
				label += ' ' + text.currentNode.nodeValue.slice(0, 120 - label.length);
			}
		}
		return { tag, id: element.id.slice(0, 80), label: label.slice(0, 120), left: rect.left / w, top: rect.top / h, right: rect.right / w, bottom: rect.bottom / h };
	})()` }]);
	if (!hit || typeof hit !== "object") throw new Error("没有点到可用元素，请重新选取。");
	const { tag, id, label, left, top, right, bottom } = hit as Record<string, unknown>;
	const coordinate = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : NaN;
	const bounds = { left: coordinate(left), top: coordinate(top), right: coordinate(right), bottom: coordinate(bottom) };
	if (typeof tag !== "string" || !/^[a-z][a-z0-9-]{0,31}$/i.test(tag) || !(bounds.left < bounds.right && bounds.top < bounds.bottom)) {
		throw new Error("该元素没有可见区域，请重新选取。");
	}
	const clean = (value: unknown, limit: number) => typeof value === "string" ? value.slice(0, limit).replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim() : "";
	return { element: { tag, id: clean(id, 80) || undefined, label: clean(label, 120) || undefined }, bounds };
}

/** Paint on the captured bitmap, never by changing the design DOM or its layout. */
export function markDesignElement(image: NativeImage, bounds: ElementBounds): NativeImage {
	const { width, height } = image.getSize(1);
	const pixels = image.toBitmap({ scaleFactor: 1 });
	if (pixels.length !== width * height * 4) throw new Error("无法标记画框截图。");
	const x0 = Math.min(width - 1, Math.floor(bounds.left * width));
	const y0 = Math.min(height - 1, Math.floor(bounds.top * height));
	const x1 = Math.max(x0, Math.ceil(bounds.right * width) - 1);
	const y1 = Math.max(y0, Math.ceil(bounds.bottom * height) - 1);
	const stroke = Math.min(3, Math.max(1, Math.round(Math.max(width, height) / 220)));
	function rect(offset: number, thickness: number, bgra: number) {
		const left = Math.max(0, x0 - offset), top = Math.max(0, y0 - offset);
		const right = Math.min(width - 1, x1 + offset), bottom = Math.min(height - 1, y1 + offset);
		for (let y = top; y <= bottom; y++) {
			for (let x = left; x <= right; x++) {
				if (x - left < thickness || right - x < thickness || y - top < thickness || bottom - y < thickness) {
					pixels.writeUInt32LE(bgra, (y * width + x) * 4);
				}
			}
		}
	}
	rect(stroke + 1, stroke + 2, 0xffffffff);
	rect(stroke, stroke, 0xff2563eb);
	return nativeImage.createFromBitmap(pixels, { width, height, scaleFactor: 1 });
}
