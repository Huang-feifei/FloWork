import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=";

function previewImage(tint) {
	const width = 48, height = 32;
	const chunk = (type, data) => {
		const input = Buffer.concat([Buffer.from(type), data]);
		let crc = 0xffffffff;
		for (const byte of input) {
			crc ^= byte;
			for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
		}
		const buffer = Buffer.alloc(input.length + 8);
		buffer.writeUInt32BE(data.length);
		input.copy(buffer, 4);
		buffer.writeUInt32BE((~crc) >>> 0, input.length + 4);
		return buffer;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 2;
	const stride = width * 3 + 1;
	const pixels = Buffer.alloc(stride * height);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const offset = y * stride + 1 + x * 3;
			const ridge = 13 + 4 * Math.sin(x / 8) + 3 * Math.cos(x / 5);
			const light = y > ridge + 3 ? 22 + y : y > ridge ? 53 + 2 * y : 126 + 2 * y;
			pixels[offset] = light + tint;
			pixels[offset + 1] = light + 16;
			pixels[offset + 2] = light + 24 - tint / 2;
		}
	}
	return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

const previews = [previewImage(2), previewImage(28)];
const models = [
	{ key: "fixture/fixed", provider: "fixture", id: "fixed", name: "固定尺寸 · 文生图", sizes: ["1024x1024"], edits: false },
	{ key: "fixture/multi", provider: "fixture", id: "multi", name: "多尺寸 · 支持参考图", sizes: ["512x512", "1536x1024", "1024x1536"], edits: true },
];
const prompt = "雾中的山脊，宽幅构图";
const results = models.map((model, index) => ({
	id: `studio-regression-${index}.png`, prompt, model: model.key, size: model.sizes[index], quality: "standard",
	bytes: previews[index].length, createdAt: 1700000000000 + index, edited: index === 1,
}));

const supplements = results.map((item, i) => ({ ...results[1], id: `studio-supplement-${i}.png`, bytes: item.bytes }));

/** 只在截图进程使用的临时代理目录内写缓存；UI 通过真实只读 IPC 加载这些图片。 */
export function seedImageStudioCache(agentDir, includeSupplements = false) {
	const cache = join(agentDir, "images");
	mkdirSync(cache, { recursive: true });
	const items = includeSupplements ? [...results, ...supplements] : results;
	for (const [index, result] of items.entries()) writeFileSync(join(cache, result.id), previews[index % previews.length]);
	writeFileSync(join(cache, "index.json"), JSON.stringify({ version: 1, items }));
}

