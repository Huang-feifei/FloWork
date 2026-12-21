import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function seedCapabilities(temp) {
	const project = join(temp, "project");
	mkdirSync(project, { recursive: true });
	writeFileSync(join(project, "README.md"), "# 能力面板验收\n");
	writeFileSync(join(temp, "data", "projects.json"), JSON.stringify({ version: 1, groups: [], projects: [
		{ id: "capability-fixture", path: project, name: "能力面板验收", order: 0, addedAt: 1 },
	] }));
	return project;
}

export const capabilityRegression = `(async () => {
	const store = window.__floworkStore;
	const pause = (ms = 60) => new Promise(resolve => setTimeout(resolve, ms));
	const wait = async (check, message) => {
		for (let i = 0; i < 140; i++) {
			const value = check();
			if (value) return value;
			await pause();
		}
		throw new Error(message);
	};
	const project = await wait(() => store.getState().projects.projects.find(item => item.id === 'capability-fixture'), '能力验收项目未加载');
	await store.getState().openProject(project.id);
	await wait(() => store.getState().handleId, '未打开本地会话');
	const input = await wait(() => document.querySelector('textarea[aria-label="输入任务"]'), '输入框未加载');
	const soak = async () => { for (let i = 0; i < 80; i++) { if (document.querySelector('.fw-capability-trigger')) return; await pause(); } throw new Error('缺少能力面板入口'); };
	await soak();
	const trigger = document.querySelector('.fw-capability-trigger');
	trigger.click();
	const panel = await wait(() => document.querySelector('.fw-capability-panel'), '能力面板未打开');
	const cards = await wait(() => {
		const list = panel.querySelectorAll('.fw-capability-card');
		return list.length >= 2 ? [...list] : null;
	}, '能力面板没有加载内置技能');
	if (!cards.some(card => card.textContent.includes('browser-use')) || !cards.some(card => card.textContent.includes('flowork-ui-design'))) throw new Error('能力面板缺少浏览器操作或 UI 设计技能');
	const search = panel.querySelector('input[aria-label="搜索输入框能力"]');
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'browser-use');
	search.dispatchEvent(new Event('input', { bubbles: true }));
	await pause();
	const matched = panel.querySelectorAll('.fw-capability-card');
	if (matched.length !== 1 || !matched[0].textContent.includes('browser-use')) throw new Error('能力面板搜索未筛选出 browser-use');
	const star = matched[0].querySelector('.fw-capability-star');
	star.click();
	await pause(100);
	if (star.getAttribute('aria-pressed') !== 'true' || !JSON.parse(localStorage.getItem('flowork.capabilityFavorites') || '[]').some(key => key.includes('browser-use'))) throw new Error('收藏能力没有保存');
	matched[0].querySelector('.fw-capability-card-main').click();
	await pause();
	if (!input.value.startsWith('/skill:browser-use ')) throw new Error('选择能力没有引用到输入框');
	if (document.querySelector('.fw-capability-panel')) throw new Error('选择能力后能力面板未收起');
	input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
})()`;
