/** 在隔离的 Electron 窗口注入示例任务；不启动子代理、不发送停止命令。 */
async function verifySubagentDock() {
	const store = window.__floworkStore;
	const previous = store.getState();
	const pause = () => new Promise(resolve => setTimeout(resolve, 35));
	const waitFor = async (predicate, message) => {
		for (let attempt = 0; attempt < 100; attempt++) {
			const result = predicate();
			if (result) return result;
			await pause();
		}
		throw new Error(message);
	};
	const check = (condition, message) => { if (!condition) throw new Error(message); };
	const dock = () => document.querySelector('.fw-subagent-dock');
	const chips = () => [...(dock()?.querySelectorAll('.fw-subagent-chip') ?? [])];
	const panel = () => dock()?.querySelector('.fw-subagent-dock-panel');
	const composer = () => document.querySelector('.fw-composer');
	const callId = 'subagent-dock-call';
	const results = ['reviewer', 'scout', 'reviewer'].map((agent, i) => ({
		taskId: `fixture-task-${i}`, agent, status: ['running', 'queued', 'done'][i], agentSource: 'user',
		task: `只读审查任务 ${i + 1}`, model: 'fixture/review-model', usage: {}, output: i === 2 ? '审查完成：无阻塞问题。' : '',
	}));
	const details = { mode: 'parallel', runId: 'fixture-subagent-dock', agentScope: 'user', projectAgentsDir: null, results };
	const partial = { content: [{ type: 'text', text: '并行子代理进行中' }], details };
	const call = { type: 'toolCall', id: callId, name: 'subagent', arguments: { tasks: results.map(({ agent, task }) => ({ agent, task })) } };
	const run = { toolName: 'subagent', status: 'running', args: call.arguments };
	const setRun = (next) => store.setState(s => ({ toolRuns: { ...s.toolRuns, [callId]: next } }));
	let abortCalls = 0;
	store.setState(s => ({
		isRunning: true, foldProcess: false, subagentCallIds: [callId], abort: async () => { abortCalls++; },
		messages: [...s.messages, { role: 'user', content: [{ type: 'text', text: '请并行开启三个子代理检查项目。' }], timestamp: Date.now() },
			{ role: 'assistant', content: [call], stopReason: 'toolUse', timestamp: Date.now() }],
		toolRuns: { ...s.toolRuns, [callId]: run },
	}));
	try {
		await waitFor(() => dock()?.textContent.includes('等待任务信息') && composer(), '工具开始时未显示标签栏');
		setRun({ ...run, partialResult: partial });
		await waitFor(() => chips().length === 3, '没有显示三个子代理标签');
		check(dock().getBoundingClientRect().bottom <= composer().getBoundingClientRect().top, '标签栏不在输入框上方');
		check(['#1 reviewer', '#2 scout', '#3 reviewer'].every((label, i) => chips()[i].textContent.includes(label)), '同名子代理未按任务区分');
		check(['运行中', '排队中', '完成'].every((label, i) => chips()[i].textContent.includes(label)), '标签状态与任务不一致');
		check(!document.querySelector('.fw-transcript [aria-label="子代理任务"]'), '会话记录仍自动展开子代理详情');
		chips()[0].focus();
		chips()[0].click();
		await waitFor(() => panel()?.textContent.includes('只读审查任务 1'), '点击标签未显示对应详情');
		check(!panel().textContent.includes('只读审查任务 2') && panel().textContent.includes('停止此任务') && panel().textContent.includes('停止全部子代理'), '详情不是单个任务或遗漏停止入口');
		const close = panel().querySelector('[aria-label="关闭子代理详情"]');
		close.focus();
		close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
		await waitFor(() => !panel() && document.activeElement === chips()[0], 'Esc 未关闭详情或恢复标签焦点');
		check(abortCalls === 0, 'Esc 关闭详情时误中断了主会话');

		const aborted = { ...results[0], status: 'stopped', aborted: true };
		const failed = { ...results[1], status: 'error', error: '模拟子任务失败' };
		setRun({ ...run, status: 'done', result: { ...partial, details: { ...details, results: [aborted, failed, results[2]] } } });
		store.setState({ isRunning: false });
		await waitFor(() => chips()[0]?.textContent.includes('已停止') && chips()[1]?.textContent.includes('失败'), '结束后标签没有更新或提前消失');
		chips()[1].click();
		await waitFor(() => panel()?.textContent.includes('模拟子任务失败'), '无法查看已结束任务的详情');
		check(!panel().textContent.includes('停止此任务') && !panel().textContent.includes('停止全部子代理'), '已结束任务仍能停止');
		composer().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
		await waitFor(() => !panel(), '点击输入框后详情未收起');
		store.setState({ subagentCallIds: [] });
		await waitFor(() => !dock(), '开启新一轮后仍显示旧标签');
		// 保留运行示例截图。
		setRun({ ...run, partialResult: partial });
		store.setState({ isRunning: true, subagentCallIds: [callId] });
		await waitFor(() => chips().length === 3, '未恢复截图状态');
	} finally { store.setState({ abort: previous.abort }); }
}

export const subagentDockRegression = `(${verifySubagentDock})()`;
