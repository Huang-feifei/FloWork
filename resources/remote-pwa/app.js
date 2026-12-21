const TOKEN_KEY = "flowork.remote.token";
const E2E_KEY = ["flowork", "remote", "e2e"].join(".");
const ROOM_KEY = "flowork.remote.room";
const hashParams = new URLSearchParams(location.hash.startsWith("#") ? location.hash.slice(1) : "");
const initialParams = new URLSearchParams(location.search);
const initialRoom = hashParams.get("room") || initialParams.get("room") || "";
const initialPair = hashParams.get("pair") || initialParams.get("pair") || "";
if (initialRoom) sessionStorage.setItem(ROOM_KEY, initialRoom);
const ROOM = initialRoom || sessionStorage.getItem(ROOM_KEY) || "";
const cryptoApi = globalThis.FloworkRemoteCrypto;
const $ = (selector) => document.querySelector(selector);
const pairScreen = $("#screen-pair");
const mainScreen = $("#screen-main");
let toastTimer;

const state = {
	token: localStorage.getItem(TOKEN_KEY) || "",
	ws: null,
	e2eKey: localStorage.getItem(E2E_KEY) || "",
	sendFrame: null,
	seq: 0,
	pending: new Map(),
	device: null,
	connected: false,
	projects: [],
	sessions: [],
	historyProject: "",
	history: [],
	active: null,
	sessionState: null,
	messages: [],
	commands: [],
	approvals: [],
	extDialogs: [],
	draft: "",
	notice: "",
	reconnectTimer: null,
	pollTimer: null,
	opening: false,
	reloadTimer: null,
	desktopSupported: false,
	desktopMode: false,
	desktopLoading: false,
	currentFrame: null,
	lastPointer: { x: 0.5, y: 0.5 },
	moveSentAt: 0,
	filesMode: false,
	filesCwd: "",
	filesPath: "",
	filesEntries: [],
	filePreview: null,
	filesLoading: false,
	filesError: "",
	uploadBusy: false,
};

function el(tag, props = {}, children = []) {
	const node = document.createElement(tag);
	for (const [key, value] of Object.entries(props)) {
		if (key === "class") node.className = value;
		else if (key === "text") node.textContent = value;
		else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
		else if (value !== undefined && value !== null) node.setAttribute(key, value);
	}
	for (const child of Array.isArray(children) ? children : [children]) {
		if (child === null || child === undefined) continue;
		node.append(child instanceof Node ? child : document.createTextNode(String(child)));
	}
	return node;
}

function toast(text, duration = 2600) {
	const node = $("#toast");
	node.textContent = text;
	node.classList.remove("hidden");
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => node.classList.add("hidden"), duration);
}

function guessName() {
	const ua = navigator.userAgent;
	if (/iPhone/i.test(ua)) return "iPhone 浏览器";
	if (/iPad/i.test(ua)) return "iPad 浏览器";
	if (/Android/i.test(ua)) return "Android 手机";
	return "手机浏览器";
}

function showPair(message = "") {
	pairScreen.classList.remove("hidden");
	mainScreen.classList.add("hidden");
	$("#pair-error").textContent = message;
	$("#pair-name").value = $("#pair-name").value || guessName();
	$("#pair-submit").disabled = false;
}

function setConnected(online) {
	state.connected = online;
	$("#conn-dot").classList.toggle("on", online);
	$("#conn-dot").title = online ? "已连接" : "正在重连";
	$("#device-name").textContent = state.device?.name || "";
	updateDesktopButton();
	updateTopbarButtons();
}

function updateDesktopButton() {
	const visible = !!state.device?.allowDesktop && state.desktopSupported;
	$("#desktop-btn").classList.toggle("hidden", !visible);
}

function updateTopbarButtons() {
	$("#files-btn").classList.toggle("hidden", !state.connected || !state.projects.length);
	const notifyAvailable = "Notification" in window && Notification.permission === "default";
	$("#notify-btn").classList.toggle("hidden", !state.connected || !notifyAvailable);
	updateDesktopButton();
}

async function pairByRequest(body, endpoint) {
	$("#pair-submit").disabled = true;
	$("#pair-error").textContent = "";
	let pairKey = null;
	try {
		let payload = body;
		if (cryptoApi && cryptoApi.isAvailable()) {
			pairKey = await cryptoApi.derivePairKey(body);
			payload = await cryptoApi.encryptPairing(pairKey, body);
		}
		const url = endpoint + (ROOM ? `${endpoint.includes("?") ? "&" : "?"}room=${encodeURIComponent(ROOM)}` : "");
		const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
		let data = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(data.error || "配对失败");
		if (data.enc === "v1") {
			if (!pairKey || !cryptoApi) throw new Error("当前环境无法解密配对响应，请使用 HTTPS 打开。");
			data = await cryptoApi.decryptPairing(pairKey, data.box);
		}
		if (!data || typeof data.token !== "string" || !data.token) throw new Error("配对响应无效");
		state.token = data.token;
		localStorage.setItem(TOKEN_KEY, data.token);
		if (typeof data.e2eKey === "string" && data.e2eKey) {
			state.e2eKey = data.e2eKey;
			localStorage.setItem(E2E_KEY, data.e2eKey);
		} else {
			state.e2eKey = "";
			localStorage.removeItem(E2E_KEY);
		}
		if (location.search || location.hash) history.replaceState({}, "", location.pathname);
		$("#pair-error").textContent = "";
		connect();
	} catch (error) {
		$("#pair-submit").disabled = false;
		showPair(error instanceof Error ? error.message : "配对失败");
	}
}

