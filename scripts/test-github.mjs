/** GitHub 工作台：本地 remote 解析、Token 校验与保存、Issue/PR/文件差异读取；API 使用本地模拟服务。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, startIsolatedBackend } from "./lib/isolated-backend.mjs";

const token = "ghp_test_token_123456";
let calls = 0;
let postedComment = null;
let issueUpdate = null;
let addedLabels = null;
let postedReview = null;
let mergedPull = null;
const server = createServer((req, res) => {
	calls += 1;
	const url = new URL(req.url || "/", "http://localhost");
	const auth = req.headers.authorization;
	const send = (status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
	if (url.pathname === "/user") {
		if (auth !== `Bearer ${token}`) { send(401, { message: "Bad credentials" }); return; }
		send(200, { login: "tester", name: "Tester", avatar_url: "https://example.invalid/a.png", html_url: "https://github.com/tester" }); return;
	}
	if (url.pathname === "/repos/fixture/repo") {
		send(200, { full_name: "fixture/repo", description: "测试仓库", html_url: "https://github.com/fixture/repo", default_branch: "main", private: false, stargazers_count: 12, open_issues_count: 2 }); return;
	}
	if ((url.pathname === "/repos/fixture/repo/issues/1" && req.method === "PATCH") || (url.pathname === "/repos/fixture/repo/issues/1/labels" && req.method === "POST") || (url.pathname === "/repos/fixture/repo/pulls/2/reviews" && req.method === "POST") || (url.pathname === "/repos/fixture/repo/pulls/2/merge" && req.method === "PUT")) {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			if (req.headers.authorization !== `Bearer ${token}`) { send(401, { message: "Bad credentials" }); return; }
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			if (url.pathname.endsWith("/issues/1")) { issueUpdate = body; send(200, { number: 1 }); }
			else if (url.pathname.endsWith("/labels")) { addedLabels = body; send(200, []); }
			else if (url.pathname.endsWith("/reviews")) { postedReview = body; send(200, { id: 20 }); }
			else { mergedPull = body; send(200, { sha: "abcdef1234567890", merged: true, message: "Pull Request successfully merged" }); }
		});
		return;
	}
	if (url.pathname === "/repos/fixture/repo/issues/1/comments" && req.method === "POST") {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			if (req.headers.authorization !== `Bearer ${token}`) { send(401, { message: "Bad credentials" }); return; }
			postedComment = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			send(201, { id: 10 });
		});
		return;
	}
	if (url.pathname === "/repos/fixture/repo/issues" && req.method === "GET") {
		send(200, [{ number: 1, title: "布局问题", state: "open", user: { login: "alice" }, labels: [{ name: "bug", color: "ff0000" }], comments: 1, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", html_url: "https://github.com/fixture/repo/issues/1" }]); return;
	}
	if (url.pathname === "/repos/fixture/repo/issues/1") {
		send(200, { number: 1, title: "布局问题", state: "open", user: { login: "alice" }, labels: [], comments: 1, body: "侧栏溢出了", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", html_url: "https://github.com/fixture/repo/issues/1" }); return;
	}
	if (url.pathname === "/repos/fixture/repo/issues/1/comments") {
		send(200, [{ id: 9, user: { login: "bob" }, body: "已定位原因", created_at: "2026-01-03T00:00:00Z", html_url: "https://github.com/fixture/repo/issues/1#issuecomment-9" }]); return;
	}
	if (url.pathname === "/repos/fixture/repo/pulls") {
		send(200, [{ number: 2, title: "修复侧栏", state: "open", draft: false, merged_at: null, user: { login: "bob" }, head: { ref: "fix/sidebar" }, base: { ref: "main" }, created_at: "2026-01-04T00:00:00Z", updated_at: "2026-01-05T00:00:00Z", html_url: "https://github.com/fixture/repo/pull/2" }]); return;
	}
	if (url.pathname === "/repos/fixture/repo/pulls/2") {
		send(200, { number: 2, title: "修复侧栏", state: "open", draft: false, merged_at: null, user: { login: "bob" }, head: { ref: "fix/sidebar" }, base: { ref: "main" }, body: "修复说明", additions: 3, deletions: 1, changed_files: 1, created_at: "2026-01-04T00:00:00Z", updated_at: "2026-01-05T00:00:00Z", html_url: "https://github.com/fixture/repo/pull/2" }); return;
	}
	if (url.pathname === "/repos/fixture/repo/pulls/2/files") {
		send(200, [{ filename: "src/Sidebar.tsx", status: "modified", additions: 3, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new" }]); return;
	}
	send(404, { message: "Not Found" });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
const port = typeof address === "object" && address ? address.port : 0;
let backend, client;
const temp = mkdtempSync(join(tmpdir(), "flowork-github-test-"));
try {
	const repo = join(temp, "repo");
	mkdirSync(repo);
	execFileSync("git", ["init", "-b", "main"], { cwd: repo, windowsHide: true });
	execFileSync("git", ["remote", "add", "origin", "git@github.com:fixture/repo.git"], { cwd: repo, windowsHide: true });
	const other = join(temp, "other");
	mkdirSync(other);
	execFileSync("git", ["init", "-b", "main"], { cwd: other, windowsHide: true });
	execFileSync("git", ["remote", "add", "origin", "https://gitlab.com/a/b.git"], { cwd: other, windowsHide: true });
	backend = await startIsolatedBackend({ label: "github", extraEnv: { FLOWORK_GITHUB_API_BASE: `http://127.0.0.1:${port}` } });
	const added = await clientConnect();
	async function clientConnect() { client = await connect(await backend.waitReady()); return client.call("projects.add", { paths: [repo, other] }); }
	const projectId = added.added.find((item) => item.path === repo).id;
	const otherId = added.added.find((item) => item.path === other).id;
	let status = await client.call("github.status", { projectId });
	assert.equal(status.repo?.fullName, "fixture/repo");
	assert.equal(status.repo?.description, "测试仓库");
	assert.equal(status.configured, false);
	assert.equal(status.user, undefined);
	const issues = await client.call("github.issues", { projectId, state: "open" });
	assert.equal(issues.length, 1);
	assert.equal(issues[0].title, "布局问题");
	assert.equal(issues[0].labels[0].name, "bug");
	const issue = await client.call("github.issue", { projectId, number: 1 });
	assert.equal(issue.body, "侧栏溢出了");
	assert.equal(issue.commentsList[0].user?.login, "bob");
	const pulls = await client.call("github.pulls", { projectId, state: "open" });
	assert.equal(pulls[0].headRef, "fix/sidebar");
	const pull = await client.call("github.pull", { projectId, number: 2 });
	assert.equal(pull.additions, 3);
	assert.equal(pull.files[0].filename, "src/Sidebar.tsx");
	assert.match(pull.files[0].patch ?? "", /\+new/);
	await assert.rejects(client.call("github.comment", { projectId, number: 1, body: "测试评论" }), /Token/);
	await assert.rejects(client.call("github.updateIssue", { projectId, number: 1, state: "closed" }), /Token/);
	await assert.rejects(client.call("github.reviewPull", { projectId, number: 2, event: "APPROVE", body: "" }), /Token/);
	await assert.rejects(client.call("github.mergePull", { projectId, number: 2, method: "merge" }), /Token/);
	await assert.rejects(client.call("github.saveToken", { projectId, token: "bad-token" }), /Token|401|校验/);
	status = await client.call("github.saveToken", { projectId, token });
	assert.equal(status.configured, true);
	assert.equal(status.user?.login, "tester");
	assert.equal(status.repo?.stars, 12);
	await client.call("github.comment", { projectId, number: 1, body: "  测试评论正文  " });
	assert.deepEqual(postedComment, { body: "测试评论正文" });
	await assert.rejects(client.call("github.comment", { projectId, number: 1, body: "   " }), /评论内容/);
	await client.call("github.updateIssue", { projectId, number: 1, state: "closed" });
	assert.deepEqual(issueUpdate, { state: "closed" });
	await assert.rejects(client.call("github.updateIssue", { projectId, number: 1, state: "deleted" }), /状态/);
	await client.call("github.addLabels", { projectId, number: 1, labels: ["bug", " ui ", "bug", ""] });
	assert.deepEqual(addedLabels, { labels: ["bug", "ui"] });
	await assert.rejects(client.call("github.addLabels", { projectId, number: 1, labels: [] }), /标签/);
	await client.call("github.reviewPull", { projectId, number: 2, event: "REQUEST_CHANGES", body: "  请补测试  " });
	assert.deepEqual(postedReview, { event: "REQUEST_CHANGES", body: "请补测试" });
	await assert.rejects(client.call("github.reviewPull", { projectId, number: 2, event: "MERGED", body: "x" }), /审查/);
	await assert.rejects(client.call("github.reviewPull", { projectId, number: 2, event: "COMMENT", body: "   " }), /审查内容/);
	const merged = await client.call("github.mergePull", { projectId, number: 2, method: "squash" });
	assert.equal(merged.sha, "abcdef1234567890");
	assert.deepEqual(mergedPull, { merge_method: "squash" });
	await assert.rejects(client.call("github.mergePull", { projectId, number: 2, method: "fast-forward" }), /合并方式/);
	await client.call("github.clearToken");
	status = await client.call("github.status", { projectId });
	assert.equal(status.configured, false);
	const bad = await client.call("github.status", { projectId: otherId });
	assert.match(bad.error ?? "", /github\.com/);
	await assert.rejects(client.call("github.issue", { projectId, number: 0 }), /编号/);
	assert.ok(calls > 5);
	console.log("✓ GitHub 工作台：remote 解析、公开读取、Token 校验保存清除、Issue/评论/PR/文件差异、AI 草稿评论、关闭 Issue/标签/PR 审查合并与非法远程提示");
} finally {
	client?.close().catch(() => undefined);
	await backend?.stop();
	server.close();
	rmSync(temp, { recursive: true, force: true });
}
