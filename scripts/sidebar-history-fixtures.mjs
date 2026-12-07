/** Runs in the isolated Electron screenshot scene, with fake history and no disk deletion. */
export const sidebarHistoryRegression = `(async () => {
	const wait = async (predicate, message) => {
		for (let i = 0; i < 50; i++) {
			const found = predicate();
			if (found) return found;
			await new Promise(resolve => setTimeout(resolve, 40));
		}
		throw new Error(message);
	};
	const store = window.__floworkStore;
	const id = store.getState().activeProjectId;
	const now = Date.now();
	const history = Array.from({ length: 5 }, (_, index) => ({
		path: 'archived-' + index, name: '历史任务 ' + (index + 1) + ' · 查看项目布局和测试结果', messageCount: 100 + index,
		modified: now - (index + 1) * 86_400_000, created: now - (index + 1) * 86_400_000,
	}));
	const deletes = [];
	const renames = [];
	store.setState(s => ({ projectSessions: { ...s.projectSessions, [id]: [...history] }, refreshProjectSessions: async () => {},
		deleteSessions: async (...args) => { deletes.push(args); },
		renameOpenSession: async (...args) => { renames.push(['open', ...args]); },
		renameSession: async (...args) => { renames.push(['history', ...args]); },
	}));
	const more = document.querySelector('.fw-project-row[data-active="true"] button[title="更多操作"]');
	const project = more.closest('.fw-project-row');
	const list = () => project.nextElementSibling?.matches('.fw-project-sessions') ? project.nextElementSibling : null;
	const rows = () => list()?.querySelectorAll('.fw-history-session') ?? [];
	const batch = () => [...document.querySelectorAll('button')].find(button => button.textContent.trim() === '批量选择会话');
	const expand = () => list()?.querySelector('button[title^="展开全部"], button[title^="只显示最近"]');
	const selection = () => list()?.querySelector('.fw-session-select');
	await wait(() => rows().length === 3, '默认应只显示 3 条历史会话');
	if (selection() || batch()) throw new Error('默认列表仍为批量选择保留了入口或空行');
	const first = rows()[0];
	const title = first.querySelector('.fw-session-title');
	if (!title.title.includes('100 条') || !title.getAttribute('aria-description').includes('100 条') || title.textContent.includes('100 条') || first.getBoundingClientRect().height > 30) throw new Error('历史会话不是带提示的单行');
	expand().click();
	await wait(() => rows().length === 5 && expand()?.getAttribute('aria-expanded') === 'true', '不能展开全部历史会话');
	expand().click();
	await wait(() => rows().length === 3, '不能收起历史会话');
	const disclosure = project.querySelector('button[title="折叠会话"]');
	disclosure.click();
	await wait(() => !list(), '项目没有折叠');
	more.focus(); more.click();
	await wait(batch, '更多操作没有批量选择');
	document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	await wait(() => !batch() && document.activeElement === more, '按 Esc 后项目菜单未归还焦点');
	more.click(); (await wait(batch, '无法重新打开更多操作')).click();
	await wait(() => selection() && rows().length === 5, '从折叠项目进入批量选择时没有展开');
	const checkbox = rows()[0].querySelector('input[type="checkbox"]');
	checkbox.click();
	(await wait(() => [...selection().querySelectorAll('button')].find(b => b.textContent.trim() === '删除所选 (1)' && !b.disabled), '未选中历史会话')).click();
	await wait(() => deletes.length === 1, '批量删除未调用原有操作');
	if (JSON.stringify(deletes[0]) !== JSON.stringify([id, ['archived-0'], []])) throw new Error('批量删除选择了错误的会话');
	const cancel = await wait(() => [...selection().querySelectorAll('button')].find(b => b.textContent.trim() === '取消' && !b.disabled), '取消按钮未恢复');
	cancel.click();
	await wait(() => !selection() && rows().length === 3 && document.activeElement === more, '取消后未恢复紧凑模式或键盘焦点');
	more.blur();
	const openRow = list().querySelector('.fw-open-session[data-active="true"]');
	const activeHandle = store.getState().handleId;
	for (const [kind, row, target, label] of [['open', openRow, activeHandle, '当前会话新标题'], ['history', rows()[0], 'archived-0', '历史会话新标题']]) {
		row.querySelector('button[title="会话操作"]').click();
		(await wait(() => [...document.querySelectorAll('.fw-float button')].find(button => button.textContent.trim() === '重命名'), '会话菜单缺少重命名')).click();
		const input = await wait(() => document.querySelector('[role="dialog"] input'), '没有打开重命名对话框');
		if (!input.value) throw new Error('重命名对话框没有带入原标题');
		input.value = label;
		input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
		await wait(() => !document.querySelector('[role="dialog"] input'), '重命名对话框没有关闭');
		if (JSON.stringify(renames.at(-1)) !== JSON.stringify([kind, id, target, label])) throw new Error('重命名发送到错误会话');
	}
})()`;
