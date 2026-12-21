/**
 * 内置能力市场目录：全部为原创、纯 Markdown 的技能与提示模板，离线可用。
 * 每个条目安装后只写入对应资源目录；不执行任何安装脚本。
 */

export interface CatalogFile {
	/** 相对技能目录（skill）或直接文件名（prompt） */
	path: string;
	content: string;
}

export interface CatalogEntry {
	id: string;
	kind: "skill" | "prompt";
	name: string;
	category: string;
	description: string;
	version: string;
	author: string;
	license: string;
	tags: string[];
	files: CatalogFile[];
}

function skill(id: string, description: string, body: string): CatalogFile[] {
	return [{
		path: "SKILL.md",
		content: `---\nname: ${id}\ndescription: ${description}\n---\n\n${body.trim()}\n`,
	}];
}

function prompt(id: string, description: string, body: string): CatalogFile[] {
	return [{
		path: `${id}.md`,
		content: `---\nname: ${id}\ndescription: ${description}\n---\n\n${body.trim()}\n`,
	}];
}

export const MARKETPLACE_CATALOG: CatalogEntry[] = [
	{
		id: "code-review",
		kind: "skill",
		name: "代码审查",
		category: "review",
		description: "对改动或指定文件做结构化审查，优先发现正确性、兼容性和测试缺口。",
		version: "1.0.0",
		author: "FloWork",
		license: "MIT",
		tags: ["审查", "PR", "质量"],
		files: skill("code-review", "对改动或指定文件做结构化代码审查，按严重级别列出可执行的问题与建议。", `
# 代码审查

当用户要求审查代码、检查 PR 或评估改动风险时使用本技能。

## 步骤

1. 确认范围：查看 \`git status\`、\`git diff\` 或用户指定的文件；理解改动目的与相关调用方。
2. 先读上下文再下结论：追踪受影响的类型、接口、配置、错误处理和持久化边界。
3. 按优先级检查：
   - 正确性：边界条件、空值、异步竞态、错误传播、状态恢复。
   - 兼容性：已有 API/数据结构是否被破坏；迁移和旧数据是否能读取。
   - 安全性：输入校验、路径越界、权限检查、密钥与敏感日志。
   - 测试：是否覆盖失败路径与回归场景；测试是否真正断言关键行为。
   - 可维护性：重复逻辑、过度抽象、命名和职责是否清晰。
4. 只报告有依据的问题，不编造未看到的代码；区分「必须修复」与「建议改进」。

## 输出格式

- 总体结论：是否可合并 / 主要风险。
- 问题列表：按严重级别排序，每条包含位置、原因、影响和具体修复建议。
- 测试建议：需要补充或运行的检查。

除非用户明确要求，否则不直接修改文件；需要修改时先说明计划并遵循现有审批流程。
`),
	},
	{
		id: "debug-root-cause",
		kind: "skill",
		name: "缺陷根因定位",
		category: "quality",
		description: "用复现、缩小范围、假设验证的方法定位缺陷根因，避免凭猜测打补丁。",
		version: "1.0.0",
		author: "FloWork",
		license: "MIT",
		tags: ["调试", "根因", "复现"],
		files: skill("debug-root-cause", "系统地复现并定位缺陷根因，验证修复而不是猜测性打补丁。", `
# 缺陷根因定位

当用户报告 bug、异常日志或行为不一致时使用本技能。

## 工作方式

1. **明确现象**：记录预期行为、实际行为、触发步骤、环境与最近改动。
2. **稳定复现**：优先用最小命令、测试或脚本复现；无法复现时说明缺少的条件。
3. **缩小范围**：用日志、断点式输出、二分排查或隔离输入，把问题缩小到具体模块和分支。
4. **提出假设并验证**：每次只验证一个可证伪的原因，保留证据；不要同时改多个无关位置。
5. **修复根因**：修正导致问题的逻辑，并检查同类路径是否也有相同缺陷。
6. **回归验证**：新增或更新测试覆盖复现用例，确认修复后不再出现，且未引入新问题。

## 输出

说明根因、修改点、验证结果；如果暂时无法确认，明确列出目前证据、剩余假设和下一步最有效的检查。
`),
	},
	{
		id: "test-coverage",
		kind: "skill",
		name: "测试补全",
		category: "quality",
		description: "根据改动补全测试，优先覆盖边界条件、失败路径和回归场景。",
		version: "1.0.0",
		author: "FloWork",
		license: "MIT",
		tags: ["测试", "回归", "边界"],
		files: skill("test-coverage", "为改动或模块补充高质量测试，覆盖边界、失败路径和回归场景。", `
# 测试补全

当用户要求补测试、修复回归或提高覆盖率时使用本技能。

## 步骤

1. 先读现有测试和项目测试命令，沿用相同框架、夹具、隔离方式和命名风格。
2. 列出行为清单：正常路径、边界值、失败路径、权限/并发/时序和向后兼容。
3. 优先测试可观察行为而不是内部实现细节；避免只断言快照或日志文本。
4. 使用真实临时目录、隔离配置和可控模拟服务，不依赖真实用户数据或外网。
5. 运行新增测试和相关回归；如果某项无法运行，说明原因并给出可复现命令。

## 约束

- 不为了通过测试而放宽生产逻辑的校验。
- 不把测试写成永远通过的空断言。
- 发现现有测试已覆盖的场景时说明原因并补充缺失部分。
`),
	},
	{
		id: "security-audit",
		kind: "skill",
		name: "安全审计",
		category: "security",
		description: "审查认证、输入校验、路径边界、密钥存储与网络暴露面的安全风险。",
		version: "1.0.0",
		author: "FloWork",
		license: "MIT",
		tags: ["安全", "认证", "密钥"],
		files: skill("security-audit", "从认证、输入校验、路径边界、密钥存储和网络暴露面审查安全风险。", `
# 安全审计

当用户要求检查安全风险、评审认证授权或审查网络/文件处理代码时使用本技能。

## 检查范围

- 认证与授权：令牌是否随机且只存哈希、比较是否恒定时间、权限是否按设备/会话最小化。
- 输入校验：长度、类型、白名单、路径越界、符号链接与编码绕过。
- 注入与执行：Shell 命令参数、SQL、模板、HTML、动态代码与插件执行。
- 密钥与日志：密钥是否落盘明文、是否回传界面、错误信息和日志是否泄露敏感值。
- 网络边界：监听地址、TLS/端到端加密、CSP、跨域、重定向、SSRF 与下载限制。
- 资源限制：请求体、并发、超时和内存上限，避免拒绝服务。

## 输出

按严重级别列出发现（位置、攻击前提、影响、修复建议）。没有发现时也要说明已检查的范围与未覆盖项，不虚构结论。
`),
	},
	{
		id: "refactor-plan",
		kind: "skill",
		name: "重构计划",
		category: "workflow",
		description: "在改动前梳理依赖、拆分步骤、风险与验证方式，避免大爆炸式重构。",
		version: "1.0.0",
		author: "FloWork",
		license: "MIT",
		tags: ["重构", "计划", "风险"],
		files: skill("refactor-plan", "为较大改动制定分步、可验证、低风险的重构计划。", `
# 重构计划

当用户要求重构、拆分模块或迁移架构时使用本技能。

## 步骤

1. 阅读相关模块和调用方，画出当前职责与依赖边界。
2. 明确重构目标与非目标；不顺手改变用户未要求的行为。
3. 把改动拆成可独立验证的小步骤，每一步保持构建/测试可运行。
4. 标注风险点：公共接口、持久化格式、并发状态、配置兼容和回滚方式。
5. 优先使用小范围提交式的增量修改；需要删除旧路径时确认没有残留引用。

## 输出

给出目标结构、分步计划、每步验证方式、潜在风险和回滚策略。计划模式中不直接写文件。
`),
	},
	{
		id: "api-contract-review",
		kind: "skill",
		name: "API 契约审查",
		category: "review",
		description: "检查接口参数、返回结构、错误语义和版本兼容性，提前发现破坏性变更。",
		version: "1.0.0",
		author: "FloWork",
		license: "MIT",
		tags: ["API", "兼容", "契约"],
		files: skill("api-contract-review", "审查 API 契约、参数校验、错误语义和向后兼容性。", `
# API 契约审查

当新增或修改接口、IPC、共享类型、数据库 JSON 格式或外部协议时使用本技能。

## 检查点

1. 请求/响应字段是否完整、类型明确、默认值和可选性是否合理。
2. 输入校验是否在可信边界内完成，长度、数量、数值范围是否有限制。
3. 错误是否可区分且不泄露内部路径或堆栈细节；超时与取消是否处理。
4. 旧客户端/旧数据是否仍能工作；新增字段是否可安全忽略。
5. 调用方是否全部更新，文档与测试是否覆盖新契约。

## 输出

按「破坏性变更 / 风险 / 建议」列出问题，给出具体字段和调用位置。
`),
	},
	{
		id: "pr-description",
		kind: "prompt",
		name: "PR 描述",
		category: "docs",
		description: "根据当前分支改动生成结构化 PR 描述（背景、改动、测试、风险）。",
		version: "1.0.0",
		author: "FloWork",
		license: "MIT",
		tags: ["PR", "GitHub", "说明"],
		files: prompt("pr-description", "根据当前分支改动生成结构清晰、可核对的 PR 描述。", `
请检查当前仓库相对默认分支的改动（先查看 git status、git diff 与提交历史），然后生成一份中文 PR 描述。

要求：
1. 只依据实际 diff，不编造未做的改动或测试。
2. 包含以下小节：背景与目的、主要改动、测试与验证、风险与兼容性、后续事项（可选）。
3. 主要改动按模块归纳，不要逐文件流水账；列出关键接口或行为变化。
4. 如果无法确认某条验证是否执行，明确写「未运行」。
5. 输出 Markdown 正文，便于直接粘贴到 GitHub PR。`),
	},
	{
		id: "explain-code",
		kind: "prompt",
		name: "代码讲解",
		category: "docs",
		description: "分层次解释指定代码或模块的流程、数据流、关键决策与风险。",
		version: "1.0.0",
		author: "FloWork",
		license: "MIT",
		tags: ["解释", "上手", "架构"],
		files: prompt("explain-code", "用清晰的结构解释代码流程、数据流、关键约束和潜在风险。", `
请阅读我指定的代码或模块（如果未指定，先询问范围），并用中文讲解：

1. 它解决什么问题，在整体架构中的位置。
2. 主要执行流程与数据流（按调用顺序说明）。
3. 关键类型、状态变化、边界条件与错误处理。
4. 重要的设计取舍和需要特别注意的约束。
5. 可能的坑或改进点（仅列有依据的项）。

避免逐行复述代码，优先帮助我快速理解。必要时给出少量关键代码位置引用。`),
	},
	{
		id: "release-notes",
		kind: "prompt",
		name: "发布说明",
		category: "docs",
		description: "根据提交记录和改动生成面向用户的版本更新日志。",
		version: "1.0.0",
		author: "FloWork",
		license: "MIT",
		tags: ["发版", "更新日志", "CHANGELOG"],
		files: prompt("release-notes", "根据 Git 历史与改动生成面向用户的发布说明。", `
请根据当前仓库的 Git 提交记录、标签与关键改动，生成下一个版本的中文更新日志。

要求：
1. 先总结上次发布标签之后的实际改动；没有依据的内容不要写。
2. 按用户可感知的功能分类：新增、改进、修复、安全/兼容性说明。
3. 每条说明具体、简洁，避免内部重构流水账；重要破坏性变更要明确标出。
4. 输出可直接放入 CHANGELOG 的 Markdown 列表，并附一个简短的版本摘要。`),
	},
	{
		id: "bug-report",
		kind: "prompt",
		name: "缺陷报告",
		category: "workflow",
		description: "把零散的问题描述整理成包含环境、步骤、预期与实际结果的标准缺陷报告。",
		version: "1.0.0",
		author: "FloWork",
		license: "MIT",
		tags: ["缺陷", "复现", "Issue"],
		files: prompt("bug-report", "将问题现象整理为结构化的缺陷报告，便于跟进和复现。", `
请根据我提供的信息（如果有日志或代码请先阅读）整理一份中文缺陷报告：

- 标题：一句话说明现象和影响范围。
- 环境：应用版本、操作系统、相关配置或依赖。
- 复现步骤：按编号写出最小可复现步骤。
- 预期结果与实际结果。
- 错误日志或证据（只保留相关部分）。
- 影响范围与临时规避方式。
- 可能原因假设（明确标注未验证）。

信息不足时先列出需要补充的内容，不要虚构复现步骤或日志。`),
	},
];
