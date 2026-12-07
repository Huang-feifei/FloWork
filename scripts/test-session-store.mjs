/** 真实 Zustand store 的延迟响应回归；仅替换桌面桥与展示层副作用，不启动模型。 */
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
mkdirSync(join(root, "out"), { recursive: true });
const work = mkdtempSync(join(root, "out/test-store-"));
const requests = [];
const confirmations = [];
globalThis.__storeConfirm = async (options) => { confirmations.push(options); return true; };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.window = { floworkTransport: {
	request: async (method, params) => {
		if (method === "projects.touch") return JSON.stringify({ projects: [], groups: [] });
		return new Promise((resolve, reject) => requests.push({ method, params, resolve: (data) => resolve(JSON.stringify(data)), reject }));
	},
	onPush: () => () => {},
} };
try {
	const bundle = join(work, "store.mjs");
	await build({
		stdin: { contents: 'export { useApp } from "./src/renderer/src/store.ts"; export { useDesignWorkspace } from "./src/renderer/src/lib/design-selection.ts"; export { emptySlice, pickSlice, reduceEvent } from "./src/renderer/src/session-slice.ts";', resolveDir: root },
		bundle: true, platform: "node", format: "esm", packages: "external", outfile: bundle, logLevel: "silent",
		tsconfig: join(root, "tsconfig.renderer.json"), define: { "import.meta.env.DEV": "false" },
		plugins: [{ name: "ui-effects", setup(b) {
			const stubs = {
				"./components/ConfirmDialog": 'export const askConfirm = (options) => globalThis.__storeConfirm(options);',
				"./components/terminal/terminal-disposer": 'export const disposeTerminal = () => {};',
				"./theme": 'export const storedTheme=()=>"system", resolveTheme=()=>"dark", applyTheme=()=>{}, storeTheme=()=>{}, syncDesktopTheme=()=>{}, watchSystemTheme=()=>{};',
				"./appearance": 'export const storedAppearance=()=>({bgImage:""}), applyAppearance=()=>{}, normalizeAppearance=x=>x, storeAppearance=()=>{};',
				"./background-image": 'export const loadStoredImage=async()=>null, saveStoredImage=async()=>{};',
			};
			b.onResolve({ filter: /^\.\// }, (a) => a.importer.endsWith("store.ts") && stubs[a.path] ? { path: a.path, namespace: "stub" } : undefined);
			b.onLoad({ filter: /.*/, namespace: "stub" }, (a) => ({ contents: stubs[a.path] }));
		} }],
	});
	const { useApp: store, useDesignWorkspace, emptySlice, pickSlice, reduceEvent } = await import(pathToFileURL(bundle).href);
	const state = (id) => ({ sessionId: id, sessionFile: `/${id}.jsonl`, cwd: "/project", thinkingLevel: "off" });
	const setup = () => {
		requests.length = 0;
		confirmations.length = 0;
		globalThis.__storeConfirm = async (options) => { confirmations.push(options); return true; };
		store.setState({ ...emptySlice("/project"), handleId: "A", state: state("a"), activeProjectId: "p", railVisible: false,
			background: { B: { ...emptySlice("/project"), handleId: "B", state: state("b") } },
			projectHandles: { p: ["A", "B"] }, projectActive: { p: "A" }, draft: { text: "", seq: 0 },
			projectSessions: { p: [] }, sessionOperations: {}, notices: [],
			projects: { projects: [{ id: "p", path: "/project" }], groups: [] },
		});
	};
	const switchToB = () => {
		const s = store.getState();
		store.setState({ ...s.background.B, background: { A: pickSlice(s) } });
	};
	const take = (type) => {
		const request = requests.find((r) => r.params?.command?.type === type || r.params?.type === type);
		assert.ok(request, `发出了 ${type} 请求`);
		requests.splice(requests.indexOf(request), 1);
		return request;
	};
	setup();
	useDesignWorkspace.getState().select("p", "已有设计.vetd", "home");
	const skill = store.getState().sendPrompt("/skill:flowork-ui-design\n新建一个产品控制台");
	const skillRequest = take("prompt");
	assert.equal(store.getState().rightPanel, "design", "发送技能指令自动打开右侧设计面板");
	assert.match(skillRequest.params.command.message, /^\/skill:flowork-ui-design 新建一个产品控制台/);
	assert.match(skillRequest.params.command.message, /已有设计\.vetd/);
	skillRequest.resolve({ disposition: "accepted" });
	await skill;
	const currentVersion = store.getState().filesVersion;
	store.getState().applyPush({ type: "session_event", handleId: "A", event: { type: "tool_execution_end", toolCallId: "create-design", toolName: "flowork_design_create", isError: false,
		result: { content: [], details: { name: "新建稿件.vetd", frameId: "home" } } } });
	assert.deepEqual(useDesignWorkspace.getState().selected.p, { name: "新建稿件.vetd", frameId: "home" });
	assert.equal(store.getState().filesVersion, currentVersion + 1);
	store.setState({ projects: { projects: [{ id: "p", path: "/project", hostId: "remote" }], groups: [] }, rightPanel: "files" });
	await store.getState().sendPrompt("/skill:flowork-ui-design 新建界面");
	assert.equal(requests.length, 0, "远程会话不发送本地设计技能");
	assert.equal(store.getState().rightPanel, "files");
	for (const [action, command, result] of [
		[() => store.getState().setModel({ provider: "test", id: "m" }), "set_model", { ...state("a"), model: { id: "m" } }],
		[() => store.getState().setThinkingLevel("high"), "set_thinking_level", { ...state("a"), thinkingLevel: "high" }],
		[() => store.getState().setWorkMode("plan"), "set_work_mode", { ...state("a"), workMode: "plan" }],
	]) {
		setup();
		const pending = action();
		const req = take(command);
		switchToB(); req.resolve(result); await pending;
		assert.equal(store.getState().state.sessionId, "b");
		assert.deepEqual(store.getState().background.A.state, result);
	}
	setup();
	const tree = store.getState().loadTree(); const req = take("get_tree"); switchToB();
	req.resolve({ tree: [{ id: "root-a", parentId: null, children: [] }], leafId: "root-a" }); await tree;
	assert.equal(store.getState().leafId, null);
	assert.equal(store.getState().background.A.leafId, "root-a");
	setup();
	const old = store.getState().loadTree(); const oldReq = take("get_tree");
	const recent = store.getState().loadTree(); const recentReq = take("get_tree");
	recentReq.resolve({ tree: [], leafId: "new" }); await recent;
	oldReq.resolve({ tree: [], leafId: "old" }); await old;
	assert.equal(store.getState().leafId, "new", "晚到的旧树不能覆盖新树");
	for (const closed of [false, true]) {
		setup(); const pending = store.getState().setThinkingLevel("high"); const request = take("set_thinking_level"); switchToB();
		store.setState({ background: closed ? {} : { A: { ...store.getState().background.A, state: state("replacement") } } });
		request.resolve(state("a")); await pending;
		assert.equal(store.getState().state.sessionId, "b");
		assert.equal(store.getState().background.A?.state.sessionId, closed ? undefined : "replacement");
	}
	setup();
	const dequeue = store.getState().dequeue(); const queued = take("clear_queue"); switchToB();
	queued.resolve({ steering: [{ text: "queued for A", images: [{ mimeType: "image/png", data: "abc" }] }], followUp: [] }); await dequeue;
	assert.equal(store.getState().draft.text, "");
	store.getState().activateSession("A");
	assert.equal(store.getState().draft.text, "queued for A", "切回原标签后恢复取回的消息，不丢失");
	assert.equal(store.getState().draft.images.length, 1);
	// 子代理标签跟随会话和轮次，不受普通工具更新影响；结算后仍能查看本轮结果。
	setup();
	const reduce = (event) => store.setState((s) => reduceEvent(s, event) ?? {});
	reduce({ type: "agent_start" });
	reduce({ type: "tool_execution_start", toolCallId: "read-a", toolName: "read", args: {} });
	assert.deepEqual(store.getState().subagentCallIds, []);
	const subagentStart = { type: "tool_execution_start", toolCallId: "sub-a", toolName: "subagent", args: {} };
	reduce(subagentStart);
	reduce(subagentStart);
	assert.deepEqual(store.getState().subagentCallIds, ["sub-a"]);
	switchToB();
	assert.deepEqual(store.getState().subagentCallIds, []);
	assert.deepEqual(store.getState().background.A.subagentCallIds, ["sub-a"]);
	store.getState().activateSession("A");
	reduce({ type: "tool_execution_end", toolCallId: "sub-a", toolName: "subagent", isError: false, result: { content: [] } });
	reduce({ type: "agent_settled", aborted: false });
	assert.deepEqual(store.getState().subagentCallIds, ["sub-a"]);
	reduce({ type: "agent_start" });
	assert.deepEqual(store.getState().subagentCallIds, []);
	assert.equal(store.getState().toolRuns["sub-a"].status, "done");

	// 批量删除：一次确认、路径去重、打开与历史会话统一处理。
	const tick = () => new Promise((resolve) => setImmediate(resolve));
	const takeMethod = (method) => {
		const request = requests.find((r) => r.method === method);
		assert.ok(request, `发出了 ${method} 请求`);
		requests.splice(requests.indexOf(request), 1);
		return request;
	};
	const summaries = (...ids) => ids.map((id) => ({ path: `/${id}.jsonl`, name: id, modified: Date.now(), messageCount: 1 }));
	await tick(); // 排空前面 activateSession 的 touch 副作用。
	setup();
	const renameOpen = store.getState().renameOpenSession("p", "A", "  更清楚的标题  ");
	const storedRename = takeMethod("sessions.rename");
	assert.deepEqual(storedRename.params, { cwd: "/project", path: "/a.jsonl", name: "更清楚的标题" });
	assert.equal(store.getState().sessionOperation("p", "/a.jsonl"), "rename");
	storedRename.resolve(null); await tick();
	take("list_sessions").resolve([]); await renameOpen;
	assert.equal(store.getState().sessionOperation("p", "/a.jsonl"), undefined);

	setup();
	store.setState({ state: { ...state("a"), sessionFile: undefined } });
	const renameDraft = store.getState().renameOpenSession("p", "A", " 草稿标题 ");
	const draftRename = take("set_session_name");
	assert.deepEqual(draftRename.params, { handleId: "A", command: { type: "set_session_name", name: "草稿标题" } });
	assert.equal(store.getState().sessionOperation("p", "draft:A"), "rename");
	await store.getState().renameOpenSession("p", "A", "重复提交");
	assert.equal(requests.length, 0);
	draftRename.resolve(null); await renameDraft;
	assert.equal(store.getState().sessionOperation("p", "draft:A"), undefined);
	await store.getState().renameOpenSession("p", "closed", "不可改名");
	assert.equal(requests.length, 0);

	setup();
	store.setState({ projectSessions: { p: summaries("a", "b", "history") } });
	const batch = store.getState().deleteSessions("p", ["/a.jsonl", "/history.jsonl", "/a.jsonl"]);
	await tick();
	assert.equal(confirmations.length, 1);
	assert.match(confirmations[0].message, /2 个会话/);
	assert.equal(store.getState().sessionOperation("p", "/a.jsonl"), "delete");
	assert.equal(store.getState().sessionOperation("p", "/history.jsonl"), "delete", "整批预先锁定");
	takeMethod("sessions.delete").resolve({}); await tick();
	assert.equal(store.getState().handleId, "B");
	assert.deepEqual(store.getState().projectSessions.p.map((s) => s.name), ["b", "history"]);
	takeMethod("sessions.delete").resolve({}); await tick();
	take("list_sessions").resolve(summaries("b")); await batch;
	assert.deepEqual(store.getState().sessionOperations, {});
	assert.deepEqual(store.getState().projectHandles.p, ["B"]);

	// 单条删除仍走同一确认与安全校验；失败继续后续项，保留失败记录。
	setup(); store.setState({ projectSessions: { p: summaries("bad", "good") } });
	const partial = store.getState().deleteSessions("p", ["/bad.jsonl", "/good.jsonl"]); await tick();
	takeMethod("sessions.delete").reject(new Error("permission denied")); await tick();
	const good = takeMethod("sessions.delete");
	assert.equal(good.params.path, "/good.jsonl"); good.resolve({}); await tick();
	take("list_sessions").resolve(summaries("bad")); await partial;
	assert.deepEqual(store.getState().sessionOperations, {});
	assert.deepEqual(store.getState().projectSessions.p.map((s) => s.name), ["bad"]);
	assert.ok(store.getState().notices.some((n) => n.text.includes("permission denied")));

	setup(); store.setState({ projectSessions: { p: summaries("history") } });
	const single = store.getState().deleteSession("p", "/history.jsonl"); await tick();
	assert.equal(confirmations.length, 1);
	assert.equal(confirmations[0].title, "删除会话");
	assert.match(confirmations[0].message, /history/);
	takeMethod("sessions.delete").resolve({}); await tick();
	take("list_sessions").resolve([]); await single;
	assert.deepEqual(store.getState().projectSessions.p, []);

	// 取消确认不能删除；确认期间变为运行中或等待交互也不能继续删除。
	setup(); globalThis.__storeConfirm = async () => false;
	await store.getState().deleteSession("p", "/a.jsonl");
	assert.equal(requests.length, 0);
	for (const change of [
		() => store.setState({ isRunning: true }),
		() => store.setState({ state: { ...state("a"), isStreaming: true } }),
		() => store.setState({ pendingApprovals: [{}] }),
		() => store.setState({ extDialogs: [{}] }),
		() => store.setState({ sessionOperations: { '["/project","/a.jsonl"]': "rename" } }),
	]) {
		setup(); let confirm;
		globalThis.__storeConfirm = () => new Promise((resolve) => { confirm = resolve; });
		const pending = store.getState().deleteSession("p", "/a.jsonl");
		change(); confirm(true); await pending;
		assert.equal(requests.length, 0, "二次核验阻止状态变化后的删除");
	}
	setup(); store.setState({ isRunning: true });
	await store.getState().deleteSession("p", "/a.jsonl");
	assert.equal(confirmations.length, 0, "运行中的会话不应弹出删除确认");

	// 等待前一条删除时，后续会话开始运行，应跳过而不是中断它。
	setup();
	const changed = store.getState().deleteSessions("p", ["/history.jsonl", "/b.jsonl"]); await tick();
	store.setState({ background: { B: { ...store.getState().background.B, isRunning: true } } });
	takeMethod("sessions.delete").resolve({}); await tick();
	assert.ok(!requests.some((r) => r.method === "sessions.delete"));
	take("list_sessions").resolve(summaries("b")); await changed;
	assert.ok(store.getState().projectHandles.p.includes("B"));
	assert.ok(store.getState().notices.some((n) => n.text.includes("未删除")));

	// 未保存的新会话只关闭，不调用删除记录接口；整批结束只补一个新会话。
	setup();
	store.setState({ state: null, background: { B: { ...emptySlice("/project"), handleId: "B" } } });
	const originalOpen = store.getState().openSessionIn;
	let opened = 0;
	store.setState({ openSessionIn: async () => { opened++; } });
	try {
		const drafts = store.getState().deleteSessions("p", [], ["A", "B", "A"]); await tick();
		assert.match(confirmations[0].message, /2 个会话/);
		const firstClose = takeMethod("session.close");
		assert.equal(firstClose.params.handleId, "A"); firstClose.resolve({}); await tick();
		const secondClose = takeMethod("session.close");
		assert.equal(secondClose.params.handleId, "B"); secondClose.resolve({}); await tick();
		assert.equal(opened, 0, "批次中途不补新会话");
		assert.ok(!requests.some((r) => r.method === "sessions.delete"));
		take("list_sessions").resolve([]); await drafts;
		assert.equal(opened, 1);
		assert.deepEqual(store.getState().sessionOperations, {});
	} finally {
		store.setState({ openSessionIn: originalOpen });
	}

	// 确认期间新会话落盘，必须重新选择，不能按旧草稿直接关闭。
	setup(); store.setState({ state: null });
	let confirmDraft;
	globalThis.__storeConfirm = () => new Promise((resolve) => { confirmDraft = resolve; });
	const savedDraft = store.getState().deleteSessions("p", [], ["A"]);
	store.setState({ state: state("saved") }); confirmDraft(true); await savedDraft;
	assert.equal(requests.length, 0);
	assert.ok(store.getState().projectHandles.p.includes("A"));
	// 图片已落盘但刷新失败：返回真实成功的图，不误报生成失败，不重发生成请求。
	setup();
	store.setState({ images: [{ id: "previous.png" }] });
	const createdImage = { id: "created.png" };
	const pendingImage = store.getState().generateImages({ prompt: "隔离测试", count: 1 });
	const generateRequest = requests.shift();
	assert.equal(generateRequest?.method, "images.generate");
	generateRequest.resolve([createdImage]);
	await new Promise(resolve => setImmediate(resolve));
	const listRequest = requests.shift();
	assert.equal(listRequest?.method, "images.list");
	listRequest.reject(new Error("模拟列表读取失败"));
	assert.deepEqual(await pendingImage, [createdImage]);
	assert.deepEqual(store.getState().images.map(({ id }) => id), ["created.png", "previous.png"]);
	assert.equal(store.getState().imageBusy, false);
	assert.equal(requests.length, 0);
	console.log("SESSION STORE REGRESSION OK（跨标签、延迟响应、批量/单条删除、取消、状态复核、失败保留、草稿关闭、图片刷新降级）");
} finally {
	rmSync(work, { recursive: true, force: true });
	delete globalThis.window;
	delete globalThis.localStorage;
	delete globalThis.__storeConfirm;
}
