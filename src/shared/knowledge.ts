/** 本地项目知识库：项目目录下的 `.flowork/knowledge/*.md`，可供会话和 Git 管理。 */
export interface KnowledgeDocSummary {
	name: string;
	/** 相对项目根的路径，例如 `.flowork/knowledge/接口规范.md` */
	path: string;
	size: number;
	updatedAt: number;
	excerpt: string;
}

export interface KnowledgeDoc extends KnowledgeDocSummary {
	content: string;
}

export interface KnowledgeSearchMatch {
	line: number;
	text: string;
}

export interface KnowledgeSearchItem extends KnowledgeDocSummary {
	score: number;
	matches: KnowledgeSearchMatch[];
}

export interface KnowledgeSearchResult {
	query: string;
	total: number;
	items: KnowledgeSearchItem[];
}

export interface KnowledgeMethods {
	"knowledge.list": { params: { projectId: string }; result: KnowledgeDocSummary[] };
	"knowledge.read": { params: { projectId: string; name: string }; result: KnowledgeDoc };
	"knowledge.create": { params: { projectId: string; name: string; content?: string }; result: KnowledgeDoc };
	"knowledge.save": { params: { projectId: string; name: string; content: string }; result: KnowledgeDoc };
	"knowledge.remove": { params: { projectId: string; name: string }; result: null };
	"knowledge.search": { params: { projectId: string; query: string; limit?: number }; result: KnowledgeSearchResult };
}
