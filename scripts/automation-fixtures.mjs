import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function seedAutomation(temp) {
	const projects = [];
	for (const [index, name] of ["自动化项目 A", "自动化项目 B"].entries()) {
		const path = join(temp, `project-${index}`);
		mkdirSync(path, { recursive: true });
		projects.push({ id: `automation-fixture-${index}`, path, name, order: index, addedAt: 1 });
	}
	writeFileSync(join(temp, "data", "projects.json"), JSON.stringify({ version: 1, groups: [], projects }));
	return projects;
}

export const automationRegression = `(async () => {
	const store = window.__floworkStore;
	const wait = async (check, message) => {
		for (let i = 0; i < 140; i++) {
			const value = check();
			if (value) return value;
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		throw new Error(message);
	};
	const setInput = (node, value) => {
		const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
		Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, value);
		node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
	};
	const state = async () => JSON.parse(await window.floworkTransport.request('automation.state'));
	await wait(() => store.getState().projects.projects.length === 2, '验收项目未加载');
	store.setState({ view: 'automation' });
	const view = await wait(() => document.querySelector('.fw-auto-view'), '自动化工作区未打开');
	const name = await wait(() => view.querySelector('input[aria-label="定时任务名称"]'), '定时任务表单未加载');
	setInput(name, '每日项目检查');
	setInput(view.querySelector('textarea[aria-label="定时任务提示词"]'), '检查当前项目状态并总结');
	const save = [...view.querySelectorAll('.fw-auto-editor button')].find(button => button.textContent.trim() === '保存任务');
	save.click();
	await wait(() => [...view.querySelectorAll('.fw-auto-list-item strong')].some(node => node.textContent === '每日项目检查'), '定时任务未出现在列表');
	let current = null;
	for (let i = 0; i < 80 && !current; i++) {
		const next = await state();
		current = next.schedules.find(item => item.name === '每日项目检查') ?? null;
		if (!current) await new Promise(resolve => setTimeout(resolve, 50));
	}
	if (!current || !current.enabled || !current.nextRunAt) throw new Error('定时任务未保存或未计算下次运行时间');
	const batchTab = [...view.querySelectorAll('.fw-seg-item')].find(button => button.textContent === '批量任务');
	batchTab.click();
	const batchName = await wait(() => view.querySelector('input[aria-label="批量任务名称"]'), '批量任务表单未加载');
	setInput(batchName, '批量项目巡检');
	setInput(view.querySelector('textarea[aria-label="批量任务提示词"]'), '检查当前项目');
	[...view.querySelectorAll('.fw-auto-editor button')].find(button => button.textContent === '全选').click();
	await new Promise(resolve => setTimeout(resolve, 50));
	[...view.querySelectorAll('.fw-auto-editor button')].find(button => button.textContent.trim() === '保存任务').click();
	await wait(() => [...view.querySelectorAll('.fw-auto-list-item strong')].some(node => node.textContent === '批量项目巡检'), '批量任务未出现在列表');
	let batchSaved = null;
	for (let i = 0; i < 80 && !batchSaved; i++) {
		const next = await state();
		batchSaved = next.batches.find(item => item.name === '批量项目巡检') ?? null;
		if (!batchSaved) await new Promise(resolve => setTimeout(resolve, 50));
	}
	if (!batchSaved || batchSaved.projectIds.length !== 2) throw new Error('批量任务未保存两个项目');
	if (view.scrollWidth > view.clientWidth + 1) throw new Error('自动化页面横向溢出');
})()`;
