/** 能力市场：内置目录、全局 / 项目安装、更新检测、冲突拒绝、卸载与资源重载的隔离后端回归。 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { connect, createChecks, startIsolatedBackend } from "./lib/isolated-backend.mjs";

async function main(checks) {
	let catalogVersion = "1.0.0";
	let catalogBroken = false;
	const server = createServer((req, res) => {
		const send = (status, body) => { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
		const entry = (overrides = {}) => ({
			id: "team-release-checklist", kind: "skill", name: "发布检查清单", category: "team", description: "团队发布前检查清单与回滚步骤。", version: catalogVersion, author: "平台团队", license: "MIT", tags: ["发布", "团队"],
			files: [{ path: "SKILL.md", content: `---
name: team-release-checklist
description: 团队发布前检查清单
---

# 发布检查清单 ${catalogVersion}

发布前逐项确认构建、校验和回滚。` }],
			...overrides,
		});
		const catalog = {
			version: 1, name: "团队目录", categories: [{ id: "team", label: "团队能力" }],
			entries: [entry(), {
				id: "team-handoff", kind: "prompt", name: "交接说明", category: "team", description: "生成任务交接说明。", version: "1.0.0", author: "平台团队", license: "MIT", tags: ["交接"],
				files: [{ path: "team-handoff.md", content: `---
name: team-handoff
description: 交接说明
---

请整理当前任务上下文与下一步。` }],
			}],
		};
		if (req.url === "/catalog.json") { if (catalogBroken) send(200, "{broken json"); else send(200, catalog); return; }
		if (req.url === "/bad-path.json") { send(200, { ...catalog, entries: [{ ...entry({ id: "bad-path", kind: "prompt", files: [{ path: "../escape.md", content: "x" }] }) }] }); return; }
		if (req.url === "/conflict.json") { send(200, { ...catalog, entries: [entry({ id: "code-review" })] }); return; }
		send(404, { error: "not found" });
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const serverAddress = server.address();
	const catalogBase = `http://127.0.0.1:${typeof serverAddress === "object" && serverAddress ? serverAddress.port : 0}`;
	const backend = await startIsolatedBackend({ label: "marketplace" });
	const base = join(backend.root, "fixtures");
	const project = join(base, "proj");
	mkdirSync(join(project, ".pi"), { recursive: true });
	writeFileSync(join(project, ".pi", "settings.json"), "{}\n", "utf8");
	let client;
	let handleId;
	const call = (method, params) => client.call(method, params);
	const service = (command) => call("service.send", command);
	try {
		client = await connect(await backend.waitReady());

		const initial = await service({ type: "marketplace.catalog" });
		const codeReview = initial.entries.find((entry) => entry.id === "code-review");
		const prDescription = initial.entries.find((entry) => entry.id === "pr-description");
		checks.check("目录包含官方技能与提示模板，无文件内容和安装状态", initial.categories.length >= 5 && initial.entries.length >= 8 && initial.entries.every((entry) => entry.official && !("files" in entry) && Array.isArray(entry.installs) && entry.installs.length === 0));
		checks.check("目录包含代码审查技能与 PR 描述提示模板", codeReview?.kind === "skill" && prDescription?.kind === "prompt" && !!codeReview.description && !!prDescription.description);

		const untrusted = await service({ type: "marketplace.catalog", cwd: project });
		checks.check("未信任项目默认不可安装项目级能力", untrusted.projectTrusted === false);
		await assert.rejects(service({ type: "marketplace.install", cwd: project, id: "test-coverage", scope: "project" }), /信任/);

		const installedSkill = await service({ type: "marketplace.install", id: "code-review", scope: "user" });
		checks.check("全局技能安装到用户 skills 目录并写入 SKILL.md", installedSkill.name === "code-review" && installedSkill.path.includes(join("skills", "code-review")) && existsSync(join(installedSkill.path, "SKILL.md")) && readFileSync(join(installedSkill.path, "SKILL.md"), "utf8").includes("name: code-review"));

		let resources = await service({ type: "list_resources", cwd: project });
		const listedSkill = resources.resources.find((item) => item.kind === "skill" && item.name === "code-review");
		checks.check("安装后的技能出现在资源列表中且可删除", !!listedSkill && listedSkill.enabled && listedSkill.removable && listedSkill.description?.includes("代码审查"));

		let catalog = await service({ type: "marketplace.catalog", cwd: project });
		checks.check("目录标记全局安装状态且无更新", catalog.entries.find((entry) => entry.id === "code-review")?.installs.some((item) => item.scope === "user" && item.version === "1.0.0" && item.updateAvailable === false));

		await assert.rejects(service({ type: "marketplace.install", id: "code-review", scope: "user" }), /当前版本|已安装/);

		const installedPrompt = await service({ type: "marketplace.install", id: "pr-description", scope: "user" });
		checks.check("全局提示模板安装到 prompts 目录", installedPrompt.name === "pr-description" && installedPrompt.path.endsWith(`pr-description.md`) && existsSync(installedPrompt.path));
		resources = await service({ type: "list_resources", cwd: project });
		const listedPrompt = resources.resources.find((item) => item.kind === "prompt" && item.name === "pr-description");
		checks.check("安装后的提示模板出现在资源列表中", !!listedPrompt && listedPrompt.enabled && listedPrompt.description?.includes("PR 描述"));

		// Simulate an older installed version: catalog flags update and install replaces it.
		const stateFile = join(backend.agentDir, "marketplace-installed.json");
		const savedState = JSON.parse(readFileSync(stateFile, "utf8"));
		savedState.items["code-review"].version = "0.9.0";
		writeFileSync(stateFile, JSON.stringify(savedState, null, 2), "utf8");
		catalog = await service({ type: "marketplace.catalog", cwd: project });
		checks.check("旧版本安装会被标记为可更新", catalog.entries.find((entry) => entry.id === "code-review")?.installs.some((item) => item.scope === "user" && item.updateAvailable === true));
		await service({ type: "marketplace.install", id: "code-review", scope: "user" });
		catalog = await service({ type: "marketplace.catalog", cwd: project });
		checks.check("更新安装后版本恢复且不再提示更新", catalog.entries.find((entry) => entry.id === "code-review")?.installs.some((item) => item.scope === "user" && item.version === "1.0.0" && item.updateAvailable === false));

		const opened = await call("session.open", { cwd: project });
		handleId = opened.handleId;
		await call("session.send", { handleId, command: { type: "set_project_trust", trusted: true } });
		catalog = await service({ type: "marketplace.catalog", cwd: project });
		checks.check("信任后目录显示 projectTrusted", catalog.projectTrusted === true);

		const projectSkill = await service({ type: "marketplace.install", cwd: project, id: "test-coverage", scope: "project" });
		checks.check("项目级技能安装到 .pi/skills", projectSkill.path.includes(join(".pi", "skills", "test-coverage")) && existsSync(join(projectSkill.path, "SKILL.md")));
		catalog = await service({ type: "marketplace.catalog", cwd: project });
		checks.check("目录分别标记全局与项目安装", catalog.entries.find((entry) => entry.id === "test-coverage")?.installs.some((item) => item.scope === "project") && catalog.entries.find((entry) => entry.id === "code-review")?.installs.some((item) => item.scope === "user"));

		const manualSkill = join(project, ".pi", "skills", "code-review");
		mkdirSync(manualSkill, { recursive: true });
		writeFileSync(join(manualSkill, "SKILL.md"), "manual skill\n", "utf8");
		await assert.rejects(service({ type: "marketplace.install", cwd: project, id: "code-review", scope: "project" }), /存在同名资源/);

		await service({ type: "marketplace.uninstall", cwd: project, id: "test-coverage", scope: "project" });
		checks.check("卸载项目级能力会删除目录和安装记录", !existsSync(projectSkill.path) && JSON.parse(readFileSync(join(project, ".pi", "marketplace-installed.json"), "utf8")).items["test-coverage"] === undefined);
		await service({ type: "marketplace.uninstall", id: "code-review", scope: "user" });
		await service({ type: "marketplace.uninstall", id: "pr-description", scope: "user" });
		checks.check("卸载全局能力会删除已安装文件", !existsSync(installedSkill.path) && !existsSync(installedPrompt.path));
		const reinstalled = await service({ type: "marketplace.install", id: "code-review", scope: "user" });
		checks.check("卸载后可重新安装", existsSync(join(reinstalled.path, "SKILL.md")));

		// Custom HTTPS/localhost JSON catalog source: validation, cache, install, sync/update and removal.
		await assert.rejects(service({ type: "marketplace.addSource", url: "http://example.com/catalog.json" }), /HTTPS/);
		await assert.rejects(service({ type: "marketplace.addSource", url: `${catalogBase}/bad-path.json` }), /不安全|文件路径/);
		await assert.rejects(service({ type: "marketplace.addSource", url: `${catalogBase}/conflict.json` }), /冲突/);
		const added = await service({ type: "marketplace.addSource", url: `${catalogBase}/catalog.json` });
		checks.check("添加远程目录来源并缓存条目", added.source.name === "团队目录" && added.source.builtIn === false && added.source.entryCount === 2 && typeof added.source.updatedAt === "number");
		await assert.rejects(service({ type: "marketplace.addSource", url: `${catalogBase}/catalog.json` }), /已经添加/);
		let remoteCatalog = await service({ type: "marketplace.catalog", cwd: project });
		const teamSkill = remoteCatalog.entries.find((entry) => entry.id === "team-release-checklist");
		checks.check("远程目录条目合并且标记来源与分类", teamSkill?.sourceId === added.source.id && teamSkill?.sourceName === "团队目录" && teamSkill?.official === false && remoteCatalog.categories.some((category) => category.id === "team" && category.label === "团队能力") && remoteCatalog.sources.some((source) => source.id === added.source.id && source.url === `${catalogBase}/catalog.json`));
		const remoteInstall = await service({ type: "marketplace.install", id: "team-release-checklist", scope: "user" });
		checks.check("可安装远程目录中的技能并写入版本内容", existsSync(join(remoteInstall.path, "SKILL.md")) && readFileSync(join(remoteInstall.path, "SKILL.md"), "utf8").includes("发布检查清单 1.0.0"));
		catalogVersion = "2.0.0";
		const synced = await service({ type: "marketplace.sync", cwd: project });
		checks.check("同步远程目录后检测到已安装能力可更新", synced.entries.find((entry) => entry.id === "team-release-checklist")?.version === "2.0.0" && synced.entries.find((entry) => entry.id === "team-release-checklist")?.installs.some((item) => item.scope === "user" && item.updateAvailable === true));
		await service({ type: "marketplace.install", id: "team-release-checklist", scope: "user" });
		checks.check("更新远程技能后写入新版本内容", readFileSync(join(remoteInstall.path, "SKILL.md"), "utf8").includes("发布检查清单 2.0.0"));
		catalogBroken = true;
		const brokenSync = await service({ type: "marketplace.sync", cwd: project });
		checks.check("远程同步失败时保留旧缓存并报告来源错误", brokenSync.sources.find((source) => source.id === added.source.id)?.error?.length > 0 && brokenSync.entries.some((entry) => entry.id === "team-release-checklist" && entry.version === "2.0.0"));
		catalogBroken = false;
		await service({ type: "marketplace.removeSource", id: added.source.id });
		await assert.rejects(service({ type: "marketplace.removeSource", id: added.source.id }), /不存在/);
		const afterRemove = await service({ type: "marketplace.catalog", cwd: project });
		checks.check("移除来源后目录条目消失但已安装文件保留", !afterRemove.entries.some((entry) => entry.id === "team-release-checklist") && !afterRemove.sources.some((source) => source.id === added.source.id) && existsSync(join(remoteInstall.path, "SKILL.md")));
		await service({ type: "marketplace.uninstall", id: "team-release-checklist", scope: "user" });
		checks.check("来源移除后仍可卸载已安装能力", !existsSync(remoteInstall.path));

		const emptyProject = join(base, "empty-proj");
		mkdirSync(emptyProject, { recursive: true });
		const emptyInstalled = await service({ type: "marketplace.install", cwd: emptyProject, id: "security-audit", scope: "project" });
		const emptyCatalog = await service({ type: "marketplace.catalog", cwd: emptyProject });
		checks.check("空白项目安装项目级能力后会自动记录信任并保持已安装", existsSync(join(emptyInstalled.path, "SKILL.md")) && emptyCatalog.projectTrusted === true && emptyCatalog.entries.find((entry) => entry.id === "security-audit")?.installs.some((item) => item.scope === "project"));

		await assert.rejects(service({ type: "marketplace.install", id: "not-exists", scope: "user" }), /不存在/);
		await assert.rejects(service({ type: "marketplace.install", id: "code-review", scope: "bad" }), /安装范围/);
		await assert.rejects(service({ type: "marketplace.uninstall", id: "pr-description", scope: "user" }), /尚未安装/);
	} finally {
		if (handleId && client) {
			await call("session.send", { handleId, command: { type: "set_project_trust", trusted: false } }).catch(() => undefined);
			await call("session.close", { handleId }).catch(() => undefined);
		}
		await client?.close();
		await backend.stop();
		await new Promise((resolve) => server.close(() => resolve()));
	}
}

const checks = createChecks();
await main(checks).then(
	() => checks.finish("MARKETPLACE OK（隔离后端；内置目录 / 安装 / 更新 / 卸载）"),
	(error) => {
		console.error(`MARKETPLACE FAILED\n${error?.stack ?? error}`);
		process.exitCode = 1;
	},
);