function connect() {
	if (!state.token) { showPair(); return; }
	clearTimeout(state.reconnectTimer);
	if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
	const protocol = location.protocol === "https:" ? "wss:" : "ws:";
	const ws = new WebSocket(`${protocol}//${location.host}/ws?token=${encodeURIComponent(state.token)}${ROOM ? `&room=${encodeURIComponent(ROOM)}` : ""}`);
	state.ws = ws;
	let opened = false;
	let handshake = null;
	let secure = null;
	let inbox = Promise.resolve();
	const useE2e = !!state.e2eKey && !!cryptoApi && cryptoApi.isAvailable();
	const sendRaw = (message) => ws.send(JSON.stringify(message));
	const sendFrame = (message) => {
		if (state.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
		if (!secure) { sendRaw(message); return; }
		const sealed = secure.channel.seal(message);
		secure.chain = secure.chain.then(async () => {
			const frame = await sealed;
			if (state.ws === ws && ws.readyState === WebSocket.OPEN) sendRaw(frame);
		}).catch(() => undefined);
	};
	state.sendFrame = sendFrame;
	const bootstrap = async () => {
		setConnected(true);
		pairScreen.classList.add("hidden");
		mainScreen.classList.remove("hidden");
		try {
			const hello = await rpc("hello");
			state.device = hello.device;
			state.desktopSupported = !!hello.desktopSupported;
			$("#device-name").textContent = state.device.name;
			updateDesktopButton();
			updateTopbarButtons();
			await refreshAll();
			startPolling();
		} catch (error) { toast(error instanceof Error ? error.message : "连接失败"); }
	};
	const handleBusiness = (message) => {
		if (message.id !== undefined && message.id !== null) {
			const pending = state.pending.get(String(message.id));
			if (!pending) return;
			state.pending.delete(String(message.id));
			clearTimeout(pending.timer);
			if (message.ok) pending.resolve(message.result);
			else pending.reject(new Error(message.error || "请求失败"));
			return;
		}
		if (message.push) onPush(message.push);
	};
	const processIncoming = async (text) => {
		let message;
		if (handshake) {
			try { message = JSON.parse(text); } catch { throw new Error("无效的握手响应"); }
			if (handshake.stage === "challenge") {
				if (!message || message.type !== "e2e_challenge" || typeof message.server !== "string" || typeof message.proof !== "string") throw new Error("电脑握手响应无效");
				const accepted = await cryptoApi.acceptChallenge(handshake.data, message.server, message.proof);
				secure = { channel: accepted.channel, chain: Promise.resolve() };
				handshake = { stage: "ready", data: handshake.data };
				ws.send(JSON.stringify({ type: "e2e_auth", proof: accepted.authProof }));
				return;
			}
			if (!message || message.type !== "e2e_ready") throw new Error("端到端握手未完成");
			handshake = null;
			void bootstrap();
			return;
		}
		try { message = JSON.parse(text); } catch { return; }
		if (secure) {
			if (!message || message.type !== "e2e") throw new Error("收到未加密的消息");
			message = await secure.channel.open(message);
		}
		handleBusiness(message);
	};
	ws.onopen = async () => {
		opened = true;
		if (!useE2e) { void bootstrap(); return; }
		try {
			handshake = { stage: "challenge", data: await cryptoApi.createHandshake(state.e2eKey) };
			if (state.ws === ws && ws.readyState === WebSocket.OPEN) sendRaw({ type: "e2e_hello", client: handshake.data.client });
		} catch (error) {
			toast(error instanceof Error ? error.message : "端到端加密初始化失败");
			ws.close();
		}
	};
	ws.onmessage = (event) => {
		const text = typeof event.data === "string" ? event.data : String(event.data);
		inbox = inbox.then(() => processIncoming(text)).catch((error) => {
			toast(error instanceof Error ? error.message : "端到端加密消息处理失败");
			try { ws.close(4401, "e2e error"); } catch { /* ignore */ }
		});
	};
	ws.onclose = (event) => {
		if (state.ws !== ws) return;
		state.ws = null;
		state.sendFrame = null;
		stopPolling();
		setConnected(false);
		if (state.desktopMode) { state.desktopMode = false; state.currentFrame = null; toast("远程连接已断开"); render(); }
		if (!opened || event.code === 4401 || event.code === 4403) {
			localStorage.removeItem(TOKEN_KEY);
			localStorage.removeItem(E2E_KEY);
			state.token = "";
			state.e2eKey = "";
			showPair(event.code === 4401 ? "端到端加密校验失败，请重新扫码或输入连接码配对。" : "配对已失效或设备已被解除，请重新扫描/输入连接码。");
			return;
		}
		mainScreen.classList.remove("hidden");
		state.reconnectTimer = setTimeout(connect, 1800);
	};
	ws.onerror = () => undefined;
}

function rpc(method, params) {
	return new Promise((resolve, reject) => {
		const ws = state.ws;
		if (!ws || ws.readyState !== WebSocket.OPEN) { reject(new Error("尚未连接电脑，请稍候重连。")); return; }
		const id = String(++state.seq);
		const timer = setTimeout(() => { if (state.pending.delete(id)) reject(new Error("电脑响应超时")); }, 20_000);
		state.pending.set(id, { resolve, reject, timer });
		try {
			if (!state.sendFrame) throw new Error("连接尚未就绪，请稍候重试。");
			state.sendFrame({ id, method, params });
		} catch (error) {
			clearTimeout(timer);
			state.pending.delete(id);
			reject(error);
		}
	});
}

function startPolling() {
	stopPolling();
	state.pollTimer = setInterval(() => {
		if (!state.connected || document.hidden) return;
		if (!state.active) refreshSessions().catch(() => undefined);
	}, 4500);
}

function stopPolling() {
	if (state.pollTimer) clearInterval(state.pollTimer);
	state.pollTimer = null;
}

function browserNotify(title, body) {
	if (!("Notification" in window) || Notification.permission !== "granted" || !document.hidden) return;
	try {
		if (navigator.serviceWorker?.ready) {
			navigator.serviceWorker.ready.then((registration) => registration.showNotification(title, { body, tag: "flowork-remote", data: { url: "/" } })).catch(() => undefined);
			return;
		}
		const note = new Notification(title, { body });
		note.onclick = () => { window.focus(); note.close(); };
	} catch { /* 浏览器不支持时不阻塞 */ }
}

function onPush(push) {
	if (push.type === "session_event") {
		const event = push.event;
		if (document.hidden) {
			const session = state.sessions.find((item) => item.handleId === push.handleId);
			const label = session?.sessionName || session?.projectName || "会话";
			if (event.type === "agent_settled" && !event.aborted) browserNotify(`FloWork · ${label}`, "会话任务已完成");
			else if (event.type === "approval_request") browserNotify(`FloWork · ${label}`, `工具「${event.toolName}」等待你的确认`);
		}
	}
	if (push.type === "remote_ready") { if (typeof push.desktopSupported === "boolean") state.desktopSupported = push.desktopSupported; updateDesktopButton(); return; }
	if (push.type === "device_changed") {
		if (state.device && push.device?.id === state.device.id) state.device = { ...state.device, ...push.device };
		updateDesktopButton();
		if (state.desktopMode && !state.device?.allowDesktop) { state.desktopMode = false; state.currentFrame = null; toast("电脑已关闭此设备的桌面控制"); render(); }
		return;
	}
	if (push.type === "desktop_frame") { if (state.desktopMode) updateScreenFrame(push.frame); return; }
	if (push.type === "desktop_error") { if (state.desktopMode) { toast(push.error || "远程桌面失败"); state.desktopMode = false; state.currentFrame = null; render(); } return; }
	if (push.type === "desktop_stopped") { if (state.desktopMode) { state.desktopMode = false; state.currentFrame = null; render(); } return; }
	if (push.type === "projects_changed") { refreshProjects().catch(() => undefined); return; }
	if (push.type === "sessions_changed") { refreshSessions().catch(() => undefined); return; }
	if (push.type !== "session_event") return;
	if (push.handleId !== state.active) return;
	const event = push.event;
	if (event.type === "approval_request") {
		if (!state.approvals.some((item) => item.toolCallId === event.toolCallId)) state.approvals.push({ toolCallId: event.toolCallId, toolName: event.toolName, args: event.args });
		render();
	} else if (event.type === "approval_resolved") {
		state.approvals = state.approvals.filter((item) => item.toolCallId !== event.toolCallId);
		render();
	} else if (event.type === "ext_ui_request") {
		if (!state.extDialogs.some((item) => item.id === event.request.id)) state.extDialogs.push(event.request);
		render();
	} else if (event.type === "ext_ui_closed") {
		state.extDialogs = state.extDialogs.filter((item) => item.id !== event.id);
		render();
	} else if (event.type === "session_changed") {
		state.sessionState = event.state;
		scheduleReload();
	} else if (event.type === "message_end") {
		scheduleReload();
	} else if (event.type === "agent_start") {
		if (state.sessionState) state.sessionState = { ...state.sessionState, isStreaming: true };
		render();
	} else if (event.type === "agent_settled") {
		if (state.sessionState) state.sessionState = { ...state.sessionState, isStreaming: false };
		scheduleReload();
	} else if (event.type === "notice" && event.level !== "info") {
		toast(event.text);
	}
}

function scheduleReload() {
	clearTimeout(state.reloadTimer);
	state.reloadTimer = setTimeout(() => { void reloadConversation(); }, 140);
}

async function refreshAll() {
	await Promise.all([refreshProjects(), refreshSessions()]);
	updateTopbarButtons();
	render();
}

async function refreshProjects() {
	state.projects = await rpc("projects.list");
	updateTopbarButtons();
}

async function refreshSessions() {
	state.sessions = await rpc("sessions.list");
	if (!state.active) render();
}

async function loadHistoryFor(cwd) {
	state.historyProject = cwd;
	if (!cwd) { state.history = []; render(); return; }
	try {
		state.history = await rpc("sessions.history", { cwd });
	} catch (error) {
		state.history = [];
		toast(error instanceof Error ? error.message : "无法加载历史会话");
	}
	render();
}

async function openSession(handleId) {
	state.active = handleId;
	state.approvals = [];
	state.extDialogs = [];
	state.draft = "";
	state.messages = [];
	state.commands = [];
	try {
		await reloadConversation();
	} catch (error) {
		toast(error instanceof Error ? error.message : "打开会话失败");
		state.active = null;
	}
	render();
}

async function openSessionFromHistory(cwd, sessionPath) {
	if (state.opening) return;
	state.opening = true;
	try {
		const opened = await rpc("session.open", { cwd, sessionPath });
		state.active = opened.handleId;
		state.sessionState = opened.state;
		state.approvals = [];
		state.extDialogs = [];
		state.draft = "";
		await refreshSessions();
		await reloadConversation();
	} catch (error) {
		toast(error instanceof Error ? error.message : "打开历史会话失败");
	} finally {
		state.opening = false;
		render();
	}
}

async function newSession(cwd) {
	if (!cwd || state.opening) return;
	state.opening = true;
	try {
		const opened = await rpc("session.open", { cwd });
		state.active = opened.handleId;
		state.sessionState = opened.state;
		state.approvals = [];
		state.extDialogs = [];
		state.draft = "";
		await refreshSessions();
		await reloadConversation();
	} catch (error) {
		toast(error instanceof Error ? error.message : "新建会话失败");
	} finally {
		state.opening = false;
		render();
	}
}

async function reloadConversation() {
	if (!state.active) return;
	const [sessionState, messages, commands] = await Promise.all([
		rpc("session.command", { handleId: state.active, command: { type: "get_state" } }),
		rpc("session.command", { handleId: state.active, command: { type: "get_messages" } }),
		rpc("session.command", { handleId: state.active, command: { type: "get_commands" } }),
	]);
	if (!state.active) return;
	state.sessionState = sessionState;
	state.messages = Array.isArray(messages) ? messages : [];
	state.commands = Array.isArray(commands) ? commands : [];
	render();
}

async function sendMessage() {
	if (!state.active || !state.draft.trim()) return;
	const text = state.draft.trim();
	const streaming = !!state.sessionState?.isStreaming;
	try {
		await rpc("session.command", {
			handleId: state.active,
			command: { type: "prompt", message: text, ...(streaming ? { streamingBehavior: "followUp" } : {}) },
		});
		state.draft = "";
		if (streaming) toast("已加入排队");
		else toast("已发送");
		render();
	} catch (error) { toast(error instanceof Error ? error.message : "发送失败"); }
}

async function abortSession() {
	if (!state.active) return;
	try {
		await rpc("session.command", { handleId: state.active, command: { type: "abort" } });
		toast("已请求停止");
	} catch (error) { toast(error instanceof Error ? error.message : "停止失败"); }
}

async function respondApproval(approval, decision) {
	try {
		await rpc("session.command", { handleId: state.active, command: { type: "respond_approval", toolCallId: approval.toolCallId, decision } });
		state.approvals = state.approvals.filter((item) => item.toolCallId !== approval.toolCallId);
		render();
	} catch (error) { toast(error instanceof Error ? error.message : "提交审批失败"); }
}

async function respondExt(request, patch) {
	try {
		await rpc("session.command", { handleId: state.active, command: { type: "respond_ext_ui", id: request.id, ...patch } });
		state.extDialogs = state.extDialogs.filter((item) => item.id !== request.id);
		render();
	} catch (error) { toast(error instanceof Error ? error.message : "提交失败"); }
}

function projectName(cwd) {
	return state.projects.find((project) => project.path === cwd)?.name || cwd.split(/[\\/]/).pop() || cwd;
}

function messageText(message) {
	const blocks = Array.isArray(message.content) ? message.content : [];
	const parts = [];
	for (const block of blocks) {
		if (block.type === "text" && block.text) parts.push(block.text);
		else if (block.type === "image") parts.push("[图片]");
		else if (block.type === "toolCall") parts.push(`[调用工具 ${block.name}]`);
	}
	return parts.join("\n");
}

function renderMessage(message) {
	const text = messageText(message);
	if (!text) return null;
	if (message.role === "user") return el("div", { class: "msg user" }, [el("span", { class: "role", text: "你" }), text]);
	if (message.role === "assistant") return el("div", { class: "msg assistant" }, [el("span", { class: "role", text: "FloWork" }), text]);
	if (message.role === "toolResult") return el("details", { class: "msg tool" }, [el("summary", { text: `工具结果 · ${message.toolName || "工具"}` }), el("pre", { text: text.slice(0, 4000) })]);
	return el("div", { class: "msg tool" }, [el("span", { class: "role", text: message.role || "系统" }), text]);
}

function renderListPage() {
	const page = el("div", { class: "page" });
	page.append(el("section", { class: "section" }, [
		el("h2", { text: `电脑上打开的会话${state.sessions.length ? ` · ${state.sessions.length}` : ""}` }),
		state.sessions.length ? el("div", { class: "list" }, state.sessions.map((session) => el("button", {
			class: "card", type: "button", onclick: () => void openSession(session.handleId),
		}, [
			el("span", { class: "grow" }, [
				el("strong", { text: session.sessionName || session.projectName || "新会话" }),
				el("small", { text: `${session.projectName} · ${session.messageCount || 0} 条消息${session.isStreaming ? " · 正在运行" : ""}` }),
			]),
			session.isStreaming ? el("span", { class: "badge running", text: "运行中" }) : el("span", { class: "badge", text: "打开" }),
		])) ) : el("div", { class: "empty", text: "电脑上当前没有打开的会话。可以在下方选择项目新建会话，或加载历史会话。" }),
	]));
	const select = el("select", { "aria-label": "选择项目" }, state.projects.map((project) => el("option", { value: project.path, text: project.name })));
	if (state.projects.some((project) => project.path === state.historyProject)) select.value = state.historyProject;
	select.addEventListener("change", () => void loadHistoryFor(select.value));
	if (!state.historyProject && state.projects[0]) {
		state.historyProject = state.projects[0].path;
		select.value = state.historyProject;
		void loadHistoryFor(state.historyProject);
	}
	const projectSection = el("section", { class: "section" }, [
		el("h2", { text: "打开项目会话" }),
		el("div", { class: "project-bar" }, [
			select,
			el("button", { class: "btn", type: "button", disabled: "disabled", onclick: () => void newSession(select.value) }, "新建会话"),
			el("button", { class: "btn ghost", type: "button", onclick: () => void loadHistoryFor(select.value) }, "刷新历史"),
		]),
		state.history.length ? el("div", { class: "list" }, state.history.slice(0, 30).map((session) => el("button", {
			class: "card history-card", type: "button", onclick: () => void openSessionFromHistory(select.value, session.path),
		}, [
			el("span", { class: "grow" }, [
				el("strong", { text: session.name || session.firstMessage?.slice(0, 40) || "历史会话" }),
				el("small", { text: `${session.messageCount || 0} 条消息 · ${new Date(session.modified || 0).toLocaleString()}` }),
			]),
			el("span", { class: "badge", text: "历史" }),
		]))) : el("div", { class: "empty", text: state.historyProject ? "这个项目还没有历史会话。" : "请选择项目。" }),
	]);
	projectSection.querySelector(".project-bar .btn").removeAttribute("disabled");
	page.append(projectSection);
	return page;
}

function renderExtDialog(request) {
	const buttons = [];
	const finish = (patch) => void respondExt(request, patch);
	if (request.method === "confirm") {
		buttons.push(el("button", { class: "btn primary small", type: "button", onclick: () => finish({ confirmed: true }) }, request.confirmLabel || "确认"));
		buttons.push(el("button", { class: "btn small", type: "button", onclick: () => finish({ cancelled: true }) }, request.cancelLabel || "取消"));
	} else if (request.method === "select") {
		for (const option of request.options || []) buttons.push(el("button", { class: "btn small", type: "button", onclick: () => finish({ value: option }) }, option));
		buttons.push(el("button", { class: "btn ghost small", type: "button", onclick: () => finish({ cancelled: true }) }, "取消"));
	} else {
		const field = request.method === "editor"
			? el("textarea", { rows: "5", placeholder: request.placeholder || "" })
			: el("input", { placeholder: request.placeholder || "" });
		field.value = request.prefill || "";
		buttons.push(field);
		buttons.push(el("div", { class: "row" }, [
			el("button", { class: "btn primary small", type: "button", onclick: () => finish({ value: field.value }) }, "提交"),
			el("button", { class: "btn small", type: "button", onclick: () => finish({ cancelled: true }) }, "取消"),
		]));
	}
	return el("div", { class: "extdlg" }, [el("strong", { text: request.title || "电脑上的请求" }), request.message ? el("small", { text: request.message }) : null, ...buttons]);
}

function renderConversation() {
	const session = state.sessions.find((item) => item.handleId === state.active);
	const info = state.sessionState || session?.state || {};
	const title = info.sessionName || session?.sessionName || session?.projectName || "会话";
	const streaming = !!info.isStreaming;
	const wrapper = el("div", { class: "conversation" });
	const header = el("div", { class: "conv-head" }, [
		el("button", { class: "icon-btn", type: "button", "aria-label": "返回会话列表", onclick: () => { state.active = null; state.approvals = []; state.extDialogs = []; void refreshSessions(); render(); } }, "‹"),
		el("div", { class: "grow" }, [
			el("strong", { text: title }),
			el("small", { text: `${projectName(info.cwd || session?.cwd || "")} · ${info.model?.name || info.model?.id || "模型"}${streaming ? " · 正在运行" : ""}` }),
		]),
	]);
	wrapper.append(header);
	const messagesEl = el("div", { class: "messages", id: "messages" });
	if (!state.messages.length) messagesEl.append(el("div", { class: "empty", text: "这个会话还没有消息，发送第一条任务开始吧。" }));
	for (const message of state.messages) {
		const node = renderMessage(message);
		if (node) messagesEl.append(node);
	}
	wrapper.append(messagesEl);

	const dock = el("div", { class: "dock" });
	for (const approval of state.approvals) {
		dock.append(el("div", { class: "approval" }, [
			el("strong", { text: `工具需要确认 · ${approval.toolName}` }),
			el("pre", { text: JSON.stringify(approval.args ?? {}, null, 2).slice(0, 2200) }),
			el("div", { class: "row" }, [
				el("button", { class: "btn primary small", type: "button", onclick: () => void respondApproval(approval, "allow") }, "允许一次"),
				el("button", { class: "btn danger small", type: "button", onclick: () => void respondApproval(approval, "deny") }, "拒绝"),
			]),
		]));
	}
	for (const request of state.extDialogs) dock.append(renderExtDialog(request));
	const tools = el("div", { class: "dock-tools" });
	const commandSelect = el("select", { "aria-label": "插入技能或命令" }, [el("option", { value: "", text: "技能 / 命令…" }), ...state.commands.slice(0, 80).map((command) => el("option", { value: command.name, text: `/${command.name}` }))]);
	commandSelect.addEventListener("change", () => {
		if (!commandSelect.value) return;
		state.draft += `${state.draft && !/\s$/.test(state.draft) ? " " : ""}/${commandSelect.value} `;
		commandSelect.value = "";
		render();
		const field = $("#composer");
		if (field) { field.focus(); field.setSelectionRange(field.value.length, field.value.length); }
	});
	tools.append(commandSelect);
	if (streaming) tools.append(el("button", { class: "btn danger small", type: "button", onclick: () => void abortSession() }, "停止"));
	tools.append(el("span", { class: "status", text: `${info.workMode === "plan" ? "计划模式" : "执行模式"} · ${info.thinkingLevel || ""}` }));
	dock.append(tools);
	const composer = el("div", { class: "composer" });
	const textarea = el("textarea", { id: "composer", rows: "1", placeholder: streaming ? "运行中，发送会加入队列…" : "描述任务，继续这个会话…", "aria-label": "输入任务" });
	textarea.value = state.draft;
	textarea.addEventListener("input", () => { state.draft = textarea.value; });
	textarea.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); void sendMessage(); }
	});
	const send = el("button", { class: "send-btn", type: "button", onclick: () => void sendMessage() }, streaming ? "排队" : "发送");
	send.disabled = !state.draft.trim();
	composer.append(textarea, send);
	dock.append(composer);
	wrapper.append(dock);
	return wrapper;
}

