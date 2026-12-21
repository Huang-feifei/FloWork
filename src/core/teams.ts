import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentTeam, AgentTeamInput, AgentTeamMember } from "@shared/agents";
import { getPiAgentDir } from "./paths";

const MAX_TEAMS = 50;
const MAX_MEMBERS = 8;
const FILE = () => join(getPiAgentDir(), "teams.json");

function validateMember(raw: unknown): AgentTeamMember {
	if (!raw || typeof raw !== "object") throw new Error("团队成员格式无效。");
	const item = raw as Record<string, unknown>;
	const agent = typeof item.agent === "string" ? item.agent.trim() : "";
	if (!agent || agent.length > 80) throw new Error("团队成员需要选择一个有效智能体。");
	const role = typeof item.role === "string" ? item.role.trim() : "";
	const instruction = typeof item.instruction === "string" ? item.instruction.trim() : "";
	if (role.length > 200 || instruction.length > 1000) throw new Error("团队角色或分工说明过长。");
	return { agent, ...(role ? { role } : {}), ...(instruction ? { instruction } : {}) };
}

function validateInput(raw: AgentTeamInput): AgentTeamInput {
	if (!raw || typeof raw !== "object") throw new Error("无效的团队配置。");
	const name = typeof raw.name === "string" ? raw.name.trim() : "";
	if (!name || name.length > 60) throw new Error("团队名称需为 1–60 个字符。");
	const description = typeof raw.description === "string" ? raw.description.trim() : "";
	if (!description || description.length > 300) throw new Error("团队描述需为 1–300 个字符。");
	if (!Array.isArray(raw.members) || raw.members.length === 0) throw new Error("团队至少需要一名成员。");
	if (raw.members.length > MAX_MEMBERS) throw new Error(`团队最多 ${MAX_MEMBERS} 名成员。`);
	const members = raw.members.map(validateMember);
	return { name, description, members };
}

export class TeamStore {
	private async read(): Promise<AgentTeam[]> {
		try {
			const raw = JSON.parse(await readFile(FILE(), "utf8")) as { teams?: unknown };
			if (!Array.isArray(raw.teams)) return [];
			return raw.teams.filter((item): item is AgentTeam => !!item && typeof item === "object"
				&& typeof (item as AgentTeam).id === "string" && typeof (item as AgentTeam).name === "string"
				&& typeof (item as AgentTeam).description === "string" && Array.isArray((item as AgentTeam).members)
				&& typeof (item as AgentTeam).updatedAt === "number").slice(0, MAX_TEAMS);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("[flowork] 团队配置读取失败", error instanceof Error ? error.message : String(error));
			return [];
		}
	}

	private async write(teams: AgentTeam[]): Promise<void> {
		const file = FILE();
		await mkdir(dirname(file), { recursive: true, mode: 0o700 });
		await writeFile(file, `${JSON.stringify({ version: 1, teams: teams.slice(0, MAX_TEAMS) }, null, "\t")}\n`, { encoding: "utf8", mode: 0o600 });
	}

	async list(): Promise<AgentTeam[]> {
		return this.read();
	}

	async save(id: string | undefined, raw: AgentTeamInput): Promise<AgentTeam[]> {
		const input = validateInput(raw);
		const teams = await this.read();
		if (id) {
			const existing = teams.find((team) => team.id === id);
			if (!existing) throw new Error("团队不存在。");
		}
		const duplicate = teams.find((team) => team.name.toLowerCase() === input.name.toLowerCase() && team.id !== id);
		if (duplicate) throw new Error(`团队名称「${input.name}」已存在。`);
		const now = Date.now();
		const team: AgentTeam = { id: id ?? randomUUID(), name: input.name, description: input.description, members: input.members, updatedAt: now };
		const next = id ? teams.map((item) => item.id === id ? team : item) : [team, ...teams];
		await this.write(next);
		return next;
	}

	async remove(id: string): Promise<AgentTeam[]> {
		const teams = await this.read();
		const next = teams.filter((team) => team.id !== id);
		if (next.length === teams.length) throw new Error("团队不存在。");
		await this.write(next);
		return next;
	}
}