/** 这个函数会被序列化到隔离的 Electron 渲染进程，不能引用外部变量。 */
async function verifyImageStudio({ models, prompt, png, results, previews, supplements }) {
	const store = window.__floworkStore;
	const previous = store.getState();
	const calls = [];
	let request;
	const check = (condition, message) => { if (!condition) throw new Error(message); };
	const pause = () => new Promise(resolve => setTimeout(resolve, 40));
	const waitFor = async (test, message) => {
		for (let attempt = 0; attempt < 125; attempt++) {
			const result = test();
			if (result) return result;
			await pause();
		}
		throw new Error(message);
	};
	const main = () => document.querySelector('main[data-view="imagegen"]');
	const find = selector => main()?.querySelector(selector);
	const name = node => node.getAttribute("aria-label") || [...(node.labels ?? [])].map(label => label.textContent.trim()).join(" ") || node.textContent.trim();
	const editor = () => [...(main()?.querySelectorAll("textarea") ?? [])].find(node => name(node) === "提示词");
	const submit = () => find('button[type="submit"]');
	const stage = () => find("[data-image-stage]");
	const waitState = state => waitFor(() => stage()?.dataset.state === state, `画布未进入预期状态：${state}`);
	const buttonNamed = (label, scope = document) => [...scope.querySelectorAll("button")].find(button => name(button) === label);
	const addReference = () => find('button[aria-label="添加参考图"], button[aria-label="更换参考图"]');
	const dropzone = () => find(".fw-studio-reference");
	const dispatchDrag = (type, dataTransfer, target = dropzone()) => target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
	const referenceFiles = (...names) => {
		const transfer = new DataTransfer();
		for (const filename of names) transfer.items.add(new File([Uint8Array.from(atob(png), char => char.charCodeAt(0))], filename, { type: filename.endsWith(".png") ? "image/png" : "text/plain" }));
		return transfer;
	};
	const unavailable = button => !button || button.matches(":disabled") || button.getAttribute("aria-disabled") === "true";
	const sizeInput = () => find('#fw-image-size');
	const enterSize = value => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(sizeInput(), value);
		sizeInput().dispatchEvent(new Event("input", { bubbles: true }));
	};
	const sizeButtons = () => [...main().querySelectorAll("button[data-image-size]")];
	const quickSizes = ["", "1024x1024", "1536x1024", "1024x1536"];
	const choice = () => find('select[aria-label="图片模型"]');
	const hasSizeOptions = () => [...main().querySelectorAll("select option")].some(option => models.some(model => model.sizes.includes(option.value)));
	const stageImages = () => [...(stage()?.querySelectorAll("img") ?? [])];
	const setText = text => {
		const area = editor();
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(area, text);
		area.dispatchEvent(new Event("input", { bubbles: true }));
	};
	const setModel = async model => {
		const select = choice();
		select.value = model.key;
		select.dispatchEvent(new Event("change", { bubbles: true }));
		await waitFor(() => choice()?.value === model.key, `切换模型失败：${model.name}`);
	};
	const resolveCall = (error, result) => {
		check(request, "没有可完成的测试请求");
		const finish = request;
		request = undefined;
		if (error) finish.reject(error);
		else {
			const stored = store.getState().images.filter(item => item.id !== result.id);
			store.setState({ images: [result, ...stored] });
			finish.resolve([result]);
		}
	};
	const begin = async (model, size, reference, hasPrevious = false, count = 1) => {
		const before = calls.length;
		check(!unavailable(submit()), "填写提示词后仍无法生成");
		submit().click();
		await waitState("generating");
		check(calls.length === before + 1, "没有且仅有一次生成请求");
		const payload = calls.at(-1);
		check(payload.model === model.key && payload.size === size && payload.prompt.trim() === prompt && payload.count === 1, "未使用所选参数发出单张请求");
		if (count > 1) await waitFor(() => stage().textContent.includes(`正在生成第 1/${count} 张`), "未显示多图生成进度");
		if (reference) check(payload.reference?.mimeType === "image/png" && payload.reference?.dataBase64 === png, "生成请求缺少所选参考图");
		else check(!payload.reference, "不支持参考图的模型收到了参考图");
		check(editor().matches(":disabled") && unavailable(submit()), "生成期间未禁用输入或提交");
		if (hasPrevious) check(stageImages().length > 0, "再次生成时上次结果被清空");
	};
	const checkFailed = async () => {
		resolveCall(new Error("模拟生成失败：图片服务暂时不可用"));
		await waitState("error");
		check(editor().value.trim() === prompt && !editor().matches(":disabled"), "失败后未保留提示词或恢复编辑");
	};
	const checkReady = async index => {
		resolveCall(null, { ...results[index], size: calls.at(-1).size ?? "服务商默认" });
		await waitState("ready");
		await waitFor(() => stageImages().some(image => image.naturalWidth > 0 && image.currentSrc.endsWith(previews[index])), "成功后没有在画布显示本次生成的缓存图片");
	};

	store.setState({
		view: "imagegen", images: [], imageModels: models, imageBusy: false,
		loadImages: async () => { store.setState({ imageModels: models }); },
		generateImages: async input => {
			check(!request, "上一张尚未返回就开始请求下一张");
			calls.push(input);
			store.setState({ imageBusy: true });
			try { return await new Promise((resolve, reject) => { request = { resolve, reject }; }); }
			finally { store.setState({ imageBusy: false }); }
		},
	});
	try {
		await waitFor(() => find("h1")?.textContent.trim() === "图片生成" && editor() && submit() && choice(), "未加载生图工作台");
		await waitState("idle");
		const advanced = find('[aria-controls="fw-studio-advanced"]');
		check(advanced?.getAttribute("aria-expanded") === "false" && !sizeInput().getClientRects().length, "高级设置默认未折叠");
		check(!hasSizeOptions() && JSON.stringify(sizeButtons().map(button => button.dataset.imageSize)) === JSON.stringify(quickSizes), "常用尺寸快捷项缺失或重复");
		check(find('button[data-image-size="1024x1024"]').getAttribute("aria-pressed") === "true", "模型原有默认尺寸未保留");
		check(unavailable(addReference()), "文生图模型仍可添加参考图");
		check(!dispatchDrag("drop", referenceFiles("blocked.png")), "不支持参考图时未阻止拖放的默认行为");
		await pause();
		check(!find('img[alt="参考图预览"]'), "不支持参考图时仍接受拖入");
		check(unavailable(submit()), "空提示词仍可提交");
		submit().click();
		setText("   ");
		await pause();
		check(unavailable(submit()) && calls.length === 0, "纯空格提示词未禁止提交");

		await setModel(models[1]);
		await waitFor(() => sizeButtons().length === quickSizes.length + 1 && !unavailable(addReference()), "多尺寸选项或参考图入口未显示");
		check(!hasSizeOptions() && sizeInput(), "多预设旁未保留尺寸编辑框");
		check(find('button[data-image-size="512x512"][aria-pressed="true"]'), "自定义模型预设未显示或默认值被快捷尺寸覆盖");
		const preferred = sizeButtons().find(button => button.dataset.imageSize === "1536x1024");
		preferred.click();
		await waitFor(() => preferred.getAttribute("aria-pressed") === "true", "尺寸选中态未更新");
		const input = find('input[type="file"]');
		check(input?.accept.includes("image"), "没有接受图片的参考图输入");
		input.files = referenceFiles("reference.png").files;
		input.dispatchEvent(new Event("change", { bubbles: true }));
		await waitFor(() => find('img[alt="参考图预览"]') && dropzone().textContent.includes("reference.png"), "没有显示文件选择的参考图预览");
		dispatchDrag("drop", referenceFiles("notes.txt"));
		await waitFor(() => find('.fw-studio-form [role="alert"]')?.textContent.includes("12 MB"), "未拦截不支持的拖放格式");
		dispatchDrag("drop", referenceFiles("one.png", "two.png"));
		await waitFor(() => find('.fw-studio-form [role="alert"]')?.textContent.includes("一张"), "未拦截一次拖入多图");
		check(dropzone().textContent.includes("reference.png"), "无效的拖放清掉了已有参考图");
		const dropped = referenceFiles("dropped.png");
		dispatchDrag("dragenter", dropped);
		await waitFor(() => dropzone().dataset.dragging === "true", "拖放区域没有高亮反馈");
		check(!dispatchDrag("dragover", dropped) && !dispatchDrag("drop", dropped), "拖放未阻止默认行为");
		await waitFor(() => dropzone().textContent.includes("dropped.png") && dropzone().dataset.dragging === "false", "拖放未更新参考图或清除高亮");
		setText(prompt);
		await waitFor(() => !unavailable(submit()), "已填写的提示词未解锁提交");
		await begin(models[1], "1536x1024", true);
		await checkFailed();

		await setModel(models[0]);
		await waitFor(() => sizeInput()?.value === "1024x1024" && unavailable(addReference()), "切换模型后没有更新尺寸或能力");
		advanced.click();
		await waitFor(() => sizeInput().getClientRects().length && !sizeInput().readOnly, "展开后无法编辑自定义尺寸");
		enterSize("0x1080");
		await waitFor(() => sizeInput().getAttribute("aria-invalid") === "true" && unavailable(submit()), "非法尺寸未拦截");
		enterSize("1920 × 1080");
		await waitFor(() => !unavailable(submit()), "有效自定义尺寸未解锁生成");
		await begin(models[0], "1920x1080", false);
		await checkFailed();
		check(sizeInput().value === "1920 × 1080", "失败后没有保留自定义尺寸");
		find('button[data-image-size=""]').click();
		await waitFor(() => sizeInput().value === "" && find('button[data-image-size=""]').getAttribute("aria-pressed") === "true", "服务商默认快捷项没有清空尺寸");
		await begin(models[0], undefined, false);
		await checkReady(0);

		await setModel(models[1]);
		const selected = await waitFor(() => find('button[data-image-size="1536x1024"][aria-pressed="true"]'), "返回多尺寸模型后未恢复之前选择的尺寸");
		await begin(models[1], selected.dataset.imageSize, true, true);
		await checkFailed();
		check(stageImages().some(image => image.naturalWidth > 0), "失败后上次生成图片被清空");
		await begin(models[1], selected.dataset.imageSize, true, true);
		await checkReady(1);
		advanced.click();
		await waitFor(() => advanced.getAttribute("aria-expanded") === "false", "高级设置无法收起");
		check(advanced.textContent.includes("参考图默认质量"), "收起后没有显示当前质量");

		const inlineBounds = stageImages()[0].getBoundingClientRect();
		check(stage().getBoundingClientRect().height <= 400 && inlineBounds.height <= 380 && inlineBounds.width <= 640, "普通预览超过紧凑尺寸");
		check(getComputedStyle(stageImages()[0]).objectFit === "contain", "缩小后的普通预览没有保持图片比例");
		const fullscreen = buttonNamed("全屏预览", main());
		fullscreen.focus();
		fullscreen.click();
		const previewDialog = await waitFor(() => find("dialog:modal"), "未打开全屏预览");
		const previewBounds = previewDialog.getBoundingClientRect();
		check(Math.abs(previewBounds.height - innerHeight) < 2 && Math.abs(previewBounds.width - innerWidth) < 2, "全屏预览没有覆盖窗口");
		const fullscreenImage = previewDialog.querySelector("img");
		check(fullscreenImage.src.endsWith(previews[1]), "全屏预览没有使用当前图片");
		check(fullscreenImage.getBoundingClientRect().height > inlineBounds.height, "全屏预览被普通预览的高度限制");
		buttonNamed("关闭预览", previewDialog).click();
		await waitFor(() => !previewDialog.open && document.activeElement === fullscreen, "关闭预览后未恢复焦点");
		find('[aria-label="全屏预览图片"]').click();
		await waitFor(() => previewDialog.open, "点击画布图片未打开预览");
		buttonNamed("关闭预览", previewDialog).click();

		let copied;
		const clipboard = navigator.clipboard;
		Object.defineProperty(clipboard, "writeText", { configurable: true, value: async text => { copied = text; } });
		try {
			buttonNamed("复制提示词", main()).click();
			await waitFor(() => copied === prompt, "复制提示词未写入原文");
		} finally { delete clipboard.writeText; }

		const draft = "尚未完成的新草稿";
		setText(draft);
		await waitFor(() => editor().value === draft, "未设置测试草稿");
		const beforeReuse = calls.length;
		buttonNamed("复用提示词", main()).click();
		await waitFor(() => buttonNamed("替换提示词"), "复用提示词会无确认地覆盖草稿");
		buttonNamed("取消").click();
		await waitFor(() => !buttonNamed("替换提示词"), "取消后确认框未关闭");
		check(editor().value === draft, "取消后草稿丢失");
		buttonNamed("复用提示词", main()).click();
		(await waitFor(() => buttonNamed("替换提示词"), "未重新显示替换确认")).click();
		await waitFor(() => editor().value === prompt && document.activeElement === editor(), "复用提示词后未填回编辑器并聚焦");
		check(choice().value === models[1].key && sizeInput().value === selected.dataset.imageSize && dropzone().textContent.includes("dropped.png") && calls.length === beforeReuse, "复用提示词更改了其他设置或自动发起生成");
		buttonNamed("复用提示词", main()).click();
		check(!buttonNamed("替换提示词"), "复用相同文本不应要求确认");

		const sidebarOpen = store.getState().sidebarOpen;
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true }));
		check(store.getState().sidebarOpen === sidebarOpen, "生图页快捷键不应改变其他页面的左栏偏好");
		store.getState().setView("gallery");
		await waitFor(() => document.querySelector('main[data-view="gallery"]'), "未能切换到图片库");
		store.getState().setView("imagegen");
		await waitState("ready");
		check(editor().value === prompt && find('img[alt="参考图预览"]'), "切回生图页后草稿或参考图丢失");

		const summary = () => find('.fw-studio-shortfall [role="status"]')?.textContent;
		const supplementButton = count => buttonNamed(`补生成 ${count} 张`, main());
		const batchCount = () => [...(find(".fw-studio-filmstrip")?.children ?? [])].find(group => group.textContent.startsWith("本次结果"))?.querySelectorAll("button").length ?? 0;
		const waitForImageRequest = async (total, originalInput) => {
			await waitFor(() => calls.length === total && request, "未按顺序请求下一张图");
			check(JSON.stringify(calls.at(-1)) === JSON.stringify(originalInput), "每张图未沿用同一批的参数或一次请求了多张");
		};

		buttonNamed("2 张", main()).click();
		await waitFor(() => name(submit()) === "生成 2 张", "未选中 2 张");
		await begin(models[1], selected.dataset.imageSize, true, true, 2);
		const afterFirst = calls.length;
		const twoInput = calls.at(-1);
		resolveCall(null, supplements[0]);
		await waitForImageRequest(afterFirst + 1, twoInput);
		await waitFor(() => batchCount() === 1 && stage().textContent.includes("正在生成第 2/2 张") && unavailable(submit()), "未在第二张生成中展示进度或第一张结果");
		resolveCall(null, supplements[1]);
		await waitState("ready");
		await waitFor(() => batchCount() === 2 && !summary(), "点击一次未得到两张结果");
		check(calls.length === afterFirst + 1, "生成两张后仍发送额外请求");

		buttonNamed("4 张", main()).click();
		await waitFor(() => name(submit()) === "生成 4 张", "未选中 4 张");
		await begin(models[1], selected.dataset.imageSize, true, true, 4);
		const originalInput = calls.at(-1);
		const afterBatchStart = calls.length;
		resolveCall(null, { ...results[0], model: originalInput.model, size: originalInput.size, edited: true });
		await waitForImageRequest(afterBatchStart + 1, originalInput);
		resolveCall(new Error("模拟第二张失败"));
		await waitState("ready");
		await waitFor(() => summary()?.includes("计划 4 张，已收到 1 张") && supplementButton(3) && batchCount() === 1 && find('.fw-studio-shortfall [role="alert"]')?.textContent.includes("第 2 张未完成"), "某张失败后没有保留成功结果或显示补图入口");
		const beforeSupplement = calls.length;
		check(beforeSupplement === afterBatchStart + 1, "遇到失败仍继续请求");

		// 改动表单后补图，仍必须用上一批的参数，每次请求一张。
		setText(draft);
		await setModel(models[0]);
		buttonNamed("2 张", main()).click();
		const startSupplement = supplementButton(3);
		startSupplement.click();
		startSupplement.click();
		await waitForImageRequest(beforeSupplement + 1, originalInput);
		await waitState("generating");
		check(unavailable(submit()) && stage().textContent.includes("正在补生成第 2/4 张"), "补图期间没有显示剩余进度或仍可开始另一批");
		resolveCall(null, results[1]);
		await waitForImageRequest(beforeSupplement + 2, originalInput);
		resolveCall(new Error("模拟补图失败"));
		await waitFor(() => summary()?.includes("已收到 2 张") && supplementButton(2) && batchCount() === 2 && find('.fw-studio-shortfall [role="alert"]')?.textContent.includes("模拟补图失败"), "补图失败后未保留已成功的图、提示原因或更新缺少张数");
		check(calls.length === beforeSupplement + 2, "补图失败后仍继续调用服务商");
		supplementButton(2).click();
		await waitForImageRequest(beforeSupplement + 3, originalInput);
		resolveCall(null, supplements[0]);
		await waitForImageRequest(beforeSupplement + 4, originalInput);
		resolveCall(null, supplements[1]);
		await waitFor(() => !summary() && batchCount() === 4 && stage().dataset.state === "ready", "补图完成后未合并本批结果或清除少图提示");
		check(editor().value === draft && choice().value === models[0].key, "补图不应覆盖当前表单");
		setText(prompt);
		await setModel(models[1]);

		const studio = find(".fw-image-studio");
		studio.style.width = "680px";
		try {
			const form = find(".fw-studio-form").getBoundingClientRect();
			const canvas = stage().getBoundingClientRect();
			check(form.bottom <= canvas.top && Math.abs(form.width - studio.clientWidth) < 24, "窄布局的参数栏与画布未纵向排列");
		} finally { studio.style.removeProperty("width"); }
	} finally {
		if (request) resolveCall(new Error("生图测试收尾"));
		store.setState({ generateImages: previous.generateImages, loadImages: previous.loadImages, imageBusy: false });
	}
}

export const imageStudioRegression = `(${verifyImageStudio})(${JSON.stringify({ models, prompt, png: PNG, results, supplements, previews: previews.map(image => image.toString("base64")) })})`;