async function openDesktop() {
	if (!state.desktopSupported) { toast("当前电脑平台暂不支持远程桌面。"); return; }
	if (!state.device?.allowDesktop) { toast("请先在电脑「远程连接」里允许这台设备控制桌面。"); return; }
	state.desktopMode = true;
	state.currentFrame = null;
	state.desktopLoading = true;
	render();
	try {
		await rpc("desktop.start");
	} catch (error) {
		state.desktopMode = false;
		state.desktopLoading = false;
		render();
		toast(error instanceof Error ? error.message : "打开远程桌面失败");
	}
}

function closeDesktop() {
	if (!state.desktopMode) return;
	state.desktopMode = false;
	state.currentFrame = null;
	state.desktopLoading = false;
	render();
	try { void rpc("desktop.stop").catch(() => undefined); } catch { /* ignore */ }
}

function updateScreenFrame(frame) {
	state.currentFrame = frame;
	state.desktopLoading = false;
	const image = $("#remote-screen");
	if (image) {
		image.src = "data:" + (frame.mimeType || "image/jpeg") + ";base64," + frame.dataBase64;
		const loading = $("#screen-loading");
		if (loading) loading.classList.add("hidden");
	} else render();
}

function screenNorm(event, img) {
	const frame = state.currentFrame;
	const rect = img.getBoundingClientRect();
	const iw = frame?.width || 16;
	const ih = frame?.height || 9;
	const scale = Math.min(rect.width / iw, rect.height / ih);
	const rw = Math.max(1, iw * scale);
	const rh = Math.max(1, ih * scale);
	const left = rect.left + (rect.width - rw) / 2;
	const top = rect.top + (rect.height - rh) / 2;
	return {
		x: Math.max(0, Math.min(1, (event.clientX - left) / rw)),
		y: Math.max(0, Math.min(1, (event.clientY - top) / rh)),
	};
}

