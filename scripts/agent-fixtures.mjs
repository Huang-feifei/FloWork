import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function seedAgents(temp) {
	const project = join(temp, "project");
	mkdirSync(join(project, ".pi", "agents"), { recursive: true });
	writeFileSync(join(project, ".pi", "agents", "前端工程师.md"), "---\nname: 前端工程师\ndescription: 界面与交互开发\n---\n\n专注前端界面、组件和可访问性。\n");
	mkdirSync(join(temp, "agent", "agents"), { recursive: true });
	writeFileSync(join(temp, "agent", "agents", "reviewer.md"), "---\nname: reviewer\ndescription: 只读代码审查\ntools: read, grep, find, ls\n---\n\n只读分析代码，不修改文件。\n");
	writeFileSync(join(temp, "data", "projects.json"), JSON.stringify({ version: 1, groups: [], projects: [
		{ id: "agents-fixture", path: project, name: "智能体验收", order: 0, addedAt: 1 },
	] }));
	return project;
}

export function seedTeams(temp) {
	seedAgents(temp);
	writeFileSync(join(temp, "agent", "teams.json"), JSON.stringify({ version: 1, teams: [{
		id: "team-fixture", name: "质检团队", description: "前后端联合检查", updatedAt: Date.now(),
		members: [{ agent: "reviewer", role: "审查", instruction: "检查代码质量" }, { agent: "前端工程师", role: "前端", instruction: "检查界面布局" }],
	}] }));
}

export const teamRegression = `(async () => {
	const store = window.__floworkStore;
	const wait = async (check, message) => {
		for (let i = 0; i < 140; i++) {
			const value = check();
			if (value) return value;
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		throw new Error(message);
	};
	const project = await wait(() => store.getState().projects.projects.find(item => item.id === 'agents-fixture'), '团队验收项目未加载');
	store.setState({ activeProjectId: project.id, view: 'teams' });
	const view = await wait(() => document.querySelector('.fw-agents-view'), '智能体团队页面未打开');
	const row = await wait(() => [...view.querySelectorAll('.fw-agents-list button')].find(button => button.textContent.includes('质检团队')), '团队列表未加载');
	row.click();
	const description = await wait(() => view.querySelector('input[aria-label="团队描述"]'), '团队编辑器未打开');
	if (description.value !== '前后端联合检查') throw new Error('团队定义未加载');
	if (view.querySelectorAll('select[aria-label^="成员"]').length !== 2) throw new Error('团队成员未渲染');
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(description, '前后端联合检查（已更新）');
	description.dispatchEvent(new Event('input', { bubbles: true }));
	const save = await wait(() => [...view.querySelectorAll('button')].find(button => button.textContent.trim() === '保存团队' && !button.disabled), '保存团队按钮未启用');
	save.click();
	let saved = null;
	for (let i = 0; i < 80 && !saved; i++) {
		const teams = JSON.parse(await window.floworkTransport.request('teams.list', undefined));
		saved = teams.find(team => team.name === '质检团队' && team.description.includes('已更新'));
		if (!saved) await new Promise(resolve => setTimeout(resolve, 50));
	}
	if (!saved) throw new Error('团队修改未保存');
	if (view.scrollWidth > view.clientWidth + 1) throw new Error('智能体团队页面横向溢出');
})()`;

export const agentsRegression = `(async () => {
	const store = window.__floworkStore;
	const wait = async (check, message) => {
		for (let i = 0; i < 140; i++) {
			const value = check();
			if (value) return value;
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		throw new Error(message);
	};
	const project = await wait(() => store.getState().projects.projects.find(item => item.id === 'agents-fixture'), '智能体验收项目未加载');
	store.setState({ activeProjectId: project.id, view: 'agents' });
	const view = await wait(() => document.querySelector('.fw-agents-view'), '智能体中心未打开');
	const row = await wait(() => [...view.querySelectorAll('.fw-agents-list button')].find(button => button.textContent.includes('reviewer')), '用户级智能体列表未加载');
	row.click();
	const description = await wait(() => view.querySelector('input[aria-label="智能体描述"]'), '智能体编辑器未打开');
	if (description.value !== '只读代码审查') throw new Error('智能体定义未正确加载');
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(description, '只读代码审查（已更新）');
	description.dispatchEvent(new Event('input', { bubbles: true }));
	const save = await wait(() => [...view.querySelectorAll('button')].find(button => button.textContent.trim() === '保存智能体' && !button.disabled), '智能体保存按钮未启用');
	save.click();
	let saved = null;
	for (let i = 0; i < 80 && !saved; i++) {
		const list = JSON.parse(await window.floworkTransport.request('agents.list', { projectId: project.id }));
		saved = list.find(agent => agent.source === 'user' && agent.name === 'reviewer' && agent.description.includes('已更新'));
		if (!saved) await new Promise(resolve => setTimeout(resolve, 50));
	}
	if (!saved) throw new Error('智能体修改未保存');
	const projectTab = [...view.querySelectorAll('.fw-agents-scope button')].find(button => button.textContent.includes('当前项目'));
	projectTab.click();
	const projectRow = await wait(() => [...view.querySelectorAll('.fw-agents-list button')].find(button => button.textContent.includes('前端工程师')), '项目级智能体未加载');
	projectRow.click();
	await wait(() => view.querySelector('textarea[aria-label="系统提示词"]')?.value.includes('专注前端'), '项目级智能体提示词未加载');
	if (view.scrollWidth > view.clientWidth + 1) throw new Error('智能体中心横向溢出');
})()`;
