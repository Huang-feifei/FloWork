/** 本地发版中心：版本号/更新日志、构建安装包、Git 提交标签推送与 GitHub Release 上传。 */
export interface ReleaseGithubInfo {
	configured: boolean;
	repo?: string;
	user?: string;
}
export interface ReleaseInspect {
	projectId: string;
	name: string;
	version: string;
	nextPatch: string;
	branch: string;
	dirtyCount: number;
	remoteUrl?: string;
	changelogFound: boolean;
	hasBuildScript: boolean;
	hasElectronBuilder: boolean;
	github: ReleaseGithubInfo;
}
export interface ReleaseJob {
	id: string;
	projectId: string;
	version: string;
	status: "running" | "ok" | "error";
	step: string;
	logs: Array<{ at: number; text: string }>;
	artifact?: string;
	error?: string;
	startedAt: number;
	finishedAt?: number;
}
export interface ReleaseStartInput {
	projectId: string;
	version: string;
	notes: string;
	updateVersion: boolean;
	updateChangelog: boolean;
	build: boolean;
	gitCommit: boolean;
	createTag: boolean;
	pushRemote: boolean;
	githubRelease: boolean;
}
export interface ReleaseMethods {
	"release.inspect": { params: { projectId: string }; result: ReleaseInspect };
	"release.bump": { params: { projectId: string; version: string; notes?: string }; result: ReleaseInspect };
	"release.start": { params: { input: ReleaseStartInput }; result: ReleaseJob };
	"release.status": { params: { projectId: string }; result: ReleaseJob | null };
}