function sendInput(event) {
	if (!state.desktopMode) return;
	void rpc("desktop.input", { event }).catch((error) => toast(error instanceof Error ? error.message : "远程输入失败"));
}

function renderDesktopView() {
	const wrapper = el("div", { class: "screen-view" });
	const top = el("div", { class: "screen-toolbar" }, [
		el("button", { class: "btn small", type: "button", onclick: closeDesktop }, "退出桌面"),
		el("span", { class: "screen-status", text: state.desktopLoading ? "正在请求主屏画面…" : "主屏画面 · 点击/触摸操作" }),
	]);
	wrapper.append(top);
	const img = el("img", { id: "remote-screen", class: "remote-screen", alt: "电脑桌面画面", draggable: "false" });
	if (state.currentFrame) img.src = "data:" + (state.currentFrame.mimeType || "image/jpeg") + ";base64," + state.currentFrame.dataBase64;
	const stage = el("div", { class: "screen-stage", id: "screen-stage" }, [img, el("div", { id: "screen-loading", class: state.currentFrame ? "screen-loading hidden" : "screen-loading" }, "等待画面…")]);
	let drag = null;
	img.addEventListener("pointerdown", (event) => {
		drag = { ...screenNorm(event, img), startX: event.clientX, startY: event.clientY, moved: false };
		try { img.setPointerCapture(event.pointerId); } catch { /* ignore */ }
	});
	img.addEventListener("pointermove", (event) => {
		if (!drag) return;
		const p = screenNorm(event, img);
		state.lastPointer = { x: p.x, y: p.y };
		if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 8) drag.moved = true;
		const now = performance.now();
		if (drag.moved && now - state.moveSentAt > 55) { state.moveSentAt = now; sendInput({ type: "mouse_move", x: p.x, y: p.y }); }
	});
	img.addEventListener("pointerup", (event) => {
		if (!drag) return;
		const p = screenNorm(event, img);
		state.lastPointer = { x: p.x, y: p.y };
		const moved = drag.moved || Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 8;
		if (!moved) sendInput({ type: "mouse_click", x: p.x, y: p.y, button: "left", count: 1 });
		drag = null;
	});
	img.addEventListener("pointercancel", () => { drag = null; });
	img.addEventListener("contextmenu", (event) => { event.preventDefault(); const p = screenNorm(event, img); state.lastPointer = p; sendInput({ type: "mouse_click", x: p.x, y: p.y, button: "right", count: 1 }); });
	wrapper.append(stage);
	const textInput = el("input", { id: "remote-text", placeholder: "发送文字到电脑", maxlength: "2000", "aria-label": "发送文字到电脑" });
	const controls = el("div", { class: "screen-controls" }, [
		el("div", { class: "row" }, [
			el("button", { class: "btn small", type: "button", onclick: () => sendInput({ type: "mouse_click", x: state.lastPointer.x, y: state.lastPointer.y, button: "left", count: 1 }) }, "单击"),
			el("button", { class: "btn small", type: "button", onclick: () => sendInput({ type: "mouse_click", x: state.lastPointer.x, y: state.lastPointer.y, button: "right", count: 1 }) }, "右键"),
			el("button", { class: "btn small", type: "button", onclick: () => sendInput({ type: "mouse_click", x: state.lastPointer.x, y: state.lastPointer.y, button: "left", count: 2 }) }, "双击"),
			el("button", { class: "btn small", type: "button", onclick: () => sendInput({ type: "wheel", delta: 480 }) }, "上滚"),
			el("button", { class: "btn small", type: "button", onclick: () => sendInput({ type: "wheel", delta: -480 }) }, "下滚"),
		]),
		el("div", { class: "row" }, ["Esc", "Tab", "Enter", "Backspace", "ArrowUp", "ArrowLeft", "ArrowDown", "ArrowRight"].map((key) => el("button", { class: "btn small", type: "button", onclick: () => sendInput({ type: "key", key }) }, { Esc: "Esc", Tab: "Tab", Enter: "Enter", Backspace: "退格", ArrowUp: "↑", ArrowLeft: "←", ArrowDown: "↓", ArrowRight: "→" }[key] || key))),
		el("div", { class: "screen-text-row" }, [textInput, el("button", { class: "btn small primary", type: "button", onclick: () => { const text = textInput.value; if (!text) return; sendInput({ type: "text", text }); textInput.value = ""; } }, "发送文字")]),
	]);
	wrapper.append(controls);
	return wrapper;
}

