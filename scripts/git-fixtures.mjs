import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 隔离 Git 工作台验收：临时仓库 + 已登记本地项目。 */
export function seedGitWorkbench(temp) {
	const repo = join(temp, "project");
	mkdirSync(join(repo, "src"), { recursive: true });
	const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
	git("init", "-b", "main");
	git("config", "user.email", "fixture@example.invalid");
	git("config", "user.name", "FloWork Fixture");
	writeFileSync(join(repo, "README.md"), "# Git fixture\n");
	writeFileSync(join(repo, "src", "app.ts"), "export const answer = 42;\n");
	git("add", ".");
	git("commit", "-m", "初始化示例项目");
	writeFileSync(join(repo, "src", "app.ts"), "export const answer = 43;\n");
	writeFileSync(join(repo, "new-file.txt"), "未跟踪文件\n");
	writeFileSync(join(temp, "data", "projects.json"), JSON.stringify({ version: 1, groups: [], projects: [
		{ id: "git-fixture", path: repo, name: "Git 验收项目", order: 0, addedAt: 1 },
	] }));
	return repo;
}

export const gitWorkbenchRegression = `(async () => {
	const store = window.__floworkStore;
	const wait = async (check, message) => {
		for (let i = 0; i < 120; i++) {
			const value = check();
			if (value) return value;
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		throw new Error(message);
	};
	const project = await wait(() => store.getState().projects.projects.find(item => item.id === 'git-fixture'), 'Git 验收项目未加载');
	store.setState({ activeProjectId: project.id, view: 'git' });
	const view = await wait(() => document.querySelector('.fw-git-view'), 'Git 工作台未打开');
	const files = await wait(() => {
		const list = view.querySelectorAll('.fw-git-file');
		return list.length === 2 ? list : null;
	}, 'Git 工作台未显示两个改动文件');
	if (!view.textContent.includes('main') || !view.textContent.includes('1 个文件 · 0 已暂存') && !view.textContent.includes('2 个文件')) throw new Error('Git 分支或改动统计不正确');
	files[0].querySelector('.fw-git-file-main').click();
	const heading = await wait(() => view.querySelector('.fw-git-content-head'), '文件差异标题未出现');
	if (!heading.textContent.includes('工作区')) throw new Error('未跟踪或修改文件的差异状态不正确');
	const historyTab = [...view.querySelectorAll('.fw-git-tabs button')].find(button => button.textContent.includes('提交历史'));
	historyTab.click();
	const commit = await wait(() => view.querySelector('.fw-git-commit-list button'), '提交历史未加载');
	commit.click();
	await wait(() => view.querySelector('.fw-git-content-head')?.textContent.includes('初始化示例项目'), '提交详情未加载');
	if (view.scrollWidth > view.clientWidth + 1) throw new Error('Git 工作台横向溢出');
	if (!view.querySelector('.fw-git-commit textarea') || !document.querySelector('.fw-app-rail [title="Git 工作台"]')) throw new Error('Git 工作台缺少提交框或导航入口');
})()`;
