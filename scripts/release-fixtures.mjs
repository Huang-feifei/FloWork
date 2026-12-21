import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function seedRelease(temp) {
	const project = join(temp, "project");
	mkdirSync(project, { recursive: true });
	writeFileSync(join(project, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0", scripts: { build: "echo build" } }, null, 2) + "\n");
	writeFileSync(join(project, "CHANGELOG.md"), "# 更新日志\n\n## 1.0.0 — 2026-01-01\n\n- 初始版本\n");
	const git = (...args) => execFileSync("git", args, { cwd: project, encoding: "utf8", windowsHide: true });
	git("init", "-b", "main");
	git("config", "user.email", "fixture@example.invalid");
	git("config", "user.name", "FloWork Fixture");
	git("add", ".");
	git("commit", "-m", "initial");
	git("remote", "add", "origin", "https://github.com/fixture/release-demo.git");
	writeFileSync(join(temp, "data", "projects.json"), JSON.stringify({ version: 1, groups: [], projects: [
		{ id: "release-fixture", path: project, name: "发版验收项目", order: 0, addedAt: 1 },
	] }));
	return project;
}

export const releaseRegression = `(async () => {
	const store = window.__floworkStore;
	const wait = async (check, message) => {
		for (let i = 0; i < 140; i++) {
			const value = check();
			if (value) return value;
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		throw new Error(message);
	};
	const project = await wait(() => store.getState().projects.projects.find(item => item.id === 'release-fixture'), '发版验收项目未加载');
	store.setState({ activeProjectId: project.id, view: 'release' });
	const view = await wait(() => document.querySelector('.fw-release-view'), '发版中心未打开');
	const version = await wait(() => view.querySelector('input[aria-label="发布版本"]'), '发版版本输入框未加载');
	if (version.value !== '1.0.1') throw new Error('未计算下一个补丁版本');
	if (view.querySelectorAll('.fw-release-option').length !== 7) throw new Error('发版步骤选项不完整');
	if (!view.textContent.includes('fixture/release-demo')) throw new Error('未显示 GitHub 远程仓库');
	if (view.scrollWidth > view.clientWidth + 1) throw new Error('发版中心横向溢出');
})()`;
