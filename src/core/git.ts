import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { GitBranch, GitCommit, GitFileChange, GitMethods, GitStatus, GitWorktreeInfo } from "@shared/git";

type ProjectLookup = (id: string) => Promise<{ path: string; hostId?: string; missing?: boolean } | undefined>;

interface ProjectRef { id: string; root: string; realRoot?: string }

const TIMEOUT = 30_000;

function gitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return { ...process.env, ...extra, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", GIT_OPTIONAL_LOCKS: "1", LC_ALL: "C" };
}

function gitError(error: NodeJS.ErrnoException & { killed?: boolean }, stderr: string, stdout: string): Error {
	const detail = `${stderr || stdout}`.trim().split(/\r?\n/).slice(-4).join("\n");
	if (error.code === "ENOENT") return new Error("未找到 Git，请确认已安装 Git 并加入 PATH。");
	if (error.killed) return new Error("Git 操作超时，请检查网络或仓库状态。");
	if (/not a git repository/i.test(detail)) return new Error("当前项目不是 Git 仓库。");
	return new Error(detail ? detail.slice(0, 1600) : `Git 操作失败（${error.code ?? "未知错误"}）`);
}

function runGit(root: string, args: string[], options: { timeout?: number; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
	return new Promise((resolvePromise, reject) => {
		execFile("git", args, {
			cwd: root,
			env: gitEnv(options.env),
			timeout: options.timeout ?? TIMEOUT,
			maxBuffer: 12 * 1024 * 1024,
			windowsHide: true,
			encoding: "utf8",
		}, (error, stdout, stderr) => {
			if (error) reject(gitError(error as NodeJS.ErrnoException, stderr, stdout));
			else resolvePromise(stdout);
		});
	});
}

function checkGitPath(path: string): string {
	if (typeof path !== "string" || !path || path.length > 4096 || path.includes("\0") || path.includes("\\") || isAbsolute(path)) {
		throw new Error("无效的 Git 文件路径。");
	}
	const normalized = path.replace(/^\.\//, "");
	if (!normalized || normalized.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("无效的 Git 文件路径。");
	return normalized;
}

function samePathLocal(a: string, b: string): boolean {
	const canonical = (value: string) => { try { return realpathSync.native(resolve(value)); } catch { return resolve(value); } };
	const left = canonical(a), right = canonical(b);
	return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function checkBranch(branch: string): string {
	if (typeof branch !== "string" || !branch || branch.length > 200 || branch.startsWith("-") || /[\0-\x20~^:?*\\[]/.test(branch) || branch.includes("..") || branch.startsWith("/") || branch.endsWith("/") || branch.includes("//") || branch.endsWith(".") || branch.endsWith(".lock")) throw new Error("无效的分支名称。");
	return branch;
}

function parseFiles(raw: string): GitFileChange[] {
	const parts = raw.split("\0");
	const files: GitFileChange[] = [];
	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i];
		if (!entry || entry.startsWith("#")) continue;
		if (entry.length < 4) continue;
		const indexStatus = entry[0] ?? " ";
		const worktreeStatus = entry[1] ?? " ";
		const path = entry.slice(3);
		if (!path) continue;
		// -z 模式下重命名的原路径是下一个独立字段。
		if (indexStatus === "R" || indexStatus === "C" || worktreeStatus === "R" || worktreeStatus === "C") i += 1;
		files.push({ path, indexStatus, worktreeStatus });
	}
	return files;
}

function parseBranches(raw: string): GitBranch[] {
	return raw.split(/\r?\n/).filter(Boolean).map((line) => {
		const [name, head] = line.split("\0");
		if (!name) return null;
		return { name, current: head === "*", remote: name.startsWith("remotes/") };
	}).filter((item): item is GitBranch => item !== null);
}

function parseLog(raw: string): GitCommit[] {
	return raw.split("\x1e").map((record) => record.trim()).filter(Boolean).map((record) => {
		const [hash = "", shortHash = "", parents = "", refs = "", subject = "", author = "", date = ""] = record.split("\0");
		return {
			hash, shortHash,
			parents: parents.split(" ").filter(Boolean),
			refs: refs.split(",").map((r) => r.trim()).filter(Boolean),
			subject, author, date,
		};
	});
}

export class GitService {
	constructor(private readonly lookupProject: ProjectLookup) {}

	private async project(projectId: string): Promise<ProjectRef> {
		const project = await this.lookupProject(projectId);
		if (!project) throw new Error("未找到项目。");
		if (project.hostId) throw new Error("Git 工作台仅支持本地项目，暂不支持 SSH 项目。");
		if (project.missing) throw new Error("项目目录不存在。");
		return { id: projectId, root: project.path };
	}

	private async repo(projectId: string): Promise<ProjectRef> {
		const project = await this.project(projectId);
		try {
			const top = (await runGit(project.root, ["rev-parse", "--show-toplevel"])).trim();
			return { ...project, root: resolve(top) };
		} catch (error) {
			if (/未找到 Git|不是 Git 仓库/.test(error instanceof Error ? error.message : "")) throw error;
			throw new Error("当前项目不是 Git 仓库。");
		}
	}

	async status(projectId: string): Promise<GitStatus> {
		const project = await this.project(projectId);
		let repo: ProjectRef;
		try { repo = await this.repo(projectId); } catch (error) {
			if (/不是 Git 仓库/.test(error instanceof Error ? error.message : "")) {
				return { isRepo: false, root: project.root, branch: "", detached: false, ahead: 0, behind: 0, files: [], branches: [], remotes: [] };
			}
			throw error;
		}
		const raw = await runGit(repo.root, ["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all"]);
		const parts = raw.split("\0");
		const header = parts.find((line) => line.startsWith("## "));
		const branchHead = parts.find((line) => line.startsWith("# branch.head "));
		const ab = parts.find((line) => line.startsWith("# branch.ab "));
		const oid = parts.find((line) => line.startsWith("# branch.oid "))?.split(" ")[1];
		let branch = branchHead?.slice("# branch.head ".length) ?? "";
		let detached = branch === "(detached)";
		let ahead = 0;
		let behind = 0;
		if (header) {
			const value = header.slice(3).trim();
			ahead = Number(value.match(/\bahead (\d+)/)?.[1] ?? 0);
			behind = Number(value.match(/\bbehind (\d+)/)?.[1] ?? 0);
			if (value.startsWith("No commits yet on ")) branch = value.slice("No commits yet on ".length).trim();
			else if (value.startsWith("Initial commit on ")) branch = value.slice("Initial commit on ".length).trim();
			else if (value.startsWith("HEAD (no branch)")) { detached = true; branch = ""; }
			else branch = value.split("...")[0]?.split(" [")[0]?.trim() ?? "";
		}
		if (ab) {
			const abParts = ab.match(/\+(\d+) -(\d+)/);
			if (abParts) { ahead = Number(abParts[1] ?? 0); behind = Number(abParts[2] ?? 0); }
		}
		let branches: GitBranch[] = [];
		let remotes: string[] = [];
		try {
			branches = parseBranches(await runGit(repo.root, ["for-each-ref", "--format=%(refname:short)%00%(HEAD)", "refs/heads", "refs/remotes"]));
		} catch { /* 空仓库或特殊引用不影响工作区状态 */ }
		try { remotes = (await runGit(repo.root, ["remote"])).split(/\r?\n/).map((s) => s.trim()).filter(Boolean); } catch { /* 无远端 */ }
		return {
			isRepo: true,
			root: repo.root,
			branch: detached ? `HEAD (${oid?.slice(0, 7) ?? "未知"})` : branch,
			detached,
			ahead,
			behind,
			files: parseFiles(raw),
			branches,
			remotes,
		};
	}

	async log(projectId: string, limit?: number): Promise<GitCommit[]> {
		const repo = await this.repo(projectId);
		const count = Math.max(1, Math.min(200, Math.floor(limit ?? 40)));
		try {
			const raw = await runGit(repo.root, ["log", `--max-count=${count}`, "--date=iso-strict", "--format=%H%x00%h%x00%P%x00%D%x00%s%x00%an%x00%aI%x1e"]);
			return parseLog(raw);
		} catch (error) {
			if (/does not have any commits|bad default revision|unknown revision/i.test(error instanceof Error ? error.message : "")) return [];
			throw error;
		}
	}

	async diff(projectId: string, input: { path?: string; staged?: boolean; commit?: string }): Promise<string> {
		const repo = await this.repo(projectId);
		const pathArgs = input.path ? ["--", checkGitPath(input.path)] : [];
		if (input.commit) {
			if (!/^[0-9a-f]{4,40}$/i.test(input.commit)) throw new Error("无效的提交标识。");
			return runGit(repo.root, ["show", "--format=", "--no-ext-diff", "--no-color", "--patch", input.commit, ...pathArgs]);
		}
		return runGit(repo.root, ["diff", ...(input.staged ? ["--cached"] : []), "--no-ext-diff", "--no-color", ...pathArgs]);
	}

	async stage(projectId: string, paths: string[]): Promise<GitStatus> {
		const repo = await this.repo(projectId);
		const safe = this.checkPaths(paths);
		await runGit(repo.root, ["add", "--", ...safe]);
		return this.status(projectId);
	}

	async unstage(projectId: string, paths: string[]): Promise<GitStatus> {
		const repo = await this.repo(projectId);
		const safe = this.checkPaths(paths);
		try {
			await runGit(repo.root, ["reset", "-q", "HEAD", "--", ...safe]);
		} catch {
			await runGit(repo.root, ["rm", "-q", "--cached", "--ignore-unmatch", "--", ...safe]);
		}
		return this.status(projectId);
	}

	async discard(projectId: string, paths: string[]): Promise<GitStatus> {
		const repo = await this.repo(projectId);
		const safe = this.checkPaths(paths);
		// 未跟踪文件需要单独确认后删除；工作区恢复用 Git 自身的 HEAD 校验。
		for (const path of safe) {
			const tracked = await runGit(repo.root, ["ls-files", "--error-unmatch", "--", path]).then(() => true, () => false);
			if (!tracked) throw new Error(`未跟踪文件不会由 Git 丢弃：${path}。请在项目文件中删除，或先暂存后再还原。`);
		}
		await runGit(repo.root, ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...safe]);
		return this.status(projectId);
	}

	async commit(projectId: string, message: string): Promise<GitStatus> {
		const repo = await this.repo(projectId);
		const text = message.trim();
		if (!text) throw new Error("提交信息不能为空。");
		if (text.length > 10_000) throw new Error("提交信息过长。");
		await runGit(repo.root, ["commit", "-m", text]);
		return this.status(projectId);
	}

	async checkout(projectId: string, branch: string): Promise<GitStatus> {
		const repo = await this.repo(projectId);
		const safe = checkBranch(branch);
		await runGit(repo.root, ["check-ref-format", "--branch", safe]);
		await runGit(repo.root, ["checkout", safe]);
		return this.status(projectId);
	}

	private checkPaths(paths: string[]): string[] {
		if (!Array.isArray(paths) || paths.length === 0 || paths.length > 1000) throw new Error("请选择至少一个文件。");
		return [...new Set(paths.map(checkGitPath))];
	}

	async worktrees(projectId: string): Promise<GitWorktreeInfo[]> {
		const repo = await this.repo(projectId);
		const raw = await runGit(repo.root, ["worktree", "list", "--porcelain"]);
		return raw.split(/\r?\n\r?\n/).map((block) => block.trim()).filter(Boolean).map((block) => {
			const info: GitWorktreeInfo = { path: "", branch: "", head: "", bare: false, detached: false, locked: false, prunable: false, main: false };
			for (const line of block.split(/\r?\n/)) {
				if (line.startsWith("worktree ")) info.path = line.slice("worktree ".length);
				else if (line.startsWith("HEAD ")) info.head = line.slice("HEAD ".length);
				else if (line.startsWith("branch ")) info.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
				else if (line === "bare") info.bare = true;
				else if (line === "detached") info.detached = true;
				else if (line.startsWith("locked")) info.locked = true;
				else if (line.startsWith("prunable")) info.prunable = true;
			}
			return info;
		}).filter((item) => item.path).map((item) => ({ ...item, main: samePathLocal(item.path, repo.root) }));
	}

	async worktreeCreate(projectId: string, branch: string): Promise<GitWorktreeInfo> {
		const repo = await this.repo(projectId);
		const safeBranch = checkBranch(branch.trim());
		if (safeBranch !== branch.trim() || !safeBranch) throw new Error("无效的分支名称。");
		await runGit(repo.root, ["check-ref-format", "--branch", safeBranch]);
		const exists = await runGit(repo.root, ["show-ref", "--verify", "--quiet", `refs/heads/${safeBranch}`]).then(() => true, () => false);
		if (exists) throw new Error(`分支「${safeBranch}」已存在。`);
		const parent = join(dirname(repo.root), ".flowork-worktrees");
		const safeDir = safeBranch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "worktree";
		const target = join(parent, `${basename(repo.root)}-${safeDir}`);
		if (existsSync(target)) throw new Error(`工作树目录已存在：${target}`);
		await mkdir(parent, { recursive: true });
		await runGit(repo.root, ["worktree", "add", "-b", safeBranch, target, "HEAD"]);
		const created = (await this.worktrees(projectId)).find((item) => samePathLocal(item.path, target));
		if (!created) throw new Error("工作树已创建，但未能读取其状态。");
		return created;
	}

	async worktreeRemove(projectId: string, path: string, force = false): Promise<GitWorktreeInfo[]> {
		if (typeof path !== "string" || !path.trim()) throw new Error("无效的工作树路径。");
		const repo = await this.repo(projectId);
		const current = await this.worktrees(projectId);
		const target = current.find((item) => samePathLocal(item.path, path));
		if (!target) throw new Error("工作树不存在或不属于当前项目。");
		if (target.main) throw new Error("不能移除当前项目的主工作树。");
		await runGit(repo.root, ["worktree", "remove", ...(force ? ["--force"] : []), target.path]);
		return this.worktrees(projectId);
	}

	async remote(projectId: string, action: "fetch" | "pull" | "push"): Promise<GitStatus> {
		const repo = await this.repo(projectId);
		const args = action === "fetch" ? ["fetch"] : action === "pull" ? ["pull", "--ff-only"] : ["push"];
		await runGit(repo.root, args, { timeout: 180_000 });
		return this.status(projectId);
	}
}

export type { GitMethods };
