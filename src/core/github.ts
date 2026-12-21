import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type {
	GithubIssue, GithubIssueDetail, GithubLabel, GithubMergeMethod, GithubMethods, GithubReviewEvent, GithubPull, GithubPullDetail, GithubPullFile, GithubRepo, GithubStatus, GithubUser,
} from "@shared/github";
import { getFloworkDataDir } from "./paths";

export interface GithubProject { path: string; hostId?: string; missing?: boolean }
export interface GithubSecrets { available(): boolean; encrypt(plain: string): string; decrypt(cipherBase64: string): string }
type LookupProject = (id: string) => Promise<GithubProject | undefined>;

const ENC_PREFIX = "enc:v1:";

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function parseGithubRemote(remote: string): { owner: string; repo: string; url: string } | null {
	const text = remote.trim();
	let owner = "", repo = "", url = "";
	let match = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(text);
	if (match) {
		owner = match[1] ?? ""; repo = match[2] ?? ""; url = `https://github.com/${owner}/${repo}`;
	} else {
		match = /^(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(text);
		if (match) { owner = match[1] ?? ""; repo = match[2] ?? ""; url = `https://github.com/${owner}/${repo}`; }
	}
	if (!owner || !repo || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
	return { owner, repo, url };
}

async function remoteUrl(projectPath: string): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("git", ["config", "--get", "remote.origin.url"], { cwd: projectPath, timeout: 8000, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
			if (error) reject(new Error("当前项目没有名为 origin 的 Git 远程地址。"));
			else resolve(stdout.trim());
		});
	});
}

function mapUser(raw: unknown): GithubUser | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const value = raw as Record<string, unknown>;
	if (typeof value.login !== "string" || !value.login) return undefined;
	return {
		login: value.login,
		...(typeof value.name === "string" && value.name ? { name: value.name } : {}),
		...(typeof value.avatar_url === "string" ? { avatarUrl: value.avatar_url } : {}),
		...(typeof value.html_url === "string" ? { htmlUrl: value.html_url } : {}),
	};
}

function mapLabels(raw: unknown): GithubLabel[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((item) => {
		if (!item || typeof item !== "object") return [];
		const label = item as Record<string, unknown>;
		return typeof label.name === "string" ? [{ name: label.name, color: typeof label.color === "string" ? label.color : "888888" }] : [];
	});
}

function clampBody(value: unknown): string {
	return typeof value === "string" ? value.slice(0, 60_000) : "";
}

export class GithubService {
	private token: string | undefined;
	private tokenLoaded = false;
	private encFailed = false;
	readonly apiBase = process.env.FLOWORK_GITHUB_API_BASE || "https://api.github.com";
	private readonly file = join(getFloworkDataDir(), "github.json");

	constructor(
		private readonly lookupProject: LookupProject,
		private readonly secrets?: GithubSecrets,
		private readonly fetchImpl: typeof fetch = fetch,
	) {}

	private canEncrypt(): boolean {
		try { return !!this.secrets?.available(); } catch { return false; }
	}

