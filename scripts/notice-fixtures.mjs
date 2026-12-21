export const noticeCenterRegression = `(async () => {
	const store = window.__floworkStore;
	const wait = async (check, message) => {
		for (let i = 0; i < 100; i++) {
			const value = check();
			if (value) return value;
			await new Promise(resolve => setTimeout(resolve, 40));
		}
		throw new Error(message);
	};
	store.getState().pushNotice('warning', '测试警告消息');
	store.getState().pushNotice('error', '测试错误消息');
	const badge = await wait(() => document.querySelector('.fw-notice-badge'), '消息中心未显示未读角标');
	if (badge.textContent !== '2') throw new Error('未读角标数量不正确');
	document.querySelector('.fw-notice-trigger').click();
	const dialog = await wait(() => document.querySelector('[role="dialog"][aria-labelledby]')?.textContent.includes('消息中心') && [...document.querySelectorAll('[role="dialog"]')].find(node => node.textContent.includes('消息中心')), '消息中心对话框未打开');
	if (dialog.querySelectorAll('.fw-notice-item').length !== 2) throw new Error('消息中心未显示历史消息');
	const errorTab = [...dialog.querySelectorAll('button')].find(button => button.textContent.trim() === '错误');
	errorTab.click();
	await wait(() => dialog.querySelectorAll('.fw-notice-item').length === 1 && dialog.querySelector('.fw-notice-item').textContent.includes('测试错误'), '错误筛选不正确');
	dialog.querySelector('.fw-notice-remove').click();
	await wait(() => [...dialog.querySelectorAll('.fw-notice-item')].length === 0, '删除消息记录失败');
	[...dialog.querySelectorAll('button')].find(button => button.textContent.trim() === '关闭').click();
	await wait(() => !document.body.textContent.includes('消息中心') || !document.querySelector('[role="dialog"]'), '消息中心未关闭');
	if (store.getState().noticeHistory.length !== 1) throw new Error('删除后历史记录数量不正确');
	if (JSON.parse(localStorage.getItem('flowork.noticeHistory') || '[]').length !== 1) throw new Error('消息历史未持久化');
	store.getState().pushNotice('info', '新的提示消息');
	const nextBadge = await wait(() => document.querySelector('.fw-notice-badge'), '新消息未产生未读角标');
	if (nextBadge.textContent !== '1') throw new Error('新消息未读数量不正确');
})()`;
