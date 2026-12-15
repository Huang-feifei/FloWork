import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";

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

const templateFixture = {
	original: "001-demo.vetd",
	broken: "002-broken.vetd",
	refreshed: "002-broken-refreshed.vetd",
	created: "003-template-regression",
	cancelled: "discarded-template-regression",
	light: "Doodle Pop",
	dark: "Pixel Pocket",
};

export function seedDesignTemplateRegression(temp) {
	seedDesignCanvas(temp);
	const project = join(temp, "project");
	const original = join(project, templateFixture.original);
	const entries = (dir) => readdirSync(dir, { recursive: true }).sort();
	const before = entries(original);
	const originals = ["design.json", join(".snapshots", "with-snapshot-12.png")].map(file => [file, readFileSync(join(original, file))]);
	return () => {
		const name = `${templateFixture.created}.vetd`;
		assert.deepEqual(readdirSync(project).sort(), [templateFixture.original, templateFixture.refreshed, name], "项目只应新增确认创建的设计，取消或重复提交不能留目录");
		assert.deepEqual(entries(original), before, "重复提交不能增删原设计文件");
		for (const [file, content] of originals) assert.deepEqual(readFileSync(join(original, file)), content, `重复提交改写了原设计：${file}`);
		const created = join(project, name);
		const read = (file) => readFileSync(join(created, file), "utf8");
		const manifest = JSON.parse(read("design.json"));
		assert.equal(manifest.frames[0]?.file, "frames/home.tsx");
		for (const file of ["frames/home.tsx", "DESIGN.md", "TEMPLATE-LICENSE.txt"]) {
			assert.ok(read(file).includes(templateFixture.light), `${file} 未写入所选模板`);
		}
		assert.match(read("theme.css"), /@theme/, "未写入模板主题");
	};
}

