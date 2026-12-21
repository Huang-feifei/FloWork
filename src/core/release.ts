import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReleaseInspect, ReleaseJob, ReleaseStartInput } from "@shared/release";
import type { GithubService } from "./github";

export interface ReleaseProject { path: string; hostId?: string; missing?: boolean }
type LookupProject = (id: string) => Promise<ReleaseProject | undefined>;

const VERSION_RE = /^\d+\.\d+\.\d+$/;
const MAX_LOG_LINES = 600;

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function nextPatch(version: string): string {
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
	return match ? `${match[1]}.${match[2]}.${Number(match[3]) + 1}` : "0.0.1";
}

function localDate(): string {
	const date = new Date();
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function runCommand(command: string, args: string[], cwd: string, timeoutMs: number, onLog: (line: string) => void): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		let finished = false;
		const timer = setTimeout(() => {
			if (finished) return;
			finished = true;
			try { child.kill(); } catch { /* ignore */ }
			reject(new Error(`命令执行超时（${Math.round(timeoutMs / 1000)} 秒）`));
		}, timeoutMs);
		const pipe = (chunk: Buffer) => {
			for (const line of chunk.toString("utf8").split(/\r?\n/)) if (line.trim()) onLog(line);
		};
		child.stdout.on("data", pipe);
		child.stderr.on("data", pipe);
		child.once("error", (error) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			reject(new Error(`无法启动 ${command}：${error.message}`));
		});
		child.once("exit", (code) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			if (code === 0) resolve();
			else reject(new Error(`${command} 退出码 ${code ?? "未知"}`));
		});
	});
}

async function git(cwd: string, args: string[], onLog: (line: string) => void): Promise<void> {
	await runCommand("git", args, cwd, 30_000, onLog);
}

async function gitOutput(cwd: string, args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
		child.once("error", () => reject(new Error("无法执行 git")));
		child.once("exit", (code) => code === 0 ? resolve(out.trim()) : reject(new Error(`git ${args[0] ?? ""} 失败`)));
	});
}

