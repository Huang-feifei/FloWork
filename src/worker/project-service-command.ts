export const START_PROJECT_SERVICE = "start_project_service";
export const MAX_PROJECT_SERVICE_COMMAND = 8_000;
export const PROJECT_SERVICE_SHELL = process.platform === "win32" ? "Windows cmd" : "/bin/sh";

/** 拒绝明显的脱离前台写法；无法静态判断项目脚本内部或可执行文件自身的行为。 */
export function validateProjectServiceCommand(command: unknown): asserts command is string {
	if (typeof command !== "string" || !command.trim() || command.length > MAX_PROJECT_SERVICE_COMMAND
		|| /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(command)) {
		throw new Error("请输入有效的完整服务命令（非空，最多 8000 字符，不含不可显示的控制字符）");
	}
	const windows = process.platform === "win32";
	const unquoted = windows
		? command.replace(/"[^"]*"|\^[^\n]/g, "_")
		: command.replace(/"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[^\n]/g, "_");
	const background = !windows && /(?<![&<>])&(?!&)/.test(unquoted);
	const launcher = /(?:^|[\s/\\])(?:nohup|disown|setsid|daemonize|start-stop-daemon)(?:\.exe)?(?=$|[\s;&|])/im.test(unquoted)
		|| (windows && /(?:^|[&|\n(])\s*@?\s*(?:cmd(?:\.exe)?\s+(?:\/[dsq]\s+)*\/c\s+)?start(?=$|[\s/])/i.test(unquoted))
		|| /\b(?:start-process|start-job|pm2\s+(?:start|resurrect)|systemctl\s+start|net\s+start)\b/i.test(command);
	const option = /(?:^|\s)--(?:daemon(?:ize)?|detach|background)(?=$|[\s=;&|])/im.test(unquoted)
		|| /\b(?:docker(?:\s+compose)?|docker-compose|podman)\b[^;&|\n]*\s-[a-z]*d[a-z]*(?=$|[\s;&|])/im.test(unquoted)
		|| /\bgunicorn\b[^;&|\n]*\s-D(?=$|[\s;&|])/m.test(unquoted);
	if (background || launcher || option) throw new Error("不接受后台运行或 daemonize；请提供保持前台、无需交互的服务命令");
}
