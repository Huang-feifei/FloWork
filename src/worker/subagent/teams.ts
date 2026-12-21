import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AgentTeamMember } from "@shared/agents";

export interface RuntimeTeam {
	name: string;
	description: string;
	members: AgentTeamMember[];
}

/** 读取智能体中心保存的用户级团队配置；损坏的条目跳过，不阻断会话。 */
export function loadTeams(): RuntimeTeam[] {
	try {
		const raw = JSON.parse(readFileSync(join(getAgentDir(), "teams.json"), "utf8")) as { teams?: unknown };
		if (!Array.isArray(raw.teams)) return [];
		const out: RuntimeTeam[] = [];
		for (const item of raw.teams) {
			if (!item || typeof item !== "object") continue;
			const team = item as Record<string, unknown>;
			if (typeof team.name !== "string" || !team.name.trim() || !Array.isArray(team.members)) continue;
			const members: AgentTeamMember[] = [];
			for (const member of team.members) {
				if (!member || typeof member !== "object") continue;
				const value = member as Record<string, unknown>;
				if (typeof value.agent !== "string" || !value.agent.trim()) continue;
				members.push({
					agent: value.agent.trim(),
					...(typeof value.role === "string" && value.role.trim() ? { role: value.role.trim() } : {}),
					...(typeof value.instruction === "string" && value.instruction.trim() ? { instruction: value.instruction.trim() } : {}),
				});
			}
			if (members.length > 0) out.push({ name: team.name.trim(), description: typeof team.description === "string" ? team.description : "", members });
		}
		return out;
	} catch {
		return [];
	}
}