function updateFilesTopbar() {
	updateTopbarButtons();
}

function fileSizeLabel(size) {
	if (typeof size !== "number" || !Number.isFinite(size)) return "";
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
	return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

async function loadFiles(cwd = state.filesCwd, path = state.filesPath) {
	if (!cwd) cwd = state.projects[0]?.path || "";
	if (!cwd) { toast("电脑上没有可用项目"); return; }
	state.filesCwd = cwd;
	state.filesPath = path;
	state.filesLoading = true;
	state.filesError = "";
	state.filePreview = null;
	render();
	try {
		const listing = await rpc("files.list", { cwd, path });
		state.filesEntries = Array.isArray(listing.entries) ? listing.entries : [];
		state.filesPath = typeof listing.path === "string" ? listing.path : path;
	} catch (error) {
		state.filesEntries = [];
		state.filesError = error instanceof Error ? error.message : "无法读取目录";
	} finally {
		state.filesLoading = false;
		render();
	}
}

function openFiles() {
	const cwd = state.sessionState?.cwd || state.sessions.find((item) => item.handleId === state.active)?.cwd || state.projects[0]?.path || "";
	state.filesMode = true;
	state.filesCwd = cwd;
	state.filesPath = "";
	state.filesEntries = [];
	state.filePreview = null;
	state.filesError = "";
	void loadFiles(cwd, "");
}

async function openFileEntry(entry) {
	try {
		const preview = await rpc("files.read", { cwd: state.filesCwd, path: entry.path });
		state.filePreview = preview;
		state.filesError = "";
		render();
	} catch (error) {
		state.filesError = error instanceof Error ? error.message : "无法读取文件";
		render();
	}
}

async function downloadFileEntry(path, name) {
	try {
		const file = await rpc("files.download", { cwd: state.filesCwd, path });
		const binary = atob(file.dataBase64 || "");
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		const url = URL.createObjectURL(new Blob([bytes], { type: file.mimeType || "application/octet-stream" }));
		const link = document.createElement("a");
		link.href = url;
		link.download = name || file.name || path.split("/").pop() || "download";
		document.body.append(link);
		link.click();
		link.remove();
		setTimeout(() => URL.revokeObjectURL(url), 5000);
	} catch (error) { toast(error instanceof Error ? error.message : "下载失败"); }
}

async function uploadFile(file) {
	if (!file) return;
	if (file.size > 8 * 1024 * 1024) { toast("文件不能超过 8 MB"); return; }
	state.uploadBusy = true;
	render();
	try {
		const dataBase64 = await new Promise((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => { const text = String(reader.result || ""); resolve(text.slice(text.indexOf(",") + 1)); };
			reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
			reader.readAsDataURL(file);
		});
		const path = state.filesPath ? `${state.filesPath}/${file.name}` : file.name;
		await rpc("files.upload", { cwd: state.filesCwd, path, dataBase64 });
		toast("文件已上传到电脑");
		await loadFiles(state.filesCwd, state.filesPath);
	} catch (error) { toast(error instanceof Error ? error.message : "上传失败"); }
	finally { state.uploadBusy = false; render(); }
}

function renderFilesView() {
	const wrapper = el("div", { class: "files-view" });
	const projectSelect = el("select", { "aria-label": "选择项目", class: "file-project" }, state.projects.map((project) => el("option", { value: project.path, text: project.name })));
	projectSelect.value = state.filesCwd;
	projectSelect.addEventListener("change", () => void loadFiles(projectSelect.value, ""));
	const header = el("div", { class: "files-toolbar" }, [
		el("button", { class: "btn small", type: "button", onclick: () => { state.filesMode = false; state.filePreview = null; render(); } }, "返回"),
		projectSelect,
		el("button", { class: "btn small", type: "button", onclick: () => void loadFiles(state.filesCwd, state.filesPath) }, "刷新"),
	]);
	wrapper.append(header);
	const pathBar = el("div", { class: "files-path" }, [
		el("button", { class: "btn small", type: "button", onclick: () => { const parent = state.filesPath.split("/").slice(0, -1).join("/"); void loadFiles(state.filesCwd, parent); } }, "上级"),
		el("span", { text: `/${state.filesPath || ""}` }),
	]);
	wrapper.append(pathBar);
	if (state.filesError) wrapper.append(el("div", { class: "files-error", role: "alert" }, state.filesError));
	const body = el("div", { class: "files-body" });
	if (state.filePreview) {
		const preview = state.filePreview;
		const head = el("div", { class: "file-preview-head" }, [
			el("button", { class: "btn small", type: "button", onclick: () => { state.filePreview = null; render(); } }, "返回列表"),
			el("strong", { text: preview.path.split("/").pop() || "" }),
			el("span", { text: `${fileSizeLabel(preview.size)}${preview.truncated ? " · 已截断预览" : ""}` }),
			el("button", { class: "btn small", type: "button", onclick: () => void downloadFileEntry(preview.path, preview.path.split("/").pop()) }, "下载"),
		]);
		head.className = "file-preview-head";
		body.append(head);
		if (preview.imageDataUrl) body.append(el("div", { class: "file-image" }, el("img", { src: preview.imageDataUrl, alt: preview.path })));
		else if (!preview.binary && typeof preview.text === "string") body.append(el("pre", { class: "file-text" }, preview.text));
		else body.append(el("div", { class: "empty", text: "这是二进制文件，无法在手机上直接预览；可以点击「下载」保存到手机。" }));
	} else {
		const upload = el("input", { type: "file", id: "files-upload", class: "file-upload-input" });
		upload.addEventListener("change", () => { const file = upload.files?.[0]; upload.value = ""; if (file) void uploadFile(file); });
		body.append(el("div", { class: "files-actions" }, [
			el("label", { class: "btn small", for: "files-upload" }, state.uploadBusy ? "上传中…" : "上传文件到当前目录"),
			upload,
		]));
		if (state.filesLoading) body.append(el("div", { class: "empty", text: "正在读取目录…" }));
		else if (!state.filesEntries.length) body.append(el("div", { class: "empty", text: "当前目录没有文件。" }));
		else {
			const list = el("div", { class: "list" });
			for (const entry of state.filesEntries) {
				const isDir = entry.type === "dir";
				list.append(el("div", { class: `file-row ${entry.ignored ? "is-ignored" : ""}` }, [
					el("button", { class: "file-row-main", type: "button", onclick: () => isDir ? void loadFiles(state.filesCwd, entry.path) : void openFileEntry(entry) }, [
						el("span", { class: "file-icon", text: isDir ? "▸" : "·" }),
						el("span", { class: "grow" }, [el("strong", { text: entry.name }), el("small", { text: `${isDir ? "文件夹" : fileSizeLabel(entry.size)}${entry.ignored ? " · 已忽略" : ""}` })]),
					]),
					!isDir && el("button", { class: "btn small ghost", type: "button", onclick: () => void downloadFileEntry(entry.path, entry.name) }, "下载"),
				]));
			}
			body.append(list);
		}
	}
	wrapper.append(body);
	return wrapper;
}

function render() {
	const content = $("#content");
	if (state.filesMode) {
		content.replaceChildren(renderFilesView());
		return;
	}
	if (state.desktopMode) {
		content.replaceChildren(renderDesktopView());
		return;
	}
	if (!state.active) {
		content.replaceChildren(renderListPage());
		return;
	}
	const wasFocused = document.activeElement?.id === "composer";
	const selection = wasFocused ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
	const scroller = $("#messages");
	const nearBottom = !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
	content.replaceChildren(renderConversation());
	if (nearBottom) {
		const nextScroller = $("#messages");
		if (nextScroller) nextScroller.scrollTop = nextScroller.scrollHeight;
	}
	if (wasFocused) {
		const field = $("#composer");
		if (field) {
			field.focus();
			if (selection) field.setSelectionRange(selection[0], selection[1]);
		}
	}
}

$("#pair-submit").addEventListener("click", () => {
	const code = $("#pair-code").value.trim();
	const password = $("#pair-password").value.trim();
	if (!code || !password) { $("#pair-error").textContent = "请输入连接码和密码。"; return; }
	void pairByRequest({ code, password, name: $("#pair-name").value.trim() || guessName() }, "/api/pair");
});
$("#pair-password").addEventListener("keydown", (event) => { if (event.key === "Enter") $("#pair-submit").click(); });
$("#desktop-btn").addEventListener("click", () => { void openDesktop(); });
$("#files-btn").addEventListener("click", openFiles);
$("#notify-btn").addEventListener("click", async () => {
	if (!("Notification" in window)) return;
	try {
		const permission = await Notification.requestPermission();
		updateTopbarButtons();
		if (permission === "granted") toast("已开启任务完成与审批通知");
		else toast("通知权限未开启");
	} catch { toast("无法请求通知权限"); }
});
document.addEventListener("visibilitychange", () => { if (document.hidden && state.desktopMode) closeDesktop(); });
$("#unpair").addEventListener("click", () => {
	if (state.desktopMode) closeDesktop();
	localStorage.removeItem(TOKEN_KEY);
	localStorage.removeItem(E2E_KEY);
	state.token = "";
	state.e2eKey = "";
	if (state.ws) { try { state.ws.close(); } catch { /* ignore */ } }
	showPair("已断开本机，电脑上的配对记录仍需在设置页手动解除。");
});

if (window.isSecureContext && "serviceWorker" in navigator) {
	navigator.serviceWorker.register("/sw.js").catch(() => undefined);
}

const pairToken = initialPair;
if (pairToken) {
	showPair();
	$("#pair-error").textContent = "正在通过扫码链接配对…";
	void pairByRequest({ token: pairToken, name: guessName() }, "/api/pair-token");
} else if (state.token) {
	mainScreen.classList.remove("hidden");
	pairScreen.classList.add("hidden");
	connect();
} else {
	showPair();
}
