/** 发版中心：版本号/更新日志、构建安装包、Git 提交标签推送和 GitHub Release 上传（模拟 API + 本地 bare 远端）。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, startIsolatedBackend } from "./lib/isolated-backend.mjs";

const token = "ghp_release_token_123456";
let createdRelease = null;
let uploaded = null;
const server = createServer((req, res) => {
	const url = new URL(req.url || "/", "http://localhost");
	const send = (status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
	if (url.pathname === "/user") { send(req.headers.authorization === `Bearer ${token}` ? 200 : 401, { login: "releaser" }); return; }
	if (url.pathname === "/repos/fixture/repo") { send(200, { full_name: "fixture/repo", html_url: "https://github.com/fixture/repo", default_branch: "main", private: false, stargazers_count: 1, open_issues_count: 0 }); return; }
	if (url.pathname === "/repos/fixture/repo/releases" && req.method === "POST") {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			createdRelease = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			send(201, { id: 77, upload_url: `http://127.0.0.1:${server.address().port}/uploads/77{?name,label}` });
		});
		return;
	}
	if (url.pathname === "/uploads/77" && req.method === "POST") {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const body = Buffer.concat(chunks);
			uploaded = { name: url.searchParams.get("name"), size: body.length, text: body.toString("utf8"), auth: req.headers.authorization };
			send(201, { id: 88, name: uploaded.name, size: body.length });
		});
		return;
	}
	if (url.pathname === "/repos/fixture/repo/releases/77" && req.method === "PATCH") {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const patch = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			send(200, { id: 77, draft: patch.draft, html_url: "https://github.com/fixture/repo/releases/tag/v1.2.4" });
		});
		return;
	}
	send(404, { message: "Not Found" });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
let backend, client;
const temp = mkdtempSync(join(tmpdir(), "flowork-release-test-"));
const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
try {
	const project = join(temp, "project");
	const bare = join(temp, "bare.git");
	mkdirSync(join(project, "release"), { recursive: true });
	git(temp, ["init", "--bare", bare]);
	writeFileSync(join(project, "package.json"), JSON.stringify({ name: "demo", version: "1.2.3", scripts: { build: "node build.js" } }, null, 2) + "\n");
	writeFileSync(join(project, "package-lock.json"), JSON.stringify({ name: "demo", version: "1.2.3", lockfileVersion: 3, packages: { "": { name: "demo", version: "1.2.3" } } }, null, 2) + "\n");
	writeFileSync(join(project, "CHANGELOG.md"), "# 更新日志\n\n## 1.2.3 — 2026-01-01\n\n- 旧版本\n");
	writeFileSync(join(project, ".gitignore"), "release/\n");
	writeFileSync(join(project, "build.js"), `const fs=require("fs");const v=JSON.parse(fs.readFileSync("package.json","utf8")).version;fs.mkdirSync("release",{recursive:true});fs.writeFileSync(\`release/Demo-\${v}-x64-setup.exe\`,\`installer-\${v}\`);console.log("built",v);\n`);
	git(project, ["init", "-b", "main"]);
	git(project, ["config", "user.email", "test@example.invalid"]);
	git(project, ["config", "user.name", "FloWork Test"]);
	git(project, ["add", "."]);
	git(project, ["commit", "-m", "initial"]);
	git(project, ["remote", "add", "origin", "https://github.com/fixture/repo.git"]);
	git(project, ["config", `url.${bare}.insteadOf`, "https://github.com/fixture/repo.git"]);
	backend = await startIsolatedBackend({ label: "release", extraEnv: { FLOWORK_GITHUB_API_BASE: `http://127.0.0.1:${port}` } });
	client = await connect(await backend.waitReady());
	const added = await client.call("projects.add", { paths: [project] });
	const projectId = added.added[0].id;
	let info = await client.call("release.inspect", { projectId });
	assert.equal(info.version, "1.2.3");
	assert.equal(info.nextPatch, "1.2.4");
	assert.equal(info.branch, "main");
	assert.equal(info.changelogFound, true);
	assert.equal(info.hasBuildScript, true);
	assert.equal(info.github.configured, false);
	await assert.rejects(client.call("release.bump", { projectId, version: "1.2" }), /x\.y\.z/);
	await assert.rejects(client.call("release.bump", { projectId, version: "1.2.3" }), /已经是/);
	info = await client.call("release.bump", { projectId, version: "1.2.4", notes: "- 测试发版功能" });
	assert.equal(info.version, "1.2.4");
	assert.equal(JSON.parse(readFileSync(join(project, "package.json"), "utf8")).version, "1.2.4");
	assert.equal(JSON.parse(readFileSync(join(project, "package-lock.json"), "utf8")).packages[""].version, "1.2.4");
	assert.match(readFileSync(join(project, "CHANGELOG.md"), "utf8"), /## 1\.2\.4 — \d{4}-\d{2}-\d{2}\n\n- 测试发版功能/);
	await assert.rejects(client.call("release.start", { input: { projectId, version: "1.2.4", notes: "", updateVersion: false, updateChangelog: false, build: false, gitCommit: false, createTag: false, pushRemote: false, githubRelease: true } }), /Token/);
	await client.call("github.saveToken", { projectId, token });
	info = await client.call("release.inspect", { projectId });
	assert.equal(info.github.configured, true);
	assert.equal(info.github.repo, "fixture/repo");
	const job = await client.call("release.start", { input: { projectId, version: "1.2.4", notes: "- 测试发版功能", updateVersion: false, updateChangelog: false, build: true, gitCommit: true, createTag: true, pushRemote: true, githubRelease: true } });
	assert.equal(job.status, "running");
	let finished = job;
	for (let i = 0; i < 300 && finished.status === "running"; i++) {
		await new Promise((resolve) => setTimeout(resolve, 100));
		finished = await client.call("release.status", { projectId });
	}
	assert.equal(finished.status, "ok", JSON.stringify(finished.error ?? finished.logs?.slice(-5)));
	assert.match(finished.artifact ?? "", /Demo-1\.2\.4-x64-setup\.exe$/);
	assert.match(finished.logs.map((line) => line.text).join("\n"), /built 1\.2\.4/);
	assert.equal(readFileSync(finished.artifact, "utf8"), "installer-1.2.4");
	assert.match(git(project, ["log", "-1", "--pretty=%s"]), /release: v1\.2\.4.*\[skip ci\]/);
	assert.equal(git(project, ["tag", "--list", "v1.2.4"]), "v1.2.4");
	assert.ok(git(bare, ["show-ref", "--heads"]).includes("refs/heads/main"));
	assert.ok(git(bare, ["show-ref", "--tags"]).includes("refs/tags/v1.2.4"));
	assert.equal(createdRelease.tag_name, "v1.2.4");
	assert.equal(createdRelease.draft, true);
	assert.equal(uploaded.name, "Demo-1.2.4-x64-setup.exe");
	assert.equal(uploaded.text, "installer-1.2.4");
	assert.equal(uploaded.auth, `Bearer ${token}`);
	assert.match(finished.logs.map((line) => line.text).join("\n"), /releases\/tag\/v1\.2\.4/);
	console.log("✓ 发版中心：版本号/日志更新、构建安装包、Git 提交/标签/推送、GitHub Release 上传校验与发布");
} finally {
	client?.close().catch(() => undefined);
	await backend?.stop();
	server.close();
	rmSync(temp, { recursive: true, force: true });
}
