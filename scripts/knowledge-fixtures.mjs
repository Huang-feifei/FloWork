import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function seedKnowledge(temp) {
	const project = join(temp, "project");
	mkdirSync(join(project, ".flowork", "knowledge"), { recursive: true });
	writeFileSync(join(project, ".flowork", "knowledge", "项目约定.md"), "# 项目约定\n\n统一使用 TypeScript。\n");
	writeFileSync(join(temp, "data", "projects.json"), JSON.stringify({ version: 1, groups: [], projects: [
		{ id: "knowledge-fixture", path: project, name: "知识库验收", order: 0, addedAt: 1 },
	] }));
	return project;
}

export const knowledgeRegression = `(async () => {
	const store = window.__floworkStore;
	const wait = async (check, message) => {
		for (let i = 0; i < 140; i++) {
			const value = check();
			if (value) return value;
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		throw new Error(message);
	};
	const project = await wait(() => store.getState().projects.projects.find(item => item.id === 'knowledge-fixture'), '知识库验收项目未加载');
	store.setState({ activeProjectId: project.id, view: 'knowledge' });
	const view = await wait(() => document.querySelector('.fw-knowledge-view'), '知识库工作区未打开');
	const row = await wait(() => view.querySelector('.fw-knowledge-list button'), '知识库文档列表未加载');
	if (!row.textContent.includes('项目约定')) throw new Error('知识库未显示已保存文档');
	row.click();
	const area = await wait(() => view.querySelector('.fw-knowledge-textarea'), '知识文档未打开');
	if (!area.value.includes('统一使用 TypeScript')) throw new Error('知识文档内容未加载');
	const next = '# 项目约定\\n\\n统一使用 TypeScript 和 React。\\n';
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, next);
	area.dispatchEvent(new Event('input', { bubbles: true }));
	await wait(() => [...view.querySelectorAll('button')].some(button => button.textContent.trim() === '保存' && !button.disabled), '保存按钮未启用');
	const save = [...view.querySelectorAll('button')].find(button => button.textContent.trim() === '保存');
	save.click();
	let saved = null;
	for (let i = 0; i < 80 && !saved; i++) {
		const current = JSON.parse(await window.floworkTransport.request('knowledge.read', { projectId: project.id, name: '项目约定' }));
		if (current.content.includes('TypeScript 和 React')) saved = current;
		else await new Promise(resolve => setTimeout(resolve, 50));
	}
	if (!saved) throw new Error('知识文档没有保存到项目目录');
	await wait(() => !view.querySelector('.fw-knowledge-dirty'), '保存后仍有未保存标记');
	const reference = [...view.querySelectorAll('button')].find(button => button.textContent.includes('引用到输入框'));
	reference.click();
	await wait(() => store.getState().draft.text.includes('.flowork/knowledge/项目约定.md'), '知识文档路径没有引用到输入框');
	if (view.scrollWidth > view.clientWidth + 1) throw new Error('知识库页面横向溢出');
})()`;