	private async loadToken(): Promise<void> {
		if (this.tokenLoaded) return;
		this.tokenLoaded = true;
		try {
			const raw = JSON.parse(await readFile(this.file, "utf8")) as { token?: unknown; tokenEnc?: unknown };
			if (typeof raw.tokenEnc === "string" && raw.tokenEnc.startsWith(ENC_PREFIX)) {
				if (this.secrets && this.canEncrypt()) {
					try { this.token = this.secrets.decrypt(raw.tokenEnc.slice(ENC_PREFIX.length)); }
					catch { this.encFailed = true; }
				} else {
					this.encFailed = true;
				}
			} else if (typeof raw.token === "string" && raw.token.trim()) {
				this.token = raw.token.trim();
				if (this.canEncrypt()) await this.persistToken().catch(() => undefined);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("[flowork] GitHub 配置读取失败", errorText(error));
		}
	}

	private async persistToken(): Promise<void> {
		await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
		let data: Record<string, string> = {};
		if (this.token) {
			if (this.secrets && this.canEncrypt()) data = { tokenEnc: ENC_PREFIX + this.secrets.encrypt(this.token) };
			else data = { token: this.token };
		}
		await writeFile(this.file, `${JSON.stringify(data, null, "\t")}\n`, { encoding: "utf8", mode: 0o600 });
	}

	private async authorizedFetch(path: string, token = this.token, init: RequestInit = {}): Promise<unknown> {
		const headers: Record<string, string> = {
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
			"User-Agent": "FloWork",
			...(init.body ? { "Content-Type": "application/json" } : {}),
		};
		if (token) headers.Authorization = `Bearer ${token}`;
		let response: Response;
		try {
			response = await this.fetchImpl(`${this.apiBase}${path}`, { ...init, headers, signal: AbortSignal.timeout(init.method === "POST" ? 60_000 : 20_000) });
		} catch (error) {
			throw new Error(`无法连接 GitHub：${errorText(error)}`);
		}
		if (!response.ok) {
			let message = "";
			try {
				const body = await response.json() as { message?: unknown };
				if (typeof body.message === "string") message = body.message;
			} catch { /* ignore */ }
			if (response.status === 401) throw new Error("GitHub Token 无效或已过期，请重新配置。");
			if (response.status === 403 && /rate limit/i.test(message)) throw new Error("GitHub API 已达到速率限制，请稍后重试或配置 Token。");
			if (response.status === 404) throw new Error("GitHub 仓库或资源不存在，或当前 Token 没有访问权限。");
			throw new Error(`GitHub API 请求失败（${response.status}${message ? `：${message.slice(0, 160)}` : ""}）`);
		}
		return response.json() as Promise<unknown>;
	}

	private async projectRepo(projectId: string): Promise<{ root: string; owner: string; repo: string; url: string; remote: string }> {
		const project = await this.lookupProject(projectId);
		if (!project) throw new Error("未找到项目。");
		if (project.hostId) throw new Error("GitHub 工作台仅支持本地项目。");
		if (project.missing) throw new Error("项目目录不存在。");
		const remote = await remoteUrl(project.path);
		const parsed = parseGithubRemote(remote);
		if (!parsed) throw new Error("origin 不是 github.com 仓库地址（例如 https://github.com/owner/repo.git）。");
		return { root: project.path, ...parsed, remote };
	}

	async status(projectId: string): Promise<GithubStatus> {
		await this.loadToken();
		const base: GithubStatus = { configured: !!this.token, tokenStored: !!this.token };
		if (this.encFailed) base.error = "系统中保存的 GitHub Token 无法解密，请重新配置。";
		try {
			const target = await this.projectRepo(projectId);
			base.remoteUrl = target.url;
			base.repo = { owner: target.owner, name: target.repo, fullName: `${target.owner}/${target.repo}`, htmlUrl: target.url, defaultBranch: "main", private: false, stars: 0, openIssues: 0 };
			let repoError: unknown;
			const repoRaw = await this.authorizedFetch(`/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`).catch((error) => {
				if (this.token) throw error;
				repoError = error;
				return null;
			});
			if (repoRaw && typeof repoRaw === "object") {
				const raw = repoRaw as Record<string, unknown>;
				base.repo = {
					owner: target.owner, name: target.repo,
					fullName: typeof raw.full_name === "string" ? raw.full_name : `${target.owner}/${target.repo}`,
					description: typeof raw.description === "string" ? raw.description : undefined,
					htmlUrl: typeof raw.html_url === "string" ? raw.html_url : target.url,
					defaultBranch: typeof raw.default_branch === "string" ? raw.default_branch : "main",
					private: raw.private === true,
					stars: typeof raw.stargazers_count === "number" ? raw.stargazers_count : 0,
					openIssues: typeof raw.open_issues_count === "number" ? raw.open_issues_count : 0,
				};
			} else if (repoError) base.error = errorText(repoError);
			if (this.token) {
				try {
					const user = mapUser(await this.authorizedFetch("/user"));
					if (user) base.user = user;
				} catch (error) { base.error = errorText(error); }
			}
		} catch (error) {
			if (!base.error) base.error = errorText(error);
		}
		return base;
	}

	async saveToken(projectId: string | undefined, raw: unknown): Promise<GithubStatus | { user: GithubUser }> {
		if (typeof raw !== "string" || !raw.trim() || raw.length > 500) throw new Error("请填写有效的 GitHub Personal Access Token。");
		const token = raw.trim();
		const rawUser = await this.authorizedFetch("/user", token);
		const user = mapUser(rawUser);
		if (!user) throw new Error("GitHub Token 校验失败。");
		this.token = token;
		this.tokenLoaded = true;
		this.encFailed = false;
		await this.persistToken();
		if (projectId) return this.status(projectId);
		return { user };
	}

	async comment(projectId: string, number: unknown, rawBody: unknown): Promise<null> {
		await this.loadToken();
		if (!this.token) throw new Error("发布 GitHub 评论需要先配置 GitHub Token。");
		const target = await this.projectRepo(projectId);
		const n = Number(number);
		if (!Number.isInteger(n) || n <= 0) throw new Error("无效的 Issue / PR 编号。");
		if (typeof rawBody !== "string" || !rawBody.trim() || rawBody.length > 60_000) throw new Error("评论内容需为 1–60000 个字符。");
		await this.authorizedFetch(`/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/issues/${n}/comments`, this.token, { method: "POST", body: JSON.stringify({ body: rawBody.trim() }) });
		return null;
	}

	async updateIssue(projectId: string, number: unknown, rawState: unknown): Promise<null> {
		await this.loadToken();
		if (!this.token) throw new Error("修改 GitHub Issue 需要先配置 GitHub Token。");
		const target = await this.projectRepo(projectId);
		const n = Number(number);
		if (!Number.isInteger(n) || n <= 0) throw new Error("无效的 Issue 编号。");
		if (rawState !== "open" && rawState !== "closed") throw new Error("无效的 Issue 状态。");
		await this.authorizedFetch(`/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/issues/${n}`, this.token, { method: "PATCH", body: JSON.stringify({ state: rawState }) });
		return null;
	}

	async addLabels(projectId: string, number: unknown, rawLabels: unknown): Promise<null> {
		await this.loadToken();
		if (!this.token) throw new Error("修改 GitHub 标签需要先配置 GitHub Token。");
		const target = await this.projectRepo(projectId);
		const n = Number(number);
		if (!Number.isInteger(n) || n <= 0) throw new Error("无效的 Issue 编号。");
		if (!Array.isArray(rawLabels) || rawLabels.length === 0 || rawLabels.length > 20) throw new Error("请提供 1–20 个标签。");
		const labels = [...new Set(rawLabels.map((item) => typeof item === "string" ? item.trim() : "").filter(Boolean))];
		if (!labels.length || labels.some((label) => label.length > 50)) throw new Error("标签名需为 1–50 个字符。");
		await this.authorizedFetch(`/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/issues/${n}/labels`, this.token, { method: "POST", body: JSON.stringify({ labels }) });
		return null;
	}

	async reviewPull(projectId: string, number: unknown, rawEvent: unknown, rawBody: unknown): Promise<null> {
		await this.loadToken();
		if (!this.token) throw new Error("提交 Pull Request 审查需要先配置 GitHub Token。");
		const target = await this.projectRepo(projectId);
		const n = Number(number);
		if (!Number.isInteger(n) || n <= 0) throw new Error("无效的 PR 编号。");
		if (rawEvent !== "COMMENT" && rawEvent !== "APPROVE" && rawEvent !== "REQUEST_CHANGES") throw new Error("无效的审查结论。");
		if (typeof rawBody !== "string" || rawBody.length > 60_000) throw new Error("审查内容不能超过 60000 个字符。");
		const body = rawBody.trim();
		if (!body && rawEvent !== "APPROVE") throw new Error("提交评论或请求修改时，审查内容不能为空。");
		await this.authorizedFetch(`/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/pulls/${n}/reviews`, this.token, { method: "POST", body: JSON.stringify({ event: rawEvent as GithubReviewEvent, body }) });
		return null;
	}

	async mergePull(projectId: string, number: unknown, rawMethod: unknown): Promise<{ sha: string }> {
		await this.loadToken();
		if (!this.token) throw new Error("合并 Pull Request 需要先配置 GitHub Token。");
		const target = await this.projectRepo(projectId);
		const n = Number(number);
		if (!Number.isInteger(n) || n <= 0) throw new Error("无效的 PR 编号。");
		if (rawMethod !== "merge" && rawMethod !== "squash" && rawMethod !== "rebase") throw new Error("无效的合并方式。");
		const result = await this.authorizedFetch(`/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/pulls/${n}/merge`, this.token, { method: "PUT", body: JSON.stringify({ merge_method: rawMethod as GithubMergeMethod }) }) as Record<string, unknown>;
		if (result.merged === false) throw new Error(typeof result.message === "string" ? result.message : "GitHub 拒绝了合并请求。");
		return { sha: typeof result.sha === "string" ? result.sha : "" };
	}

	async uploadRelease(projectId: string, tag: string, title: string, body: string, assetPath: string, onLog?: (line: string) => void): Promise<{ htmlUrl: string; id: number; size: number }> {
		await this.loadToken();
		if (!this.token) throw new Error("发布 GitHub Release 需要先配置 GitHub Token。");
		const target = await this.projectRepo(projectId);
		const repoApi = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;
		onLog?.(`创建 GitHub Release ${tag}…`);
		const releaseRaw = await this.authorizedFetch(`${repoApi}/releases`, this.token, { method: "POST", body: JSON.stringify({ tag_name: tag, name: title, body, draft: true, prerelease: false }) }) as Record<string, unknown>;
		const releaseId = Number(releaseRaw.id);
		const uploadTemplate = typeof releaseRaw.upload_url === "string" ? releaseRaw.upload_url : "";
		if (!Number.isInteger(releaseId) || !uploadTemplate) throw new Error("GitHub 返回的 Release 信息不完整。");
		const assetName = basename(assetPath);
		const asset = await readFile(assetPath);
		const uploadUrl = uploadTemplate.replace(/{[^}]*}$/, "") + `?name=${encodeURIComponent(assetName)}`;
		onLog?.(`上传安装包 ${assetName}（${(asset.length / 1024 / 1024).toFixed(1)} MB）…`);
		let uploadResponse: Response;
		try {
			uploadResponse = await this.fetchImpl(uploadUrl, {
				method: "POST",
				headers: { Authorization: `Bearer ${this.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "FloWork", "Content-Type": "application/octet-stream", "Content-Length": String(asset.length) },
				body: asset,
				signal: AbortSignal.timeout(600_000),
			});
		} catch (error) { throw new Error(`上传安装包失败：${errorText(error)}`); }
		if (!uploadResponse.ok) {
			let detail = "";
			try { const parsed = await uploadResponse.json() as { message?: unknown }; if (typeof parsed.message === "string") detail = parsed.message.slice(0, 160); } catch { /* ignore */ }
			throw new Error(`上传安装包失败（${uploadResponse.status}${detail ? `：${detail}` : ""}）`);
		}
		const uploaded = await uploadResponse.json().catch(() => ({})) as Record<string, unknown>;
		if (typeof uploaded.size === "number" && uploaded.size !== asset.length) throw new Error("上传后的安装包大小校验失败。");
		const published = await this.authorizedFetch(`${repoApi}/releases/${releaseId}`, this.token, { method: "PATCH", body: JSON.stringify({ draft: false, make_latest: "true" }) }) as Record<string, unknown>;
		return { htmlUrl: typeof published.html_url === "string" ? published.html_url : `https://github.com/${target.owner}/${target.repo}/releases/tag/${tag}`, id: releaseId, size: asset.length };
	}

	async clearToken(): Promise<null> {
		this.token = undefined;
		this.tokenLoaded = true;
		this.encFailed = false;
		await this.persistToken();
		return null;
	}

	private mapIssue(raw: Record<string, unknown>): GithubIssue {
		return {
			number: Number(raw.number),
			title: String(raw.title ?? ""),
			state: raw.state === "closed" ? "closed" : "open",
			user: mapUser(raw.user),
			labels: mapLabels(raw.labels),
			comments: typeof raw.comments === "number" ? raw.comments : 0,
			createdAt: String(raw.created_at ?? ""),
			updatedAt: String(raw.updated_at ?? ""),
			htmlUrl: String(raw.html_url ?? ""),
			isPullRequest: !!raw.pull_request,
		};
	}

	private mapPull(raw: Record<string, unknown>): GithubPull {
		const head = raw.head && typeof raw.head === "object" ? raw.head as Record<string, unknown> : {};
		const base = raw.base && typeof raw.base === "object" ? raw.base as Record<string, unknown> : {};
		return {
			number: Number(raw.number),
			title: String(raw.title ?? ""),
			state: raw.state === "closed" ? "closed" : "open",
			draft: raw.draft === true,
			merged: !!raw.merged || !!raw.merged_at,
			user: mapUser(raw.user),
			headRef: typeof head.ref === "string" ? head.ref : "",
			baseRef: typeof base.ref === "string" ? base.ref : "",
			createdAt: String(raw.created_at ?? ""),
			updatedAt: String(raw.updated_at ?? ""),
			htmlUrl: String(raw.html_url ?? ""),
		};
	}

	async issues(projectId: string, state: unknown = "open"): Promise<GithubIssue[]> {
		await this.loadToken();
		const target = await this.projectRepo(projectId);
		const filter = state === "closed" || state === "all" ? state : "open";
		const data = await this.authorizedFetch(`/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/issues?state=${filter}&per_page=50`);
		if (!Array.isArray(data)) return [];
		return data.filter((item): item is Record<string, unknown> => !!item && typeof item === "object").map((item) => this.mapIssue(item));
	}

	async issue(projectId: string, number: unknown): Promise<GithubIssueDetail> {
		await this.loadToken();
		const target = await this.projectRepo(projectId);
		const n = Number(number);
		if (!Number.isInteger(n) || n <= 0) throw new Error("无效的 Issue 编号。");
		const base = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;
		const raw = await this.authorizedFetch(`${base}/issues/${n}`) as Record<string, unknown>;
		const commentsRaw = await this.authorizedFetch(`${base}/issues/${n}/comments?per_page=100`).catch(() => []);
		const commentsList = Array.isArray(commentsRaw) ? commentsRaw.filter((item): item is Record<string, unknown> => !!item && typeof item === "object").map((item) => ({
			id: Number(item.id), user: mapUser(item.user), body: clampBody(item.body), createdAt: String(item.created_at ?? ""), htmlUrl: typeof item.html_url === "string" ? item.html_url : undefined,
		})) : [];
		return { ...this.mapIssue(raw), body: clampBody(raw.body), commentsList };
	}

	async pulls(projectId: string, state: unknown = "open"): Promise<GithubPull[]> {
		await this.loadToken();
		const target = await this.projectRepo(projectId);
		const filter = state === "closed" || state === "all" ? state : "open";
		const data = await this.authorizedFetch(`/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/pulls?state=${filter}&per_page=50`);
		if (!Array.isArray(data)) return [];
		return data.filter((item): item is Record<string, unknown> => !!item && typeof item === "object").map((item) => this.mapPull(item));
	}

	async pull(projectId: string, number: unknown): Promise<GithubPullDetail> {
		await this.loadToken();
		const target = await this.projectRepo(projectId);
		const n = Number(number);
		if (!Number.isInteger(n) || n <= 0) throw new Error("无效的 PR 编号。");
		const base = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;
		const raw = await this.authorizedFetch(`${base}/pulls/${n}`) as Record<string, unknown>;
		const filesRaw = await this.authorizedFetch(`${base}/pulls/${n}/files?per_page=100`).catch(() => []);
		const files: GithubPullFile[] = Array.isArray(filesRaw) ? filesRaw.filter((item): item is Record<string, unknown> => !!item && typeof item === "object").map((item) => ({
			filename: String(item.filename ?? ""),
			status: String(item.status ?? "modified"),
			additions: Number(item.additions ?? 0),
			deletions: Number(item.deletions ?? 0),
			...(typeof item.patch === "string" ? { patch: item.patch.slice(0, 20_000) } : {}),
		})) : [];
		const commentsRaw = await this.authorizedFetch(`${base}/issues/${n}/comments?per_page=100`).catch(() => []);
		const commentsList = Array.isArray(commentsRaw) ? commentsRaw.filter((item): item is Record<string, unknown> => !!item && typeof item === "object").map((item) => ({
			id: Number(item.id), user: mapUser(item.user), body: clampBody(item.body), createdAt: String(item.created_at ?? ""), htmlUrl: typeof item.html_url === "string" ? item.html_url : undefined,
		})) : [];
		return {
			...this.mapPull(raw),
			body: clampBody(raw.body),
			commentsList,
			additions: Number(raw.additions ?? 0),
			deletions: Number(raw.deletions ?? 0),
			changedFiles: Number(raw.changed_files ?? files.length),
			files,
		};
	}
}

export type { GithubMethods };
