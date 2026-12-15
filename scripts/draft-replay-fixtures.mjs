/** 隔离桌面回归：一次性草稿不应在切换设置页、输入框重挂后再次填入。 */
export const draftReplayRegression = `(async () => {
	const store = window.__floworkStore;
	const wait = async (check, message) => {
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline) {
			const result = check();
			if (result) return result;
			await new Promise(resolve => setTimeout(resolve, 40));
		}
		throw new Error(message);
	};
	const input = () => document.querySelector('textarea[aria-label="输入任务"]');
	await wait(input, '输入框未加载');
	const oldPrompt = '请修改设计画框 "__OLD_DESIGN_DRAFT__"';
	store.getState().insertIntoPrompt(oldPrompt);
	await wait(() => input().value.includes(oldPrompt), '设计草稿没有填入输入框');
	const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
	setValue.call(input(), '当前新的输入');
	input().dispatchEvent(new Event('input', { bubbles: true }));
	await wait(() => input().value === '当前新的输入', '输入框未更新');
	store.getState().setView('settings');
	await wait(() => !input(), '没有离开会话页');
	store.getState().setView('chat');
	await wait(input, '没有回到会话页');
	await new Promise(resolve => setTimeout(resolve, 120));
	if (input().value.includes(oldPrompt)) throw new Error('切换设置后旧设计草稿重新出现在输入框');
})()`;
