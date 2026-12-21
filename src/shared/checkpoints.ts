/** AI 修改检查点：在 write / edit 执行前保存原文件，支持按轮恢复。 */
export interface CheckpointFile {
	/** 相对于会话工作目录的路径 */
	path: string;
	existed: boolean;
}

export interface CheckpointSummary {
	id: string;
	sessionId: string;
	createdAt: number;
	title: string;
	files: CheckpointFile[];
}

export interface CheckpointRestoreResult {
	restored: number;
	removed: number;
	safetyCheckpointId: string | null;
}

export interface CheckpointMethods {
	"checkpoints.list": { params: { sessionId: string }; result: CheckpointSummary[] };
	"checkpoints.restore": { params: { projectId: string; sessionId: string; checkpointId: string }; result: CheckpointRestoreResult };
}
