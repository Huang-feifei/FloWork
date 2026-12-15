import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 隔离桌面验收：模板封面/demo 预览、应用到无画框设计、当前体系与还原备份。 */
export function seedDesignSystem(temp) {
	const project = join(temp, "project");
	const design = join(project, "Empty.vetd");
	mkdirSync(join(design, ".snapshots"), { recursive: true });
	writeFileSync(join(temp, "data", "projects.json"), JSON.stringify({ version: 1, groups: [], projects: [
		{ id: "design-system-fixture", path: project, name: "设计体系验收", order: 0, addedAt: 1 },
	] }));
	writeFileSync(join(design, "design.json"), JSON.stringify({
		version: 1, type: "vetta-design", canvas: { x: 0, y: 0, zoom: 1 }, frames: [],
	}));
	writeFileSync(join(design, "theme.css"), "@theme {\n\t--color-surface: #123456;\n}\n");
	writeFileSync(join(design, "DESIGN.md"), "---\nsystem: old-style\nname: \"Old\"\nsource: \"fixture\"\nlicense: \"MIT\"\n---\n\n# Old\n");
	return project;
}

export const designSystemRegression = `(async () => {
	const store = window.__floworkStore;
	const wait = async (check, message) => {
		const deadline = Date.now() + 8000;
		while (Date.now() < deadline) {
			const result = check();
			if (result) return result;
			await new Promise(resolve => setTimeout(resolve, 40));
		}
		throw new Error(message);
	};
	const dialog = () => [...document.querySelectorAll('[role="dialog"]')].pop();
	const dialogTitle = () => document.getElementById(dialog()?.getAttribute('aria-labelledby'))?.textContent;
	const button = (label, root = dialog()) => [...(root?.querySelectorAll('button') ?? [])].find(node => node.textContent.trim() === label && !node.disabled);
	const assert = (ok, message) => { if (!ok) throw new Error(message); };
	const project = await wait(() => store.getState().projects.projects.find(item => item.id === 'design-system-fixture'), '未加载设计体系验收项目');
	store.setState({ activeProjectId: project.id });
	(await wait(() => document.querySelector('.fw-app-rail [aria-label="设计画布"]'), '缺少设计画布入口')).click();
	const open = async () => {
		const trigger = await wait(() => document.querySelector('button[aria-label="设计体系"]'), '已打开设计缺少设计体系入口');
		trigger.click();
		await wait(() => dialogTitle() === '设计体系', '未打开设计体系对话框');
	};
	await open();
	const card = (name) => [...dialog().querySelectorAll('[aria-label="模板列表"] button')].find(node => document.getElementById(node.getAttribute('aria-labelledby'))?.textContent === name);
	const linear = await wait(() => card('Linear'), '未加载真实模板卡片');
	await wait(() => linear.querySelector('img.fw-design-template-cover')?.naturalWidth > 0, '模板封面没有加载');
	linear.click();
	await wait(() => card('Linear').getAttribute('aria-pressed') === 'true' && card('Linear').querySelector('iframe'), '选中模板后没有挂载真实 demo 预览');
	assert(card('Linear').querySelector('iframe').getAttribute('srcdoc').includes('Content-Security-Policy'), 'demo iframe 缺少离线 CSP');
	assert(dialog().querySelector('select[aria-label="按分类筛选"]'), '缺少分类筛选');
	button('应用设计体系').click();
	await wait(() => dialogTitle() === '应用设计体系？', '应用前未弹出确认框');
	button('应用设计体系').click();
	await wait(() => dialogTitle() !== '应用设计体系？' && dialogTitle() !== '设计体系', '应用后对话框未关闭');
	const applied = JSON.parse(await window.floworkTransport.request('design.system', { projectId: project.id, name: 'Empty.vetd' }));
	assert(applied.templateId === 'linear' && applied.backupAvailable && applied.frameCount === 0, '应用后当前体系或备份状态不正确: '+JSON.stringify(applied));
	await open();
	await wait(() => card('Linear')?.textContent.includes('当前'), '重新打开设计体系后未标记当前体系');
	button('还原应用前备份').click();
	await wait(() => dialogTitle() === '还原应用前备份？', '还原前未弹出确认框');
	button('还原备份').click();
	let restored = null;
	const deadline = Date.now() + 8000;
	while (Date.now() < deadline && !restored) {
		const state = JSON.parse(await window.floworkTransport.request('design.system', { projectId: project.id, name: 'Empty.vetd' }));
		if (state.templateId === 'old-style') restored = state;
		else await new Promise(resolve => setTimeout(resolve, 50));
	}
	if (!restored) throw new Error('还原备份后未恢复旧 DESIGN.md');
	if (dialogTitle() === '设计体系') button('取消').click();
	await wait(() => dialogTitle() !== '设计体系', '取消后设计体系对话框未关闭');
})()`;
