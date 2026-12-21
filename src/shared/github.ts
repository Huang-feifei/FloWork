/** GitHub 工作台：根据本地项目的 GitHub 远程仓库读取 Issue / PR 与文件差异。Token 由主进程保管，不下发到界面。 */
export interface GithubUser { login: string; name?: string; avatarUrl?: string; htmlUrl?: string }
export interface GithubLabel { name: string; color: string }
export interface GithubRepo {
	owner: string;
	name: string;
	fullName: string;
	description?: string;
	htmlUrl: string;
	defaultBranch: string;
	private: boolean;
	stars: number;
	openIssues: number;
}
export interface GithubStatus {
	configured: boolean;
	tokenStored: boolean;
	remoteUrl?: string;
	user?: GithubUser;
	repo?: GithubRepo;
	error?: string;
}
export interface GithubIssue {
	number: number;
	title: string;
	state: "open" | "closed";
	user?: GithubUser;
	labels: GithubLabel[];
	comments: number;
	createdAt: string;
	updatedAt: string;
	htmlUrl: string;
	isPullRequest: boolean;
}
export interface GithubIssueDetail extends GithubIssue {
	body: string;
	commentsList: Array<{ id: number; user?: GithubUser; body: string; createdAt: string; htmlUrl?: string }>;
}
export interface GithubPull {
	number: number;
	title: string;
	state: "open" | "closed";
	draft: boolean;
	merged: boolean;
	user?: GithubUser;
	headRef: string;
	baseRef: string;
	createdAt: string;
	updatedAt: string;
	htmlUrl: string;
}
export interface GithubPullFile { filename: string; status: string; additions: number; deletions: number; patch?: string }
export interface GithubPullDetail extends GithubPull {
	body: string;
	commentsList: Array<{ id: number; user?: GithubUser; body: string; createdAt: string; htmlUrl?: string }>;
	additions: number;
	deletions: number;
	changedFiles: number;
	files: GithubPullFile[];
}
export type GithubReviewEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
export type GithubMergeMethod = "merge" | "squash" | "rebase";

export interface GithubMethods {
	"github.status": { params: { projectId: string }; result: GithubStatus };
	"github.saveToken": { params: { projectId?: string; token: string }; result: GithubStatus | { user: GithubUser } };
	"github.clearToken": { params: undefined; result: null };
	"github.issues": { params: { projectId: string; state?: "open" | "closed" | "all" }; result: GithubIssue[] };
	"github.issue": { params: { projectId: string; number: number }; result: GithubIssueDetail };
	"github.pulls": { params: { projectId: string; state?: "open" | "closed" | "all" }; result: GithubPull[] };
	"github.pull": { params: { projectId: string; number: number }; result: GithubPullDetail };
	"github.comment": { params: { projectId: string; number: number; body: string }; result: null };
	"github.updateIssue": { params: { projectId: string; number: number; state: "open" | "closed" }; result: null };
	"github.addLabels": { params: { projectId: string; number: number; labels: string[] }; result: null };
	"github.reviewPull": { params: { projectId: string; number: number; event: GithubReviewEvent; body: string }; result: null };
	"github.mergePull": { params: { projectId: string; number: number; method: GithubMergeMethod }; result: { sha: string } };
}
