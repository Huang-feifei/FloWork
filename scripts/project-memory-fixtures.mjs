/** 仅供隔离 Electron 截图/交互回归；使用真实 IPC，不调用模型。 */
export const projectMemoryRegression = `(async () => {
	const store = window.__floworkStore;
	const wait = async (check, message) => {
		for (let i = 0; i < 100; i++) {
			const value = check(); if (value) return value;
			await new Promise(resolve => setTimeout(resolve, 40));
		}
		throw new Error(message);
	};
	const call = async (method, params) => JSON.parse(await window.floworkTransport.request(method, params));
	const root = store.getState().cwd;
	const input = () => document.getElementById('project-memory-content');
	const button = label => [...document.querySelectorAll('button')].find(node => node.textContent.trim() === label);
	const edit = value => {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input(), value);
		input().dispatchEvent(new Event('input', { bubbles: true }));
	};
	const confirm = async label => {
		const dialog = await wait(() => document.querySelector('[role="dialog"]'), '缺少保存/清空确认框');
		[...dialog.querySelectorAll('button')].find(node => node.textContent.trim() === label).click();
		await wait(() => !document.contains(dialog), '确认框没有关闭');
	};
	document.querySelector('.fw-app-rail button[title="项目记忆"]').click();
	await wait(() => input() && !input().disabled, '记忆编辑器未加载');
	if (input().value !== '') throw new Error('新项目记忆不为空');
	const content = '# 项目概况\\nElectron 桌面应用，React + TypeScript。\\n\\n# 开发约定\\n优先复用现有组件，保持 IPC 类型安全。\\n\\n# 关键决策\\nAI 提议更新记忆，每次由用户确认。\\n\\n# 常用命令\\nnpm run typecheck\\nnpm run build';
	edit(content);
	await wait(() => !button('保存记忆').disabled, '编辑后未启用保存');
	button('保存记忆').click();
	await confirm('取消');
	if ((await call('memory.get', { root })).content) throw new Error('取消保存仍写入');
	button('保存记忆').click(); await confirm('保存记忆');
	await wait(() => button('保存记忆')?.disabled && !input().disabled, '保存未完成');
	let saved = await call('memory.get', { root });
	if (saved.content !== content) throw new Error('界面未通过真实 IPC 保存记忆');

	edit('本项目未保存的草稿');
	await wait(() => !button('保存记忆').disabled, '草稿未更新');
	store.getState().setRightPanel('files');
	await wait(() => !input(), '没有离开记忆页');
	store.getState().setRightPanel('memory');
	await wait(() => input()?.value === '本项目未保存的草稿', '切换面板丢失草稿');
	await call('memory.save', { root, content: '来自另一个会话的更新', expectedRevision: saved.revision });
	button('保存记忆').click(); await confirm('保存记忆');
	await wait(() => document.querySelector('[role="alert"]')?.textContent.includes('已被其他会话修改'), '缺少并发冲突提示');
	if (input().value !== '本项目未保存的草稿') throw new Error('冲突时丢失草稿');
	button('重新加载').click(); await confirm('放弃草稿并加载');
	await wait(() => input()?.value === '来自另一个会话的更新' && !input().disabled, '重新加载未获取最新记忆');
	button('清空').click(); await confirm('取消');
	if (!(await call('memory.get', { root })).content) throw new Error('取消清空仍删除');
	button('清空').click(); await confirm('清空记忆');
	await wait(() => input()?.value === '' && !input().disabled, '清空后编辑器未刷新');
	if ((await call('memory.get', { root })).content !== '') throw new Error('清空未持久化');
	edit(content); await wait(() => !button('保存记忆').disabled, '再次编辑失败');
	button('保存记忆').click(); await confirm('保存记忆');
	await wait(() => button('保存记忆')?.disabled && !input().disabled, '最终保存未完成');
	const panel = document.getElementById('conversation-tools');
	if (panel.scrollWidth > panel.clientWidth + 1) throw new Error('记忆面板横向溢出');
	store.setState({ notices: [] });
})()`;
