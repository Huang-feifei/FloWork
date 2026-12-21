/**
 * 不依赖活动会话的服务：会话列表、供应商与模型、登录 / 登出、测试连接、配置文件读写。
 * 由后端启动的常驻 service worker 承载。
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, getShellConfig, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import type {
	AuthFlowEvent,
	AuthNotice,
	AuthPrompt,
	CommandResultMap,
	ConfigFile,
	ConfigFileName,
	ModelEntry,
	ProviderInfo,
	ServiceCommand,
	SessionSummary,
	ShellInfo,
	TestResult,
} from "@shared/protocol";
import { displayUserText } from "@shared/skill-text";
import { toModelInfo } from "./adapter";
import { writeConfigFile } from "./config-file";
import { ModelMetadataService } from "./model-metadata";
import { importResource, installPackage, listResources, removePackage, removeResource, setResourceEnabled } from "./resources";
import { addMarketplaceSource, catalogMarketplace, installMarketplace, removeMarketplaceSource, syncMarketplace, uninstallMarketplace } from "./marketplace";
import { deleteSession, renameSession, validateSession } from "./session-files";

const CONFIG_FILES: Record<ConfigFileName, string> = {
	settings: "settings.json",
	models: "models.json",
	mcp: "mcp.json",
};

interface PendingPrompt {
	resolve: (value: string) => void;
	reject: (error: Error) => void;
}

// pi 登录交互的参数类型从 ModelRuntime.login 推导，避免依赖 pi-ai 的内部导出
type LoginInteraction = Parameters<ModelRuntime["login"]>[2];
type PiAuthPrompt = Parameters<LoginInteraction["prompt"]>[0];
type PiAuthEvent = Parameters<LoginInteraction["notify"]>[0];

export class ServiceHost {
	private modelRuntime: Promise<ModelRuntime> | undefined;
	private readonly modelMetadata = new ModelMetadataService(join(getAgentDir(), "cache", "models-dev.json"));
	private readonly flows = new Map<string, AbortController>();
	private readonly prompts = new Map<string, PendingPrompt>();

	constructor(private readonly emitAuth: (event: AuthFlowEvent) => void) {}

	private getModelRuntime(): Promise<ModelRuntime> {
		this.modelRuntime ??= ModelRuntime.create();
		return this.modelRuntime;
	}

	private configPath(name: ConfigFileName): string {
		return join(getAgentDir(), CONFIG_FILES[name]);
	}

	async handle(command: ServiceCommand): Promise<CommandResultMap[ServiceCommand["type"]]> {
		switch (command.type) {
			case "ping":
				return { pid: process.pid, versions: { ...process.versions }, agentDir: getAgentDir() };
			case "list_sessions":
				return this.listSessions(command.cwd, command.sessionDir);
			case "validate_session":
				return validateSession(command.cwd, command.path);
			case "rename_session":
				await renameSession(command.cwd, command.path, command.name);
				return null;
			case "delete_session":
				await deleteSession(command.cwd, command.path);
				return null;
			case "list_providers":
				return this.listProviders();
			case "list_models":
				return this.listModels(command.availableOnly === true);
			case "auth_login":
				return this.login(command.flowId, command.provider, command.method);
			case "logout": {
				const runtime = await this.getModelRuntime();
				await runtime.logout(command.provider);
				return null;
			}
			case "test_model":
				return this.testModel(command.provider, command.modelId);
			case "optimize_prompt":
				return this.optimizePrompt(command.provider, command.modelId, command.prompt);
			case "generate_text":
				return this.generateText(command.provider, command.modelId, command.systemPrompt, command.prompt, command.maxTokens);
			case "generate_commit_message":
				return this.generateCommitMessage(command.provider, command.modelId, command.diff);
			case "get_config_file":
				return this.readConfig(command.name);
			case "save_config_file":
				return this.saveConfig(command.name, command.text, command.expectedMtime);
			case "fetch_remote_models":
				return this.modelMetadata.discover(command);
			case "get_shell_info":
				return this.shellInfo();
			case "list_resources":
				return listResources(command.cwd);
			case "set_resource_enabled":
				await setResourceEnabled(command.kind, command.path, command.enabled);
				return null;
			case "import_resource":
				return importResource(command.cwd, command.kind, command.sourcePath, command.scope);
			case "remove_resource":
				await removeResource(command.cwd, command.kind, command.path);
				return null;
			case "install_package":
				await installPackage(command.cwd, command.source, command.scope);
				return null;
			case "remove_package":
				await removePackage(command.cwd, command.source, command.scope);
				return null;
			case "marketplace.catalog":
				return catalogMarketplace(command.cwd);
			case "marketplace.install":
				return installMarketplace(command.cwd, command.id, command.scope);
			case "marketplace.uninstall":
				await uninstallMarketplace(command.cwd, command.id, command.scope);
				return null;
			case "marketplace.addSource":
				return addMarketplaceSource(command.url, command.name);
			case "marketplace.sync":
				return syncMarketplace(command.cwd, command.sourceId);
			case "marketplace.removeSource":
				await removeMarketplaceSource(command.id);
				return null;
		}
	}

	// ----- 会话 -----

	private async listSessions(cwd?: string, sessionDir?: string): Promise<SessionSummary[]> {
		const infos = cwd
			? await SessionManager.list(cwd)
			: sessionDir
				? existsSync(sessionDir)
					? await SessionManager.listAll(sessionDir)
					: []
				: await SessionManager.listAll();
		return infos.map((info) => ({
			path: info.path,
			id: info.id,
			cwd: info.cwd,
			name: info.name,
			firstMessage: displayUserText(info.firstMessage),
			messageCount: info.messageCount,
			created: info.created.getTime(),
			modified: info.modified.getTime(),
			parentSessionPath: info.parentSessionPath,
		}));
	}

	// ----- Shell -----

	private async shellInfo(): Promise<ShellInfo> {
		let shellPathSetting: string | undefined;
		try {
			const value = (JSON.parse((await this.readConfig("settings")).text || "{}") as { shellPath?: unknown }).shellPath;
			if (typeof value === "string" && value.trim()) shellPathSetting = value.trim();
		} catch {
			// settings.json 解析失败时按未设置处理
		}
		const gitBash = process.env.FLOWORK_GIT_BASH || null;
		try {
			const resolved = getShellConfig(shellPathSetting).shell;
			const isWsl = /^[a-z]:\\windows\\(system32|sysnative)\\bash\.exe$/i.test(resolved.replaceAll("/", "\\"));
			return { resolved, isWsl, gitBash, shellPathSetting };
		} catch (error) {
			return { resolved: null, error: error instanceof Error ? error.message : String(error), isWsl: false, gitBash, shellPathSetting };
		}
	}

	// ----- 供应商与模型 -----

	private async customProviderIds(): Promise<Set<string>> {
		try {
			const parsed = JSON.parse((await this.readConfig("models")).text || "{}") as { providers?: object };
			return new Set(Object.keys(parsed.providers ?? {}));
		} catch {
			return new Set();
		}
	}

	private async listProviders(): Promise<ProviderInfo[]> {
		const runtime = await this.getModelRuntime();
		const custom = await this.customProviderIds();
		return runtime.getProviders().map((provider) => {
			const authMethods: ProviderInfo["authMethods"] = [];
			const auth = provider.auth;
			if (auth?.apiKey) authMethods.push(auth.apiKey.login ? "api_key" : "ambient");
			if (auth?.oauth) authMethods.push(auth.oauth.isSubscription ? "oauth_subscription" : "oauth");
			const status = runtime.getProviderAuthStatus(provider.id);
			return {
				id: provider.id,
				name: provider.name,
				authMethods,
				configured: status.configured,
				authSource: status.source,
				authLabel: status.label,
				modelCount: runtime.getModels(provider.id).length,
				custom: custom.has(provider.id),
			};
		});
	}

	private async listModels(availableOnly: boolean): Promise<ModelEntry[]> {
		const runtime = await this.getModelRuntime();
		const available = await runtime.getAvailable();
		const availableKeys = new Set(available.map((m) => `${m.provider}/${m.id}`));
		const source = availableOnly ? available : runtime.getModels();
		return source.flatMap((m) => {
			const info = toModelInfo(m);
			return info ? [{ ...info, available: availableKeys.has(`${m.provider}/${m.id}`) }] : [];
		});
	}

	private async testModel(provider: string, modelId: string): Promise<TestResult> {
		const runtime = await this.getModelRuntime();
		const model = runtime.getModel(provider, modelId);
		if (!model) return { ok: false, latencyMs: 0, error: `找不到模型：${provider}/${modelId}` };
		const started = Date.now();
		try {
			const message = await runtime.completeSimple(
				model,
				{ messages: [{ role: "user", content: "Reply with the single word OK.", timestamp: Date.now() }] },
				{ maxTokens: 64, reasoning: "minimal", signal: AbortSignal.timeout(60_000) },
			);
			const latencyMs = Date.now() - started;
			const text = message.content
				.map((b) => (b.type === "text" ? b.text : ""))
				.join("")
				.trim();
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				return { ok: false, latencyMs, error: message.errorMessage ?? message.stopReason };
			}
			return { ok: true, latencyMs, text: text.slice(0, 200) };
		} catch (error) {
			return { ok: false, latencyMs: Date.now() - started, error: error instanceof Error ? error.message : String(error) };
		}
	}

	private async optimizePrompt(provider: string, modelId: string, input: string): Promise<{ prompt: string }> {
		const prompt = input.trim();
		if (!prompt) throw new Error("请先输入需要优化的提示词。");
		if (prompt.length > 12000) throw new Error("提示词过长，请精简到 12000 字符以内后再优化。");
		const runtime = await this.getModelRuntime();
		const model = runtime.getModel(provider, modelId);
		if (!model) throw new Error(`找不到模型：${provider}/${modelId}`);
		const message = await runtime.completeSimple(
			model,
			{
				systemPrompt: "你是提示词优化助手。只改写用户的提示词，不执行任务、不调用工具、不编造项目事实。保持原意、语言、范围和限制条件，使任务目标、约束和验收要求更明确。不要添加用户没有授权的操作。直接输出优化后的提示词正文，不要解释、不要前后缀、不要使用代码块。",
				messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
			},
			{ maxTokens: 1800, reasoning: "minimal", signal: AbortSignal.timeout(75_000) },
		);
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			throw new Error(message.errorMessage || (message.stopReason === "aborted" ? "提示词优化已取消或超时。" : "模型调用失败。"));
		}
		let text = message.content.map((block) => block.type === "text" ? block.text : "").join("").trim();
		const fenced = /^```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)\n```$/.exec(text);
		if (fenced?.[1]) text = fenced[1].trim();
		if (!text) throw new Error("模型没有返回优化后的提示词。");
		return { prompt: text.slice(0, 12000) };
	}

	private async generateText(provider: string, modelId: string, systemPrompt: string, input: string, rawMaxTokens?: number): Promise<{ text: string }> {
		if (typeof systemPrompt !== "string" || !systemPrompt.trim() || systemPrompt.length > 10_000) throw new Error("系统提示词需为 1–10000 个字符。");
		const prompt = typeof input === "string" ? input.trim() : "";
		if (!prompt || prompt.length > 30_000) throw new Error("输入内容需为 1–30000 个字符。");
		const maxTokens = Number.isFinite(rawMaxTokens) ? Math.max(64, Math.min(4000, Math.floor(Number(rawMaxTokens)))) : 1200;
		const runtime = await this.getModelRuntime();
		const model = runtime.getModel(provider, modelId);
		if (!model) throw new Error(`找不到模型：${provider}/${modelId}`);
		const message = await runtime.completeSimple(
			model,
			{ systemPrompt: systemPrompt.trim(), messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] },
			{ maxTokens, reasoning: "minimal", signal: AbortSignal.timeout(90_000) },
		);
		if (message.stopReason === "error" || message.stopReason === "aborted") throw new Error(message.errorMessage || (message.stopReason === "aborted" ? "生成已取消或超时。" : "模型调用失败。"));
		let text = message.content.map((block) => block.type === "text" ? block.text : "").join("").trim();
		const fenced = /^```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)\n```$/.exec(text);
		if (fenced?.[1]) text = fenced[1].trim();
		if (!text) throw new Error("模型没有返回内容。");
		return { text: text.slice(0, 60_000) };
	}

	private async generateCommitMessage(provider: string, modelId: string, rawDiff: string): Promise<{ message: string }> {
		const diff = rawDiff.trim();
		if (!diff) throw new Error("没有可用于生成提交信息的差异。");
		if (diff.length > 12000) throw new Error("差异过长，请先只暂存本次要提交的文件。");
		const runtime = await this.getModelRuntime();
		const model = runtime.getModel(provider, modelId);
		if (!model) throw new Error(`找不到模型：${provider}/${modelId}`);
		const message = await runtime.completeSimple(
			model,
			{
				systemPrompt: "根据 Git diff 生成一条清晰准确的提交信息。概括改动及目的，遵循常见提交约定（例如 release、fix、feat、docs），只输出提交信息正文，不要代码围栏、不要解释、不要编造未在差异中出现的内容。优先一条简洁的主题行，必要时加简短正文。",
				messages: [{ role: "user", content: [{ type: "text", text: `请为以下差异生成提交信息：\n\n${diff}` }], timestamp: Date.now() }],
			},
			{ maxTokens: 500, reasoning: "minimal", signal: AbortSignal.timeout(60_000) },
		);
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			throw new Error(message.errorMessage || (message.stopReason === "aborted" ? "生成提交信息已取消或超时。" : "模型调用失败。"));
		}
		let text = message.content.map((block) => block.type === "text" ? block.text : "").join("").trim();
		const fenced = /^```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)\n```$/.exec(text);
		if (fenced?.[1]) text = fenced[1].trim();
		if (!text) throw new Error("模型没有返回提交信息。");
		return { message: text.slice(0, 2000) };
	}

	// ----- 登录流程 -----

	private async login(flowId: string, provider: string, method: "api_key" | "oauth"): Promise<{ provider: string }> {
		const runtime = await this.getModelRuntime();
		const controller = new AbortController();
		this.flows.set(flowId, controller);
		const interaction: LoginInteraction = {
			signal: controller.signal,
			prompt: (prompt) => this.askPrompt(flowId, prompt),
			notify: (event) => this.emitAuth({ flowId, kind: "notice", notice: toAuthNotice(event) }),
		};
		try {
			await runtime.login(provider, method, interaction);
			return { provider };
		} finally {
			this.flows.delete(flowId);
			for (const [key, pending] of this.prompts) {
				if (key.startsWith(`${flowId}:`)) {
					this.prompts.delete(key);
					pending.reject(new Error("登录流程已结束"));
				}
			}
		}
	}

	private askPrompt(flowId: string, prompt: PiAuthPrompt): Promise<string> {
		const promptId = randomUUID();
		const key = `${flowId}:${promptId}`;
		return new Promise<string>((resolve, reject) => {
			this.prompts.set(key, { resolve, reject });
			prompt.signal?.addEventListener("abort", () => {
				if (!this.prompts.delete(key)) return;
				this.emitAuth({ flowId, kind: "prompt_cancelled", promptId });
				reject(new Error("提示已取消"));
			});
			this.emitAuth({ flowId, kind: "prompt", promptId, prompt: toAuthPrompt(prompt) });
		});
	}

	answer(flowId: string, promptId: string, value: string | undefined, cancel: boolean | undefined): void {
		const key = `${flowId}:${promptId}`;
		const pending = this.prompts.get(key);
		if (!pending) return;
		this.prompts.delete(key);
		if (cancel || value === undefined) pending.reject(new Error("用户取消了登录"));
		else pending.resolve(value);
	}

	cancelFlow(flowId: string): void {
		this.flows.get(flowId)?.abort(new Error("用户取消了登录"));
		for (const [key, pending] of this.prompts) {
			if (key.startsWith(`${flowId}:`)) {
				this.prompts.delete(key);
				pending.reject(new Error("用户取消了登录"));
			}
		}
	}

	// ----- 配置文件 -----

	private async readConfig(name: ConfigFileName): Promise<ConfigFile> {
		const path = this.configPath(name);
		if (!existsSync(path)) return { name, path, exists: false, mtime: 0, text: "" };
		const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
		return { name, path, exists: true, mtime: info.mtimeMs, text };
	}

	private async saveConfig(name: ConfigFileName, text: string, expectedMtime?: number): Promise<ConfigFile> {
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			throw new Error(`${CONFIG_FILES[name]} 不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`);
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new Error(`${CONFIG_FILES[name]} 顶层必须是对象`);
		}
		const path = this.configPath(name);
		// 与资源页的读改写共用同一条队列，mtime 校验也在临界区内，避免校验通过后又被别人改写
		await writeConfigFile(path, text.endsWith("\n") ? text : `${text}\n`, { expectedMtime, label: CONFIG_FILES[name] });
		// models.json 变化需要重建供应商；settings.json 由各会话在 refresh_config 时重新加载
		const runtime = await this.getModelRuntime();
		await runtime.refresh();
		return this.readConfig(name);
	}
}

function toAuthPrompt(prompt: PiAuthPrompt): AuthPrompt {
	if (prompt.type === "select") {
		return {
			type: "select",
			message: prompt.message,
			options: prompt.options.map((o) => ({ id: o.id, label: o.label, description: o.description })),
		};
	}
	return { type: prompt.type, message: prompt.message, placeholder: prompt.placeholder };
}

function toAuthNotice(event: PiAuthEvent): AuthNotice {
	switch (event.type) {
		case "info":
			return { type: "info", message: event.message, links: event.links?.map((l) => ({ url: l.url, label: l.label })) };
		case "auth_url":
			return { type: "auth_url", url: event.url, instructions: event.instructions };
		case "device_code":
			return {
				type: "device_code",
				userCode: event.userCode,
				verificationUri: event.verificationUri,
				expiresInSeconds: event.expiresInSeconds,
			};
		case "progress":
			return { type: "progress", message: event.message };
	}
}
