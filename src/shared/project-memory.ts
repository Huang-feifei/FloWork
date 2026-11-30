/** 项目记忆是用户审核过的项目资料，不是工作流授权或系统指令。 */
export const MAX_PROJECT_MEMORY_CHARS = 16_000;
export interface ProjectMemory {
	content: string;
	/** 乐观并发版本；未保存过的记忆为 ""，清空也会产生新版本。 */
	revision: string;
	updatedAt: string | null;
}

export interface ProjectMemoryMethods {
	"memory.get": { params: { root: string }; result: ProjectMemory };
	"memory.save": { params: { root: string; content: string; expectedRevision: string }; result: ProjectMemory };
}