async function verifyDesignTemplates(phase, fixture) {
	const pause = () => new Promise(resolve => setTimeout(resolve, 50));
	const wait = async (predicate, message) => {
		for (let i = 0; i < 120; i++) {
			const result = predicate();
			if (result) return result;
			await pause();
		}
		throw new Error(message);
	};
	const assert = (value, message) => { if (!value) throw new Error(message); };
	const page = () => document.querySelector('main .fw-design-view[data-compact="false"]');
	const select = () => page()?.querySelector('select[aria-label="设计文档"]');
	const names = () => [...(select()?.options ?? [])].map(option => option.value);
	const trigger = () => page()?.querySelector('button[aria-label="从模板新建"]');
	const refresh = () => page().querySelector('button[aria-label="刷新设计文档与快照"]').click();
	const dialog = () => [...document.querySelectorAll('[role="dialog"]')].find(node =>
		document.getElementById(node.getAttribute('aria-labelledby'))?.textContent === '从模板新建');
	const search = () => dialog()?.querySelector('input[aria-label="搜索模板"]');
	const vibe = () => dialog()?.querySelector('select[aria-label="按浅色或深色筛选"]');
	const draft = () => dialog()?.querySelector('.fw-design-template-draft input');
	const button = (label) => [...(dialog()?.querySelectorAll('button') ?? [])].find(node => node.textContent.trim() === label);
	const cards = () => [...(dialog()?.querySelectorAll('[aria-label="模板列表"] button') ?? [])];
	const cardName = (node) => document.getElementById(node.getAttribute('aria-labelledby'))?.textContent;
	const card = (name) => cards().find(node => cardName(node) === name);
	const setValue = (node, value) => {
		assert(node, '未找到待填写的画廊控件');
		const input = node instanceof HTMLInputElement;
		const proto = input ? HTMLInputElement.prototype : HTMLSelectElement.prototype;
		Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, value);
		node.dispatchEvent(new Event(input ? 'input' : 'change', { bubbles: true }));
	};
	const open = async () => {
		(await wait(() => trigger() && !trigger().disabled && trigger(), '设计页面没有可用的模板入口')).click();
		await wait(() => card(fixture.light) && card(fixture.dark), '没有通过真实 IPC 加载代表性模板');
		assert(dialog().getAttribute('aria-modal') === 'true' && document.activeElement === search(), '画廊未作为模态框打开或搜索框未聚焦');
		assert(button('确认创建')?.disabled, '未选择模板时不应允许创建');
	};
	const choose = async (name) => {
		setValue(search(), name);
		(await wait(() => card(name), `未找到模板：${name}`)).click();
		await wait(() => card(name)?.getAttribute('aria-pressed') === 'true' && draft(), `模板未选中或未显示名称输入：${name}`);
		assert(button('确认创建')?.disabled, '名称为空时不应允许创建');
	};
	const closed = () => wait(() => !dialog() && document.activeElement === trigger(), '画廊未关闭或未恢复入口焦点');
	const created = `${fixture.created}.vetd`;
	const createdSelected = () => names().includes(fixture.original) && select()?.value === created
		&& page()?.querySelector('.fw-design-frames button[title="风格起始页"][aria-pressed="true"]');

	if (phase === 'gallery') {
		await wait(() => select()?.value === fixture.original && names().includes(fixture.broken), '设计页面未加载两个初始文档');
		await open();
	} else if (phase === 'empty') {
		const total = cards().length;
		setValue(search(), '  PlAyFuL  ');
		await wait(() => cards().length < total && card(fixture.light) && card(fixture.dark), '分类搜索未缩小列表或未保留两个匹配模板');
		const searchMatches = new Set(cards().map(cardName));
		for (const [value, label, shown, hidden] of [
			['dark', '深色', fixture.dark, fixture.light], ['light', '浅色', fixture.light, fixture.dark],
		]) {
			setValue(vibe(), value);
			await wait(() => card(shown) && !card(hidden) && cards().every(node =>
				searchMatches.has(cardName(node)) && node.querySelector('.fw-design-template-tags > :first-child')?.textContent === label),
			`搜索结果未与${label}筛选叠加`);
		}
		setValue(search(), 'no-matching-template-7dc891');
		await wait(() => cards().length === 0 && dialog()?.querySelector('[role="status"]')?.textContent.includes('没有符合条件的模板'), '零匹配时没有显示搜索空态');
		assert(button('确认创建')?.disabled, '空态不应允许创建');
	} else if (phase === 'create') {
		setValue(search(), '  dOoDlE    pOp  ');
		await wait(() => cards().length === 1 && card(fixture.light), '多词名称搜索未从空态恢复到预期模板');
		await choose(fixture.light);
		setValue(draft(), fixture.cancelled);
		await wait(() => button('确认创建')?.disabled === false, '已选模板并填入草稿，仍不可创建');
		button('取消').click();
		await closed();
		assert(names().length === 2 && select()?.value === fixture.original, '取消改变了设计列表或当前选中项');

		await open();
		assert(search().value === '' && vibe().value === 'all' && !draft(), '重新打开画廊仍残留取消的草稿');
		await choose(fixture.light);
		setValue(draft(), `  ${fixture.created}  `);
		(await wait(() => button('确认创建')?.disabled === false && button('确认创建'), '确认创建未启用')).click();
		await closed();
		await wait(createdSelected, '创建后没有更新文档列表、选中设计并加载风格起始画框');
		// 用不触发渲染器刷新的 IPC 重命名隔离项目中的另一份设计，证明点击刷新后真的重读了列表。
		const project = window.__floworkStore.getState().projects.projects.find(item => item.id === 'design-fixture' && !item.hostId && !item.missing);
		assert(project && names().includes(fixture.broken), '缺少用于验证刷新的初始设计');
		const renamed = JSON.parse(await window.floworkTransport.request('workspace.rename', {
			root: project.path, path: fixture.broken, name: fixture.refreshed,
		}));
		assert(renamed.path === fixture.refreshed, '未能重命名隔离项目中的刷新探针');
		refresh();
		await wait(() => names().includes(fixture.refreshed) && !names().includes(fixture.broken), '刷新未从磁盘重读文档列表');
		assert(createdSelected() && names().length === 3, '刷新后未保留新建文档及画框的选中状态');
		page().querySelector('button[aria-label="适应全部画框"]').click();
	} else if (phase === 'duplicate') {
		await open();
		await choose(fixture.dark);
		const duplicate = `  ${fixture.original}  `;
		setValue(draft(), duplicate);
		(await wait(() => button('确认创建')?.disabled === false && button('确认创建'), '同名草稿无法提交')).click();
		await wait(() => dialog()?.querySelector('[role="alert"]')?.textContent.includes(`设计已存在，请换一个名称：${fixture.original}`), '同名提交未在画廊显示冲突错误');
		assert(draft()?.value === duplicate && card(fixture.dark)?.getAttribute('aria-pressed') === 'true' && search()?.value === fixture.dark,
			'同名错误没有保留名称原始输入、模板选择或搜索词');
		assert(button('确认创建')?.disabled === false && button('确认创建')?.getAttribute('aria-disabled') !== 'true', '同名错误后未恢复提交控件');
		assert(createdSelected() && names().length === 3, '同名错误改变了设计列表或当前选中项');
	}
}

const templateStep = (phase) => `(${verifyDesignTemplates.toString()})(${JSON.stringify(phase)}, ${JSON.stringify(templateFixture)})`;
export const designTemplateSteps = [
	openDesignCanvas,
	{ js: templateStep("gallery"), shot: "", wait: 150 },
	{ js: templateStep("empty"), shot: "-empty", wait: 150 },
	{ js: templateStep("create"), shot: "-created", wait: 150 },
	{ js: templateStep("duplicate"), shot: "-duplicate", wait: 150 },
];

export const focusDesignSample = `(async () => {
	for (let i = 0; i < 120; i++) {
		const frames = [...document.querySelectorAll('.fw-design-frames button')];
		const selected = frames.find(frame => frame.title.includes('新会话')) ?? frames[0];
		if (selected) { selected.click(); return; }
		await new Promise(resolve => setTimeout(resolve, 60));
	}
	throw new Error('实际设计文档未加载');
})()`;
