import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createBashToolDefinition, type ExtensionFactory, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { browserUseEnv, browserUsePaths, closeBrowserSession, prepareBrowserDirectory } from "../core/browser-use";

export const BROWSER_USE_SKILL = join(import.meta.dirname, "../../resources/skills/browser-use/SKILL.md");

/** 只给本地父会话的 bash 加环境，不修改 process.env、系统 npm prefix、终端或子代理。 */
export function createBrowserUseExtension(cwd: string, settings: SettingsManager): ExtensionFactory {
	// reload 复用当前标识；新建、分叉、恢复重建 runtime 时分配全新标识，不能复用模型缓存键。
	const id = `fw-${randomUUID()}`;
	const paths = browserUsePaths();
	let used = false;
	return (pi) => {
		pi.registerTool(createBashToolDefinition(cwd, {
			commandPrefix: settings.getShellCommandPrefix(),
			shellPath: settings.getShellPath(),
			spawnHook(context) {
				if (!used && /agent-browser|FLOWORK_BROWSER_|AGENT_BROWSER_/i.test(context.command)) {
					prepareBrowserDirectory(paths);
					used = true;
				}
				return { ...context, env: browserUseEnv(context.env, id, paths) };
			},
		}));
		pi.on("session_shutdown", async ({ reason }) => {
			if (used && reason !== "reload") await closeBrowserSession(id, paths);
		});
	};
}
