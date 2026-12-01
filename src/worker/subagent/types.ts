import type { SubagentControls } from "./control";
import type {
	AgentSession,
	AgentToolUpdateCallback,
	ExtensionToolContext,
	ModelRuntime,
} from "@earendil-works/pi-coding-agent";

export type AgentSource = "user" | "project";
export type AgentScope = "user" | "project" | "both";
import type {
	SubagentMode,
	SubagentToolCall,
	SubagentUsage,
	SubagentResult,
	SubagentDetails,
} from "@shared/protocol";

export type { SubagentMode, SubagentToolCall, SubagentUsage, SubagentResult, SubagentDetails };
export type ThinkingLevel = AgentSession["thinkingLevel"];
export type ParentModel = NonNullable<ExtensionToolContext["model"]>;

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	systemPrompt: string;
	source: AgentSource;
	filePath: string;
}

export interface AgentDiscovery {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

export interface SubagentHost {
	/** 复用主会话的 ModelRuntime，确保认证、模型目录和供应商配置一致。 */
	getModelRuntime(): ModelRuntime;
	controls?: SubagentControls;
}

export interface SubagentTask {
	agent: string;
	task: string;
	cwd?: string;
}

export interface SubagentChainStep extends SubagentTask {}

export interface RunStepOptions {
	/** 在本次调用中的稳定位置，用来独立取消同名代理任务。 */
	taskIndex?: number;
	agentName: string;
	task: string;
	cwd?: string;
	step?: number;
	onUpdate?: AgentToolUpdateCallback<SubagentDetails>;
	makeDetails: (results: SubagentResult[]) => SubagentDetails;
}

export type RunStep = (options: RunStepOptions) => Promise<SubagentResult>;

export interface RunAgentOptions {
	ctx: ExtensionToolContext;
	host: SubagentHost;
	agents: AgentConfig[];
	agentName: string;
	task: string;
	cwd: string | undefined;
	step: number | undefined;
	/** agent 文件没有写 model 时的全局默认模型 */
	defaultModel?: string;
	signal: AbortSignal | undefined;
	onUpdate: AgentToolUpdateCallback<SubagentDetails> | undefined;
	makeDetails: (results: SubagentResult[]) => SubagentDetails;
}
