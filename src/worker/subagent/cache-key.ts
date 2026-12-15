import { createHash } from "node:crypto";
import { normalize, resolve } from "node:path";
import type { AgentConfig, ParentModel, ThinkingLevel } from "./types";

export interface SubagentCacheIdentity {
	agent: Pick<AgentConfig, "name" | "source" | "systemPrompt" | "filePath">;
	tools: readonly string[];
	cwd: string;
	model?: Pick<ParentModel, "provider" | "id" | "baseUrl">;
	thinkingLevel?: ThinkingLevel;
}

function stablePath(path: string): string {
	const normalized = normalize(resolve(path));
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Cache affinity id for the isolated in-memory child session.
 *
 * It is not persisted and never shares conversation state. Only identical agent prompt,
 * tool set, workspace, and model share the provider prompt-cache key, so repeated or
 * parallel invocations can reuse the system/tool prefix instead of starting cold.
 */
export function subagentCacheSessionId(identity: SubagentCacheIdentity): string {
	const payload = {
		version: 1,
		agent: {
			name: identity.agent.name,
			source: identity.agent.source,
			systemPrompt: identity.agent.systemPrompt,
			filePath: stablePath(identity.agent.filePath),
		},
		tools: identity.tools,
		cwd: stablePath(identity.cwd),
		model: identity.model
			? { provider: identity.model.provider, id: identity.model.id, baseUrl: identity.model.baseUrl ?? "" }
			: null,
		thinkingLevel: identity.thinkingLevel ?? "default",
	};
	const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 40);
	return `subagent-${digest}`;
}
