/** 智能体中心：管理用户级和项目级子代理定义（Markdown + frontmatter）。 */
export type AgentScopeSource = "user" | "project";
export interface AgentDefinition {
	/** 文件标识（不含路径） */
	id: string;
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	systemPrompt: string;
	source: AgentScopeSource;
	/** 实际文件路径；项目级使用相对项目根路径 */
	path: string;
	updatedAt: number;
}
export interface AgentInput {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	systemPrompt: string;
}
export interface AgentTeamMember {
	agent: string;
	role?: string;
	instruction?: string;
}

export interface AgentTeam {
	id: string;
	name: string;
	description: string;
	members: AgentTeamMember[];
	updatedAt: number;
}

export interface AgentTeamInput {
	name: string;
	description: string;
	members: AgentTeamMember[];
}

export interface AgentMethods {
	"agents.list": { params: { projectId?: string }; result: AgentDefinition[] };
	"agents.create": { params: { projectId?: string; source: AgentScopeSource; input: AgentInput }; result: AgentDefinition };
	"agents.update": { params: { projectId?: string; source: AgentScopeSource; id: string; input: AgentInput }; result: AgentDefinition };
	"agents.remove": { params: { projectId?: string; source: AgentScopeSource; id: string }; result: null };
	"teams.list": { params: undefined; result: AgentTeam[] };
	"teams.save": { params: { id?: string; input: AgentTeamInput }; result: AgentTeam[] };
	"teams.remove": { params: { id: string }; result: AgentTeam[] };
}
