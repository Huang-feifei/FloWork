/** 仅提供操作指引与可复制示例，不创建代理或修改配置。 */
import { useApp } from "../../store";
import { Button } from "../ui";

const REVIEWER_EXAMPLE = `---
name: reviewer
description: 只读代码审查
tools: read, grep, find, ls
---

你是代码审查代理。
检查代码中的潜在问题，给出文件位置、原因和建议。
只读分析，不修改文件。
`;

export function SubagentGuide() {
	const agentDir = useApp((s) => s.info?.agentDir);
	const separator = agentDir?.includes("\\") ? "\\" : "/";
	const agentsPath = agentDir ? `${agentDir.replace(/[\\/]+$/, "")}${separator}agents` : "~/.flowork/agent/agents";

	async function copyExample() {
		try {
			await navigator.clipboard.writeText(REVIEWER_EXAMPLE);
			useApp.getState().pushNotice("info", "已复制 reviewer 示例，请保存为 reviewer.md");
		} catch {
			useApp.getState().pushNotice("warning", "复制失败，请手动选择下方示例内容复制");
		}
	}

	return (
		<details className="fw-subagent-guide">
			<summary className="cursor-pointer text-[14px] font-semibold">如何使用子代理<span className="ml-2 text-[11px] font-normal text-faint">定义文件 · 调用方式 · 只读示例</span></summary>
			<p className="mt-1 text-[12.5px] leading-relaxed text-muted">适合独立代码审查、目录侦察与并行调查。这里管理运行参数，代理角色需要用 Markdown 文件定义。</p>
			<ol>
				<li><span className="font-medium text-fg">定义角色。</span>在项目中创建 <code>.pi/agents/reviewer.md</code>；如果希望所有项目共用，放到 <code>{agentsPath}</code> 目录。项目内代理首次使用可能需要确认信任。</li>
				<li><span className="font-medium text-fg">启用并保存。</span>打开上方开关、保存设置，然后新建或切换会话。不指定模型时，默认继承父会话模型和思考等级。</li>
				<li><span className="font-medium text-fg">在对话中指定任务。</span>本地项目切到执行模式后说：“使用 reviewer 子代理审查权限校验，只分析，不修改代码。”结果会返回当前对话。</li>
			</ol>
			<details className="fw-subagent-example">
				<summary>查看只读审查代理示例</summary>
				<div className="border-t border-border px-3 pb-3">
					<div className="flex flex-wrap items-center justify-between gap-2 py-2">
						<code className="text-faint">.pi/agents/reviewer.md</code>
						<Button size="sm" variant="ghost" onClick={() => void copyExample()}>复制示例</Button>
					</div>
					<pre className="overflow-x-auto rounded-md bg-panel-2 p-3 font-mono text-[11.5px] leading-6 text-fg"><code>{REVIEWER_EXAMPLE}</code></pre>
				</div>
			</details>
			<p className="mt-3 text-[12px] leading-6 text-muted">支持单个任务、并行任务和串行链式任务。子代理拥有独立上下文，不自动继承整段聊天或项目记忆，请明确交代范围。</p>
			<p className="mt-2 text-[12px] leading-6 text-muted">运行时可在对话执行过程或右侧执行树中点击“停止此任务”或“停止全部子代理”。关闭启用开关不会停止正在运行的任务。停止会等待工具响应，不会撤销已完成操作。</p>
			<p className="mt-2 border-l-2 border-warn/50 pl-3 text-[12px] leading-6 text-muted">子代理内部普通工具不会逐次请求审批，数据库／SSH 连接除外。建议先使用上方只读示例；计划模式和 SSH 运维会话不启用子代理。</p>
		</details>
	);
}
