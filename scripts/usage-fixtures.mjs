/** 隔离桌面验收：会话用量浮层、面积图/明细切换、关闭与切换会话跟随。 */
export const usageRegression = `(async () => {
	const store = window.__floworkStore;
	const wait = async (check, message) => {
		const deadline = Date.now() + 8000;
		while (Date.now() < deadline) {
			const result = check();
			if (result) return result;
			await new Promise(resolve => setTimeout(resolve, 40));
		}
		throw new Error(message);
	};
	const trigger = () => document.querySelector('.fw-usage-trigger');
	const popup = () => document.querySelector('#fw-usage-popover');
	const card = () => popup()?.querySelector('.fw-usage-card');
	const label = (root, text) => [...root.querySelectorAll('button')].find(button => button.textContent.trim() === text);
	const open = async () => {
		(await wait(trigger, '状态栏缺少会话用量入口')).click();
		await wait(() => card(), '点击用量入口未打开会话用量卡');
	};
	await wait(() => trigger() && trigger().textContent.includes('↑') && trigger().textContent.includes('ctx'), '状态栏没有显示当前会话用量摘要');
	if (!trigger().textContent.includes('↑25k') || !trigger().textContent.includes('↓600')) throw new Error('状态栏累计输入输出与示例数据不符');
	await open();
	const box = popup().getBoundingClientRect();
	const buttonBox = trigger().getBoundingClientRect();
	if (box.left < -1 || box.right > innerWidth + 1 || box.top < 0 || box.bottom > innerHeight + 1) throw new Error('用量浮层超出窗口');
	if (box.bottom > buttonBox.top + 1) throw new Error('用量浮层没有在状态栏上方展开');
	if (!card().textContent.includes('会话用量') || !card().textContent.includes('已用上下文') || !card().textContent.includes('7.1k') || !card().textContent.includes('128k')) throw new Error('用量卡缺少上下文占用或容量');
	if (!card().textContent.includes('缓存命中率') || !card().textContent.includes('当前分支累计')) throw new Error('用量卡缺少缓存或累计区域');
	const tiles = card().querySelectorAll('.fw-usage-tile');
	if (tiles.length !== 3 || ![...tiles].some(tile => tile.dataset.part === 'remaining' && tile.textContent.includes('120,920'))) throw new Error('面积图没有按最近请求/容量绘制');
	if (!card().querySelector('.fw-usage-legend')?.textContent.includes('未缓存输入')) throw new Error('面积图图例缺少未缓存输入');
	label(card(), '明细').click();
	await wait(() => card().querySelector('.fw-usage-breakdown')?.textContent.includes('输出'), '明细切换未显示构成列表');
	window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	await wait(() => !popup() && document.activeElement === trigger(), 'Escape 未关闭浮层或焦点未回到入口');
	await open();
	card().querySelector('.fw-usage-close').click();
	await wait(() => !popup() && document.activeElement === trigger(), '关闭按钮未收起浮层');
	await open();
	document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
	await wait(() => !popup(), '点击外部未收起浮层');
	await open();
	store.getState().activateSession('demo-handle-2');
	await wait(() => card()?.textContent.includes('侧边栏拖拽顺序') && card().textContent.includes('会话尚无可用的请求用量'), '切换会话后用量卡没有跟随新会话');
	if (!popup()) throw new Error('切换会话时用量卡被误关闭');
	store.getState().activateSession('demo-handle');
	await wait(() => card()?.textContent.includes('7.1k') && card().querySelectorAll('.fw-usage-tile').length === 3, '切回原会话后用量图没有恢复');
})()`;
