import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2E0AAAAASUVORK5CYII=", "base64");
const frame = (id, title, x) => ({ id, title, file: `frames/${id}.tsx`, x, y: 0, width: 640, height: 420 });

export function seedDesignCanvas(temp, sampleRoot) {
	const project = sampleRoot ?? join(temp, "project");
	writeFileSync(join(temp, "data", "projects.json"), JSON.stringify({ version: 1, groups: [], projects: [
		{ id: "design-fixture", path: project, name: sampleRoot ? "FloWork" : "设计示例", order: 0, addedAt: 1 },
	] }));
	if (sampleRoot) return;
	const design = join(project, "001-demo.vetd");
	const broken = join(project, "002-broken.vetd");
	mkdirSync(join(design, ".snapshots"), { recursive: true });
	mkdirSync(broken, { recursive: true });
	writeFileSync(join(design, "design.json"), JSON.stringify({
		version: 1, type: "vetta-design", canvas: { x: 100, y: 100, zoom: 0.9 },
		frames: [frame("with-snapshot", "保存的设计稿", 0), frame("without-snapshot", "未生成快照", 1500)],
	}));
	writeFileSync(join(design, ".snapshots", "with-snapshot-12.png"), png);
	writeFileSync(join(broken, "design.json"), "<invalid>");
}

export const openDesignCanvas = `(async () => {
	const store = window.__floworkStore;
	for (let i = 0; i < 50 && !store.getState().projects.projects.some(project => project.id === 'design-fixture'); i++) await new Promise(resolve => setTimeout(resolve, 80));
	if (!store.getState().projects.projects.some(project => project.id === 'design-fixture')) throw new Error('设计测试项目未登记');
	store.setState({ activeProjectId: 'design-fixture' });
	document.querySelector('.fw-app-rail [aria-label="设计画布"]').click();
})()`;

export const verifyDesignCanvas = `(async () => {
	const wait = async (predicate, message) => {
		for (let i = 0; i < 75; i++) {
			const result = predicate();
			if (result) return result;
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		throw new Error(message);
	};
	const assert = (value, message) => { if (!value) throw new Error(message); };
	const image = () => document.querySelector('.fw-design-frame[data-frame="with-snapshot"] img');
	await wait(() => image()?.naturalWidth > 0, '真实 IPC 未显示快照');
	const panel = document.querySelector('.fw-design-frames');
	const frames = panel.querySelectorAll('button');
	assert(frames.length === 2, '未列出两个画框');
	const zoom = () => document.querySelector('.fw-design-toolbar output').value;
	assert(zoom() === '90%', '未应用 design.json 的缩放');
	const stage = document.querySelector('.fw-design-stage');
	const transform = () => document.querySelector('.fw-design-world').style.transform;
	const initial = transform();
	stage.focus();
	stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
	await wait(() => transform() !== initial, '键盘不能平移');
	const keyed = transform();
	// 此夹具通过脚本构造 PointerEvent，没有原生 pointer stream 可 capture；验证拖动的应用处理。
	const capture = stage.setPointerCapture;
	stage.setPointerCapture = () => {};
	try {
		for (const [type, x] of [['pointerdown', 400], ['pointermove', 465], ['pointerup', 465]]) {
			stage.dispatchEvent(new PointerEvent(type, { pointerId: 42, button: 0, clientX: x, clientY: 300, bubbles: true, cancelable: true }));
		}
	} finally { stage.setPointerCapture = capture; }
	await wait(() => transform() !== keyed, '拖动不能平移');
	const beforeZoom = zoom();
	const bounds = stage.getBoundingClientRect();
	stage.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: bounds.left + 180, clientY: bounds.top + 180, cancelable: true }));
	await wait(() => parseFloat(zoom()) > parseFloat(beforeZoom), '滚轮未缩放');
	frames[1].click();
	await wait(() => document.querySelector('[data-frame="without-snapshot"] .fw-design-frame-status')?.textContent === '没有快照', '未定位到无快照画框');
	assert(frames[1].getAttribute('aria-pressed') === 'true', '未选中指定画框');
	const focusZoom = zoom();
	document.querySelector('.fw-design-toolbar [aria-label="适应全部画框"]').click();
	await wait(() => parseFloat(zoom()) < parseFloat(focusZoom) && document.querySelectorAll('.fw-design-frame').length === 2, '适应全部未恢复两个画框');
	const select = document.querySelector('select[aria-label="设计文档"]');
	const switchTo = (value) => {
		Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, value);
		select.dispatchEvent(new Event('change', { bubbles: true }));
	};
	switchTo('002-broken.vetd');
	await wait(() => document.querySelector('main h2')?.textContent === '无法打开设计文档', '坏文档没有可读错误状态');
	switchTo('001-demo.vetd');
	await wait(() => image()?.naturalWidth > 0, '切回设计没有显示快照');
})()`;

export const focusDesignSample = `(async () => {
	for (let i = 0; i < 120; i++) {
		const frames = [...document.querySelectorAll('.fw-design-frames button')];
		const selected = frames.find(frame => frame.title.includes('新会话')) ?? frames[0];
		if (selected) { selected.click(); return; }
		await new Promise(resolve => setTimeout(resolve, 60));
	}
	throw new Error('实际设计文档未加载');
})()`;
