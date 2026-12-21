/** 本地项目 Git 工作台：所有命令由主进程以固定参数执行，界面不拼接 Shell。 */
export interface GitFileChange {
	path: string;
	indexStatus: string;
	worktreeStatus: string;
}

export interface GitBranch {
	name: string;
	current: boolean;
	remote: boolean;
}

export interface GitCommit {
	hash: string;
	shortHash: string;
	parents: string[];
	refs: string[];
	subject: string;
	author: string;
	date: string;
}

export interface GitStatus {
	isRepo: boolean;
	root: string;
	branch: string;
	detached: boolean;
	ahead: number;
	behind: number;
	files: GitFileChange[];
	branches: GitBranch[];
	remotes: string[];
}

export interface GitWorktreeInfo {
	path: string;
	branch: string;
	head: string;
	bare: boolean;
	detached: boolean;
	locked: boolean;
	prunable: boolean;
	/** 是否为主工作树（当前项目仓库根） */
	main: boolean;
}

export interface GitMethods {
	"git.status": { params: { projectId: string }; result: GitStatus };
	"git.log": { params: { projectId: string; limit?: number }; result: GitCommit[] };
	"git.diff": { params: { projectId: string; path?: string; staged?: boolean; commit?: string }; result: string };
	"git.stage": { params: { projectId: string; paths: string[] }; result: GitStatus };
	"git.unstage": { params: { projectId: string; paths: string[] }; result: GitStatus };
	"git.discard": { params: { projectId: string; paths: string[] }; result: GitStatus };
	"git.commit": { params: { projectId: string; message: string }; result: GitStatus };
	"git.checkout": { params: { projectId: string; branch: string }; result: GitStatus };
	"git.fetch": { params: { projectId: string }; result: GitStatus };
	"git.pull": { params: { projectId: string }; result: GitStatus };
	"git.push": { params: { projectId: string }; result: GitStatus };
	"git.worktrees": { params: { projectId: string }; result: GitWorktreeInfo[] };
	"git.worktreeCreate": { params: { projectId: string; branch: string }; result: GitWorktreeInfo };
	"git.worktreeRemove": { params: { projectId: string; path: string; force?: boolean }; result: GitWorktreeInfo[] };
}