function packageScripts(raw: Record<string, unknown>): Record<string, string> {
	const scripts = raw.scripts && typeof raw.scripts === "object" ? raw.scripts as Record<string, unknown> : {};
	return Object.fromEntries(Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function prependChangelog(existing: string, version: string, notes: string): string {
	const entry = `## ${version} — ${localDate()}\n\n${notes.trim()}\n`;
	if (!existing.trim()) return `# 更新日志\n\n${entry}`;
	const lines = existing.split(/\r?\n/);
	if (lines[0]?.startsWith("# ")) {
		let index = 1;
		while (index < lines.length && !lines[index]?.trim()) index += 1;
		return [lines[0], "", entry, ...lines.slice(index)].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
	}
	return `${entry}\n${existing}`;
}

export class ReleaseService {
	private readonly jobs = new Map<string, ReleaseJob>();
	private readonly running = new Map<string, ReleaseJob>();

	constructor(
		private readonly lookupProject: LookupProject,
		private readonly github: GithubService,
	) {}

	private async project(projectId: string): Promise<{ root: string }> {
		const project = await this.lookupProject(projectId);
		if (!project) throw new Error("未找到项目。");
		if (project.hostId) throw new Error("发版中心仅支持本地项目。");
		if (project.missing) throw new Error("项目目录不存在。");
		return { root: project.path };
	}

	private async readPackage(root: string): Promise<Record<string, unknown>> {
		let raw: unknown;
		try { raw = JSON.parse(await readFile(join(root, "package.json"), "utf8")); }
		catch { throw new Error("项目根目录缺少有效的 package.json。"); }
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("package.json 格式无效。");
		return raw as Record<string, unknown>;
	}

	async inspect(projectId: string): Promise<ReleaseInspect> {
		const { root } = await this.project(projectId);
		const pkg = await this.readPackage(root);
		const version = typeof pkg.version === "string" ? pkg.version : "0.0.0";
		let branch = "";
		let dirtyCount = 0;
		let remoteUrl: string | undefined;
		try {
			branch = await gitOutput(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
			const status = await gitOutput(root, ["status", "--porcelain"]);
			dirtyCount = status ? status.split(/\r?\n/).filter(Boolean).length : 0;
			remoteUrl = (await gitOutput(root, ["config", "--get", "remote.origin.url"]).catch(() => "")) || undefined;
		} catch { /* 非 Git 项目仍可查看版本与构建 */ }
		const scripts = packageScripts(pkg);
		let github: ReleaseInspect["github"];
		try {
			const status = await this.github.status(projectId);
			github = { configured: status.configured, repo: status.repo?.fullName, user: status.user?.login };
		} catch { github = { configured: false }; }
		return {
			projectId, name: typeof pkg.name === "string" ? pkg.name : "project", version, nextPatch: nextPatch(version),
			branch, dirtyCount, remoteUrl,
			changelogFound: existsSync(join(root, "CHANGELOG.md")),
			hasBuildScript: typeof scripts.build === "string",
			hasElectronBuilder: existsSync(join(root, "electron-builder.yml")) && existsSync(join(root, "node_modules", "electron-builder")),
			github,
		};
	}

	async bump(projectId: string, version: string, notes = ""): Promise<ReleaseInspect> {
		const { root } = await this.project(projectId);
		const next = typeof version === "string" ? version.trim() : "";
		if (!VERSION_RE.test(next)) throw new Error("版本号需为 x.y.z 格式，例如 1.2.3。");
		const pkg = await this.readPackage(root);
		const current = typeof pkg.version === "string" ? pkg.version : "";
		if (next === current) throw new Error(`版本号已经是 ${next}。`);
		pkg.version = next;
		await writeFile(join(root, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
		const lockPath = join(root, "package-lock.json");
		if (existsSync(lockPath)) {
			try {
				const lock = JSON.parse(await readFile(lockPath, "utf8")) as Record<string, unknown>;
				lock.version = next;
				const packages = lock.packages && typeof lock.packages === "object" ? lock.packages as Record<string, unknown> : undefined;
				const rootPkg = packages?.[""] && typeof packages[""] === "object" ? packages[""] as Record<string, unknown> : undefined;
				if (rootPkg) rootPkg.version = next;
				await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
			} catch { /* package-lock 损坏时不阻断版本更新 */ }
		}
		const text = notes.trim();
		if (text) {
			const changelogPath = join(root, "CHANGELOG.md");
			let existing = "";
			try { existing = await readFile(changelogPath, "utf8"); } catch { /* 新建 */ }
			await writeFile(changelogPath, prependChangelog(existing, next, text), "utf8");
		}
		return this.inspect(projectId);
	}

	status(projectId: string): ReleaseJob | null {
		const job = this.jobs.get(projectId);
		return job ? structuredClone(job) : null;
	}

	async start(rawInput: ReleaseStartInput): Promise<ReleaseJob> {
		const input = rawInput;
		if (!input || typeof input !== "object") throw new Error("无效的发版配置。");
		if (!VERSION_RE.test(input.version ?? "")) throw new Error("版本号需为 x.y.z 格式。");
		if (!input.updateVersion && !input.updateChangelog && !input.build && !input.gitCommit && !input.createTag && !input.pushRemote && !input.githubRelease) throw new Error("请至少选择一个发版步骤。");
		if (this.running.has(input.projectId)) throw new Error("当前项目已有发版任务正在运行。");
		const info = await this.inspect(input.projectId);
		if (input.githubRelease) {
			if (!info.github.configured) throw new Error("发布 GitHub Release 需要先在 GitHub 工作台配置 Token。");
			if (!info.github.repo) throw new Error("当前项目 origin 不是 GitHub 仓库，无法发布 GitHub Release。");
		}
		if (input.updateChangelog && !input.notes.trim()) throw new Error("更新更新日志需要填写版本说明。");
		if (input.updateVersion && input.version === info.version) throw new Error("版本号未变化，请填写新的版本号。");
		const job: ReleaseJob = { id: randomUUID(), projectId: input.projectId, version: input.version, status: "running", step: "准备中", logs: [], startedAt: Date.now() };
		this.jobs.set(input.projectId, job);
		this.running.set(input.projectId, job);
		void this.execute(job, input, info).catch((error) => {
			job.status = "error";
			job.error = errorText(error);
			this.log(job, `发版失败：${job.error}`);
			job.finishedAt = Date.now();
		}).finally(() => { this.running.delete(input.projectId); });
		return structuredClone(job);
	}

	private log(job: ReleaseJob, text: string): void {
		job.logs.push({ at: Date.now(), text });
		if (job.logs.length > MAX_LOG_LINES) job.logs.splice(0, job.logs.length - MAX_LOG_LINES);
	}

	private async execute(job: ReleaseJob, input: ReleaseStartInput, initial: ReleaseInspect): Promise<void> {
		const { root } = await this.project(input.projectId);
		const step = (name: string) => { job.step = name; job.logs.push({ at: Date.now(), text: `\n== ${name} ==` }); };
		const log = (line: string) => this.log(job, line);
		if (input.updateVersion || input.updateChangelog) {
			step("更新版本与更新日志");
			const next = await this.bump(input.projectId, input.version, input.updateChangelog ? input.notes : "");
			log(`package.json 版本：${next.version}`);
			if (input.updateVersion) log(`版本号：${initial.version} → ${input.version}`);
		}
		let artifact: string | undefined;
		if (input.build) {
			step("构建项目");
			const pkg = await this.readPackage(root);
			const scripts = packageScripts(pkg);
			if (scripts.build) {
				log("$ npm run build");
				await runCommand(process.platform === "win32" ? "cmd.exe" : "npm", process.platform === "win32" ? ["/d", "/s", "/c", "npm run build"] : ["run", "build"], root, 15 * 60_000, log);
			} else log("package.json 没有 build 脚本，跳过项目构建。");
			if (process.platform === "win32" && existsSync(join(root, "electron-builder.yml")) && existsSync(join(root, "node_modules", ".bin", "electron-builder.cmd"))) {
				const builder = join(root, "node_modules", ".bin", "electron-builder.cmd");
				const args = ["/d", "/s", "/c", `"${builder}" --win --publish never${existsSync(join(root, "node_modules", "electron", "dist")) ? " --config.electronDist=node_modules/electron/dist" : ""}`];
				log("$ electron-builder --win --publish never");
				await runCommand("cmd.exe", args, root, 20 * 60_000, log);
			}
			const releaseDir = join(root, "release");
			if (existsSync(releaseDir)) {
				const entries = await readdir(releaseDir);
				const candidates = await Promise.all(entries.filter((name) => /setup.*\.exe$/i.test(name)).map(async (name) => ({ path: join(releaseDir, name), stat: await stat(join(releaseDir, name)) })));
				const newest = candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)[0];
				if (newest) { artifact = newest.path; job.artifact = artifact; log(`安装包：${artifact}`); }
			}
			if (!artifact && input.githubRelease) throw new Error("构建完成但没有找到 release/*setup*.exe 安装包。");
		}
		if (input.gitCommit || input.createTag || input.pushRemote) {
			step("Git 提交与标签");
			const status = await gitOutput(root, ["status", "--porcelain"]);
			if (input.gitCommit && status) {
				log("$ git add -A");
				await git(root, ["add", "-A"], log);
				const message = `release: v${input.version}${input.notes.trim() ? ` ${input.notes.trim().split(/\r?\n/)[0]?.slice(0, 80) ?? ""}` : ""} [skip ci]`;
				log(`$ git commit -m ${JSON.stringify(message)}`);
				await git(root, ["commit", "-m", message], log);
			} else if (input.gitCommit) log("工作区没有需要提交的改动。");
			if (input.createTag || input.pushRemote) {
				const existing = await gitOutput(root, ["tag", "--list", `v${input.version}`]);
				if (!existing) {
					log(`$ git tag -a v${input.version} -m "v${input.version}"`);
					await git(root, ["tag", "-a", `v${input.version}`, "-m", `v${input.version}`], log);
				} else log(`标签 v${input.version} 已存在。`);
			}
			if (input.pushRemote) {
				log("$ git push origin HEAD");
				await runCommand("git", ["push", "origin", "HEAD"], root, 3 * 60_000, log);
				log(`$ git push origin refs/tags/v${input.version}`);
				await runCommand("git", ["push", "origin", `refs/tags/v${input.version}`], root, 3 * 60_000, log);
			}
		}
		let releaseUrl: string | undefined;
		if (input.githubRelease) {
			step("上传 GitHub Release");
			if (!artifact) throw new Error("没有可上传的安装包文件，请先启用构建。");
			const title = `v${input.version}`;
			const body = input.notes.trim() || `v${input.version}`;
			const result = await this.github.uploadRelease(input.projectId, `v${input.version}`, title, body, artifact, log);
			releaseUrl = result.htmlUrl;
			log(`Release：${result.htmlUrl}`);
		}
		job.status = "ok";
		job.step = "完成";
		if (releaseUrl) job.logs.push({ at: Date.now(), text: `发布完成：${releaseUrl}` });
		job.finishedAt = Date.now();
	}
}
