/** 在隔离桌面窗口验证会话排版与执行摘要；所有消息均为固定或模拟数据。 */
async function verifyConversationLayout() {
	const store = window.__floworkStore;
	const old = store.getState();
	const check = (condition, message) => { if (!condition) throw new Error(message); };
	const pause = () => new Promise(resolve => setTimeout(resolve, 40));
	const waitFor = async (predicate, message) => {
		for (let i = 0; i < 100; i++) { const value = predicate(); if (value) return value; await pause(); }
		throw new Error(message);
	};
	const transcript = () => document.querySelector('.fw-transcript');
	const process = () => transcript()?.querySelector('.fw-chat-process-toggle');
	const root = document.getElementById('root');
	store.setState({ foldProcess: true });
	try {
		await waitFor(() => process()?.getAttribute('aria-expanded') === 'false', '执行过程默认未收起');
		const turn = transcript().querySelector('.fw-transcript-turn');
		const user = turn.querySelector('.fw-chat-request');
		const answer = turn.querySelector('.fw-transcript-answer');
		check(user && answer && document.querySelector('.fw-composer'), '会话正文或输入框未出现');
		const line = turn.getBoundingClientRect();
		const bubble = user.getBoundingClientRect();
		check(Math.abs(bubble.right - line.right) < 2 && bubble.width < line.width, '用户气泡未靠右或占满一行');
		check(Math.abs(answer.getBoundingClientRect().left - line.left) < 2, '助手正文未左对齐');
		check(!transcript().querySelector('.fw-chat-process-details'), '收起摘要仍挂载完整过程');
		process().click();
		await waitFor(() => process().getAttribute('aria-expanded') === 'true' && transcript().querySelector('.fw-chat-process-details'), '无法展开执行过程');
		process().click();
		await waitFor(() => !transcript().querySelector('.fw-chat-process-details'), '无法收起执行过程');
		const changes = transcript().querySelector('.fw-chat-file-changes');
		check(changes && !changes.open, '文件改动列表默认未收起');
		changes.querySelector('summary').click();
		check(changes.open && changes.querySelector('button')?.getClientRects().length > 0, '本轮文件改动不能展开');
		changes.querySelector('summary').click();
		transcript().querySelector('.fw-chat-process-side').click();
		await waitFor(() => document.querySelector('#conversation-tools .fw-inspector-trigger')?.dataset.panel === 'execution', '执行摘要无法打开右侧执行树');
		store.getState().setRightPanel(old.rightPanel);

		const timestamp = Date.now();
		const userMessage = { role: 'user', entryId: 'layout-user', timestamp, content: [{ type: 'text', text: '查看进度：' + 'LongText'.repeat(48) }] };
		const assistant = { role: 'assistant', entryId: 'layout-tool', timestamp, stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'layout-test-tool', name: 'read', arguments: { path: 'test.ts' } }] };
		store.setState({ messages: [...old.messages, userMessage, assistant], isRunning: true, toolRuns: { ...old.toolRuns, 'layout-test-tool': { toolName: 'read', status: 'running' } } });
		const liveTurn = () => transcript()?.querySelector('[data-entry-id="layout-user"]');
		await waitFor(() => liveTurn()?.querySelector('.fw-chat-process-toggle')?.textContent.includes('运行中'), '收起状态没有显示运行中');
		root.style.width = '1024px'; root.style.height = '720px';
		await pause();
		const bounds = liveTurn().getBoundingClientRect();
		const longBubble = liveTurn().querySelector('.fw-chat-request');
		check(longBubble.getBoundingClientRect().left >= bounds.left - 1 && longBubble.scrollWidth <= longBubble.clientWidth + 1, '窄会话区的长消息溢出');
		const before = { role: 'assistant', entryId: 'layout-progress-text', timestamp, stopReason: 'stop', content: [{ type: 'text', text: '已读取文件。' }] };
		const error = { role: 'assistant', entryId: 'layout-error', timestamp, stopReason: 'error', errorMessage: '模拟请求失败', content: [] };
		store.setState({ messages: [...old.messages, userMessage, assistant, before, error], isRunning: false, toolRuns: { ...old.toolRuns, 'layout-test-tool': { toolName: 'read', status: 'error' } } });
		await waitFor(() => liveTurn()?.querySelector('.fw-chat-outcome')?.textContent.includes('模拟请求失败') && liveTurn()?.querySelector('.fw-chat-process-toggle')?.textContent.includes('1 步失败'), '正文后无文本的失败消息或工具失败摘要被隐藏');
	} finally {
		root.style.removeProperty('width'); root.style.removeProperty('height');
		store.setState({ messages: old.messages, toolRuns: old.toolRuns, isRunning: old.isRunning });
		store.getState().setRightPanel(old.rightPanel);
		document.querySelector('.fw-session-scroll')?.scrollTo(0, 0);
	}
}

export const conversationLayoutRegression = `(${verifyConversationLayout})()`;
