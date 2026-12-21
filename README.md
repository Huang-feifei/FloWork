# FloWork

以 [pi coding agent](https://github.com/badlogic/pi-mono)（`@earendil-works/pi-coding-agent`）为内核、以对话为中心的开发者工具。先支持 Windows。

FloWork 是 **Electron 桌面应用**，不再提供独立 Web 版，也不启动用于应用请求的 HTTP / WebSocket 服务。内置浏览器与项目文件的只读预览服务仍然保留。

## 快速开始

```bash
npm install
npm run dev           # 启动 Electron 桌面应用，支持开发热更新
```

开发环境建议使用项目 `.nvmrc` 指定的 Node 版本；最低要求 Node 22.19。

打开后先到 **设置 → 模型供应商** 填写 API Key（或在“自定义端点”添加 OpenAI 兼容接口），再选择一个项目文件夹开始对话。

`npm run dev` 由 electron-vite 管理主进程、preload 和渲染进程；Vite 开发服务仅用于 Electron 开发热更新，不是可独立使用的网页版。安装包构建见下方「桌面版发布」。

## 数据库工作台

活动栏 **数据库**（欢迎页也有入口）支持 SQLite、PostgreSQL、MySQL 的真实连接、表/视图浏览、字段结构、筛选/排序/分页、SQL 编辑与运行、历史/收藏和 CSV 导出。网络数据库可复用已有 SSH 主机建立本地隧道。

新连接默认只读，读查询由数据库只读连接/事务限制；写操作需关闭只读并逐次确认。查询默认 30 秒超时、最多 5,000 行，可取消；取消/超时不保证写入未生效，不自动重试。使用方式、凭据存储、安全边界及真实数据库集成验证见 **[数据库工作台](docs/database.md)**。

## 远程工作台

活动栏 **远程** 集中管理 SSH 主机、独立终端与分屏、服务器文件与 SFTP 传输队列、本地端口转发和多主机只读监控。终端工具栏可引用选区到 Agent 草稿、管理命令片段和手动记录终端日志。仍使用 FloWork 原有的系统 OpenSSH、pi 会话和工具审批。使用方法和兼容限制见 **[远程工作台](docs/remote-workbench.md)**。

## 项目进程

打开本地项目，展开底部终端面板（Ctrl + 反引号），切换到 **项目进程**。这里按项目列出 FloWork 管理的进程，包括 Agent 和手动启动的服务；可查看 PID、运行状态和退出码。选中一条查看纯文本日志；要结束运行中的进程，点击 **停止** 并确认。

手动启动时，输入在项目目录中运行的前台命令（例如 `npm run dev`），再点 **启动**。命令使用 Windows CMD 或 POSIX sh 语法，应保持前台运行且不需要交互。此页不支持 SSH 项目，也不接管在普通终端或 FloWork 之外启动的进程。

## 浏览器操作（Browser Use）

参考 [Open Vetta 的 Browser Use](https://github.com/openvetta/open-vetta/tree/ecaf9b785e301e7c252f2bea5f58e6e39767c6e8/packages/plugins/presets/browser)，本地父会话通过内置技能调用独立的 `agent-browser` CLI，**不接管右侧内置浏览器**。在本地项目的执行模式中输入 `/浏览器` 搜索技能，或直接发送：

```text
/skill:browser-use 打开 http://localhost:5173，分别以桌面和手机宽度截图，检查导航栏是否遮挡正文。
```

- **设置 → 浏览器操作**：安装固定的 `agent-browser@0.34.0`（需 Node.js 和 npm，默认装在 `~/.flowork/browser-use`，不会改变系统 npm 前缀）。先检测已安装的 Chrome，再按需单独下载 Chrome for Testing。可运行离线启动诊断。安装包内包含技能说明，不预装 CLI 或 Chrome。
- 技能也会引导 AI 首次检查、征得同意后安装。命令使用本地 `bash`，沿用工具审批；计划模式不执行，SSH 运维会话和子代理不注入这个技能。没有增加常驻的浏览器工具定义。
- 活跃浏览器使用独立的随机会话 ID，默认无头；需要观看或手动登录时可要求「用可见窗口」。多账号用不同代号；仅在明确需要时用 `--restore` 跨会话保存登录状态。关闭浏览器不会删除已保存的状态。请勿在聊天中输入密码、验证码或 Cookie。
- 网页内容视作不可信数据。技能要求在提交、发布、购买等操作前向用户确认；这是技能行为约定，不是网站级权限沙箱。需要逐条审查命令时请选择逐项审批。

## 会话产物

打开会话右侧的 **会话文件**，面板顶部的「本轮产物」会列出这轮经工具确认新建的工作区文件。点文件名打开预览，点「引用」把路径填入输入框。本地项目支持直接查看位图和 CSV 表格；CSV 可切换回源码，公式按原文显示，不会执行。原有改动统计和 diff 保留。

面板只根据 `read`、`write`、`edit` 的记录统计；通过 Shell 或外部程序生成的文件，可从「项目文件」打开。PDF、Office 和远程文件的预览行为未变。

## Git 工作台

打开本地 Git 仓库后，从左侧 **Git 工作台** 查看分支、工作区改动、逐文件差异和提交历史。支持暂存 / 取消暂存文件、全部暂存、填写提交信息并提交、切换本地分支、丢弃已跟踪文件的未提交修改、Fetch / Pull / Push，以及使用当前会话模型根据改动生成提交信息。所有 Git 命令由主进程以固定参数执行，不通过 Shell 拼接；不会自动提交、推送或覆盖未跟踪文件。

**Git Worktree**：Git 工作台侧栏支持基于当前 HEAD 新建工作树分支，工作树目录创建在仓库同级的 `.flowork-worktrees/` 下并自动登记为项目，可点击「打开」进入独立会话并行开发；支持移除工作树（未提交修改会阻止删除，可二次确认强制移除）。当前仅支持本地项目，不支持 SSH 项目。

## GitHub 工作台

左侧 **GitHub** 根据本地项目 `origin` 远程地址（`github.com` 的 HTTPS / SSH 地址）读取仓库信息：

- 查看仓库描述、默认分支、Star、打开 Issue 数量
- 浏览 Issue（按打开 / 关闭 / 全部筛选）、正文与评论
- 浏览 Pull Request、分支流向、文件列表和逐文件 patch 差异
- 详情提供「在 GitHub 打开」链接，适合继续在网页上评审或操作
- 可在页面配置 GitHub Personal Access Token（用于私有仓库或更高 API 限额）；Token 用系统安全凭据存储加密保存，不返回界面，也可随时清除。公开仓库无需 Token 即可读取，但匿名 API 限额较低
- **AI 草稿与评论**：在 Issue 或 Pull Request 详情里选择已配置的可用模型，可生成中文回复 / 审查草稿，手动修改后确认发布为 GitHub 评论（需要 Token）。评论发布前会再次确认并显示内容预览；仅支持本地项目。
- **写操作**：在 Issue 详情可关闭 / 重新打开 Issue、添加标签；在 Pull Request 详情可选择评论 / 批准 / 请求修改提交审查，或按 merge / squash / rebase 方式合并 PR。写操作均需要 Token、显示内容或对象预览并在执行前二次确认；合并不可轻易撤销，会明确提示风险。
- 当前不包含创建 / 修改 Issue 正文、提交代码或编辑文件内容。

## 发版中心

左侧 **发布** 面向本地 Node / Electron 项目，将版本更新、更新日志、构建、Git 提交标签推送和 GitHub Release 上传串成可确认的发版流程：

- **项目状态**：读取 `package.json` 版本与下一补丁版本、当前分支与改动数、`CHANGELOG.md`、build 脚本、electron-builder 与 GitHub Token 配置。
- **发版配置**：填写版本号（x.y.z）与发布说明，选择步骤：更新 `package.json` / `package-lock.json` 版本、写入 `CHANGELOG.md`、`npm run build` 与 electron-builder Windows 安装包、`git add -A` 提交（带 `[skip ci]`）、创建附注标签 `v版本号`、推送分支与标签到 `origin`、创建 GitHub Release（draft 上传安装包并校验大小后公开发布）。
- **进度与日志**：任务异步执行并保留最近日志，开始前再次确认；GitHub Release 使用 GitHub 工作台已配置的 Token。
- 当前构建步骤面向 Windows / electron-builder；GitHub Release 要求 `origin` 为 github.com 仓库并配置 Token。

## 能力市场

**设置 → 能力市场** 提供内置官方精选目录（离线可用），包含代码审查、缺陷根因定位、测试补全、安全审计、重构计划、API 契约审查等技能，以及 PR 描述、代码讲解、发布说明、缺陷报告等提示模板：

- 支持按名称 / 描述 / 标签搜索，按技能 / 提示模板与分类筛选。
- 可安装到**全局**（所有项目可用）或**仅当前项目**（写入项目 `.pi`，需要项目已信任）。
- 自动记录已安装版本，目录变更时可识别并更新；支持卸载并清理安装记录。
- 安装内容全部是 Markdown 技能 / 提示模板，不执行安装脚本；安装或卸载后各会话自动重新加载资源，也可在「技能与扩展」中统一启用 / 禁用。
- 扩展与 pi 包仍在「技能与扩展」中通过本地路径或 npm / git 来源安装。

**自定义目录来源**：在能力市场点「目录来源」可添加 HTTPS JSON 地址（本地测试允许 `localhost` HTTP），添加和同步时会校验格式、能力 ID、文件路径与大小并缓存到本机 `marketplace-cache/`；同步失败保留旧缓存并显示错误。来源可移除，已安装文件会保留并仍可卸载。目录格式示例：

```json
{
  "version": 1,
  "name": "团队能力目录",
  "categories": [{ "id": "team", "label": "团队能力" }],
  "entries": [{
    "id": "team-release-checklist",
    "kind": "skill",
    "name": "发布检查清单",
    "category": "team",
    "description": "发布前检查清单与回滚步骤。",
    "version": "1.0.0",
    "author": "平台团队",
    "license": "MIT",
    "tags": ["发布"],
    "files": [{ "path": "SKILL.md", "content": "---\nname: team-release-checklist\ndescription: 团队发布检查清单\n---\n\n# 发布检查清单\n" }]
  }]
}
```

约束：`version` 必须为 `1`，每个来源最多 100 个条目，ID 全局唯一（不与内置目录重复），单个文件 ≤ 256 KB、单条目总大小 ≤ 512 KB；技能必须包含 `SKILL.md`，提示模板必须只包含一个 `.md` 文件。

## 输入框能力面板与提示词优化

输入框工具栏的 **能力** 按钮打开能力面板：搜索技能、提示模板与扩展，按分类筛选，支持收藏和最近使用；选择后将对应斜杠命令填入输入框，不会自动发送。

工具栏的 **优化** 按钮使用当前会话模型改写草稿，显示原文与优化后对比，可手动修改后采用；只替换输入框内容，不会发送消息或执行任务。该功能会产生一次额外的模型请求，遵循当前模型配置。

## AI 修改检查点

AI 每轮用户消息开始时建立一个检查点；在 `write` / `edit` 执行前保存原文件或记录新建状态，按会话保存到本机数据目录。右侧工具面板的 **检查点** 可查看每轮涉及的文件，并恢复到该轮之前：恢复前自动保存当前状态为新的安全备份，报告已恢复和移除的文件，并刷新工作区文件。检查点只覆盖 `write` / `edit`，不追踪 Shell 命令、外部程序或终端产生的修改；SSH 运维项目不支持。

## 自动化：定时与批量任务

左侧 **自动化** 提供两类在 FloWork 运行时执行的任务，记录保存在本机 `automation.json`：

- **定时任务**：单次、每隔 N 分钟、每天、每周或 5 段 Cron（分 时 日 月 周，本机时区）；可启用/暂停、立即运行、选择每次新建会话或接着上次会话继续，查看执行历史。
- **批量任务**：把同一提示词分发到多个本地项目目录，每个项目使用独立会话；可设置并发数（1–4）和单项目超时（1–120 分钟），查看每个项目的成功/失败/需要确认状态和输出，并取消正在运行的批次。

自动化使用真实 pi worker 会话，不绕过权限：固定使用按需审批模式，遇到工具审批请求、扩展提问或超时立即停止并记录原因，不会自动批准。SSH 远程项目、子代理、应用关闭期间的错过调度不执行；任务完成和失败结果会进入消息中心。

## 远程连接（第一阶段：局域网会话控制）

在 **设置 → 远程连接** 启用局域网服务（默认端口 47820）后，页面显示电脑的局域网地址、一次性 8 位连接码 + 6 位密码、一次性配对链接以及局域网配对二维码；也可输入端口后重新启用。手机在同一 Wi-Fi 扫码或打开电脑地址，输入连接码和密码（或直接打开配对链接）即可进入移动网页控制台：

- 查看电脑上当前打开的会话，继续发送提示词，运行中可加入队列或停止。
- 打开本地项目的新会话或历史会话。
- 查看消息、接收审批 / 提问请求并明确允许、拒绝或回答；远程不能使用 `new_session` 等未列入白名单的命令。
- 页面由桌面进程在 `resources/remote-pwa/` 提供，手机端无需安装；配对获得独立设备令牌，可在设置页查看在线状态和解除配对。
- 顶部「文件」入口可浏览当前项目目录（仅限已登记本地项目路径内）、预览文本和图片、下载文件到手机、上传最大 8 MB 文件到当前目录；所有路径拒绝越级和符号链接越界。
- 浏览器通知：在 HTTPS/中继或允许通知的浏览器中点击顶部「通知」授权后，离开页面时任务完成或出现工具审批会发送系统通知（受浏览器后台限制，不依赖公网推送服务）。

**Windows 桌面画面与键鼠控制**：在已配对设备旁可单独勾选「允许桌面控制」（默认关闭，需再次确认）。开启后，手机控制台顶部出现「桌面」入口，可查看主屏画面并用触摸/点击、右键、双击、滚轮、文字和常用按键操作电脑；只有手机停留在桌面页面且授权有效时才持续抓屏，离开页面、撤回授权、关闭服务或退出应用会立即停止。画面为 ~2fps 的 JPEG 帧，输入通过常驻 PowerShell 调用 Windows `user32` 注入；macOS / Linux 暂不支持。首次输入时 PowerShell 需要短暂启动时间。

**自托管外网中继**：项目提供 `relay/server.mjs`（部署说明见 `relay/README.md`）。把 `relay/` 与 `resources/remote-pwa/` 部署到自己的 HTTPS 服务器（或放在 Caddy/Nginx 反代后），在设置页填写中继地址并保存连接。桌面端通过 `/relay-host` 主动连出，中继同时托管手机 PWA 页面并转发配对 API 与 WebSocket（含远程桌面帧与输入），因此电脑无需公网入站端口。

**中继端到端加密**：通过 HTTPS 打开 PWA 时（WebCrypto 可用），配对请求与响应、以及 WebSocket 握手后的全部 API 请求、响应、推送与桌面控制帧均由手机与电脑使用每台设备独立的 256 位密钥加密（AES-256-GCM，带序号防重放，HMAC 双向握手校验电脑身份）；二维码/链接中的配对令牌放在 URL `#` 片段内，不会发送给服务器。中继仍能看到房间标识、连接地址与消息长度/时序，但无法读取配对令牌、设备密钥、文件内容、会话消息或桌面画面。局域网 HTTP 且非安全上下文时 WebCrypto 不可用，会回退为仅依赖可信局域网的明文模式；需要端到端加密时请使用 HTTPS 中继。

局域网版本使用可信 HTTP；关闭 FloWork 或关闭远程访问后连接立即断开；设备自动释放其新建的远程 worker 会话，不影响电脑上的项目和聊天记录。

## 消息中心与桌面通知

点击标题栏铃铛打开 **消息中心**：保留本机最近 200 条提示、警告和错误记录，支持按分类筛选、删除单条和清空记录；未读消息显示角标。消息历史只保存在本机 `localStorage`，不会上传。窗口未聚焦或隐藏时，新的应用提示会同时通过系统桌面通知显示（受系统通知权限与勿扰模式控制）。

## 本地知识库

左侧 **知识库** 管理工作区根下的 `.flowork/knowledge/*.md`：新建、编辑、删除、全文搜索（匹配名称与内容并定位行）、Ctrl+S 保存、未保存提示与「引用到输入框」；AI 只有在引用或实际读取对应文件时才会消耗上下文。知识文档是项目普通文件，可以自行决定是否提交到 Git；仅支持本地项目。

内置 `project-knowledge` 技能（`/skill:project-knowledge`）会指导 AI 先列出或搜索 `.flowork/knowledge/`，再按需读取相关文档，避免把整个知识库一次性加载进上下文；也可以直接点击知识库的「引用到输入框」交给 AI。

## 智能体中心

左侧 **智能体** 可视化创建、编辑和删除子代理定义：用户级写入 `~/.flowork/agent/agents/`，项目级写入 `.pi/agents/`，支持名称、描述、工具列表、模型和系统提示词；项目级同名可覆盖用户级。修改后新建或切换本地会话即可用于 `subagent` 调用，SSH 运维会话和计划模式不启用子代理。

左侧 **团队** 可把多个智能体组合成团队（最多 8 名成员，支持角色和分工说明），配置保存在用户级 `<agentDir>/teams.json`。会话中通过 `subagent({ team: "团队名", task: "任务说明" })` 并行运行全部成员，每名成员使用独立上下文和各自角色分工，受子代理最大并行数限制；团队调用同样经过一次工具审批，成员内部的数据库 / SSH 连接仍逐次确认。项目级代理被加入团队时遵循项目信任确认。

## 设计画布

**从风格模板开始**：打开本地项目，进入 **设计 → 从模板新建**。按名称、描述、分类、浅色/深色筛选；卡片展示封面，悬停或选中后可查看隔离沙箱中的静态 demo 页面预览（禁用脚本和外链加载）。FloWork 离线内置 [Open Vetta 模板目录](https://github.com/openvetta/vetta-design-templates/tree/1694b21961ad61279a91da448a07d092f509b72c) 的 62 套风格（Meadow Buddies 因上游参考授权不明只保留书面规范和 tokens，不附带 demo/封面）。新 `.vetd` 包含可编辑的风格起始页、带体系 frontmatter 的 `DESIGN.md`、`theme.css` 和附带来源与许可的 `TEMPLATE-LICENSE.txt`；同名设计不会被覆盖，也不会自动发送消息。

**应用到已有设计**：在已打开的设计上点 **设计体系**，选择风格并确认。应用前自动备份 `theme.css`、`DESIGN.md`、`frames/` 和 `components/`（备份位于 `.snapshots/design-system-backup/`）。有画框时写入规范与备份，并把按规范重设的提示加入会话输入框，由你检查后发送；无画框时直接写入主题。可在设计体系对话框中一键还原应用前备份，删除设计不会影响其他项目文件。

**从对话直接做设计**：打开本地项目的会话，在输入框打 `/`（也可输入 `/设计` 搜索），选择内置技能 `flowork-ui-design`。无需安装。比如发送：

```text
/skill:flowork-ui-design 做一个深色的数据库管理首页
```

发送后右侧会打开设计面板。AI 在原有审批规则下新建或修改 `.vetd`，创建后自动选中新稿；点击 **启用实时预览** 并确认即可看到渲染结果。计划模式仍不允许直接写文件。也可以从画布开始：

1. 打开本地项目，从活动栏进入 **设计**。选择已有 `.vetd`，或点 **新建设计** 生成带首页示例的设计文档；不会覆盖同名文档。
2. 选中画框，点 **启用实时预览** 并确认。FloWork 离线编译 TSX 和本地样式，源码保存后自动更新。未启用时仍可平移、缩放、查看原有快照。
3. 实时预览显示后，点 **截图让 AI 调整**，FloWork 会把当前可见画框的截图和源码路径一起加入会话草稿，右侧保留选中的画框。截图不包含应用工具栏或其他窗口；发送前可移除图片。不支持图片的模型可用 **让 AI 调整** 仅带源码路径。补充要求后自行发送，文件修改继续走原有工具审批。
4. 只改某个局部时，点 **点选元素**，再在实时画框中点击。FloWork 会阻止这次点击触发原型交互，并把带蓝框的截图、元素摘要和画框路径加入草稿。按 Esc 或点 **取消点选** 可退出，不会发送消息。

**交互模式与设备预设**：实时预览上方工具栏可切换「交互」开关（关闭后预览不响应鼠标和键盘），使用后退 / 前进 / 回到首页 / 刷新按钮，以及查看当前 HashRouter 路由路径。同一 `.vetd` 内所有有效画框会一起编译进路由表：当前选中画框作为首页匹配 `/*`，其他画框匹配 `/<画框 ID>/*`，因此可用 `<Link to="/settings">`、`useNavigate` 等 React Router 能力跨画框点击跳转；缺文件、符号链接或越界的其它画框会被跳过，不阻断当前画框。后退/前进/刷新会保留当前路由。设备预设支持适应画框、桌面 1440×900、笔记本 1280×800、平板 768×1024 和手机 390×844；预设只影响本次预览视口，不修改设计稿尺寸。

实时预览运行在独立的 Chromium 沙箱内，不使用 Node.js 或 FloWork 的应用桥；不启用项目构建脚本、预览服务端或自动依赖安装。支持设计目录内相对导入、内置 React / React Router、Tailwind 和本地 CSS；第三方插件、外部依赖和远程项目不在这一版范围内。

**设计历史版本**：设计画布工具栏的「版本」可手动保存当前设计源码快照（DESIGN.md、theme.css、design.json、frames、components、模板许可），最多保留最近 20 个版本在 `.snapshots/design-versions/`。恢复旧版本前会自动把当前状态保存为新的安全版本。

**.vetdz 导出 / 导入**：工具栏「导出」把当前设计源码打包为 `.vetdz` zip 文件（不包含 `.snapshots`），「导入」读取 `.vetdz` 并创建新的 `.vetd` 设计；路径、文件数、解压体积与符号链接均有校验，拒绝越界路径和同名覆盖。

**画框批注与 PNG 导出**：画框预览下方可添加针对当前画框的批注（保存在设计目录 `annotations.json`），支持标记已解决、修改、删除，并将未解决批注一键加入会话输入框交给 AI，不会自动发送。实时预览就绪时可点「导出 PNG」保存当前画框截图（过大时自动改为 JPEG），仍受 8 MB 上限约束；「导出 PDF」使用当前预览视口尺寸（设备预设时按预设尺寸，否则按画框尺寸）生成单页 PDF（无页边距、保留背景），上限 32 MB。

## 会话用量

底部状态栏右侧的用量入口会打开当前会话的用量卡。顶部显示**最近一次有用量数据的请求**占用的上下文窗口、剩余空间和缓存命中率；面积图按最近请求的缓存读取、缓存写入、未缓存输入、输出与模型剩余容量分区（容量未知时不强行绘制比例图，可切换为明细列表）。下方单独列出当前分支已载入请求的累计输入、输出、参考费用、已计量请求数和**本分支累计缓存命中率**，与“最近请求缓存命中率”分开显示。

切换项目或会话时卡片跟随当前会话。面板只展示已收到的用量字段，不把系统提示词、工具结果等拆成供应商未提供的分类，也不估算未知容量或缺失的明细。自定义供应商若未在 models.json 声明 `promptCache` 生命周期（以及用于续期决策的价格），Pi 不会自动发送缓存续期请求；长时间运行子代理或空闲超过供应商 TTL 后的首个请求显示 0% 属于缓存过期。

## 计划与共同决策

输入框下方的 **执行模式** 下拉菜单可切换为 **计划模式 · 只读**（每个会话独立保存，新会话默认执行模式）：

1. 描述需求后，AI 先读取、浏览和搜索项目，不修改文件、不调用 Shell 或未知工具；计划限制优先于「自动审批」及「本会话始终允许」。
2. 需要你决定取舍时，AI 可以发起问题：选择候选方案，或选择「其他（自行填写）」补充要求。执行过程中也能提问。
3. AI 通过 `submit_plan` 提交完整计划后，界面显示计划正文。点击 **确认计划并执行** 才自动进入执行模式，原有工具审批仍然生效。
4. 选择 **暂不执行，继续讨论**、取消或中断，不会授权实施；下一条消息可补充修改意见。运行或等待应答时，先结束/中断再手动切换模式。

这是对模型工具调用的工作流限制，不是扩展代码或本机程序的安全沙箱。运维会话仍使用远程工具，不会为计划模式启用本地目录搜索。

## 项目记忆

打开本地项目，点击导航栏中的 **项目记忆**，或在右侧工具面板选择 **项目记忆**。可查看、编辑、保存与清空 Markdown 记忆，适合记录项目概况、开发约定、关键决策及常用命令；最多 16,000 字符。

- **跨会话共享**：记忆按本地项目规范路径隔离，新会话和已有会话的后续模型请求自动加载最新内容，不需要重复粘贴聊天摘要。
- **可控更新**：AI 通过 `read_project_memory` 读取，通过 `propose_project_memory` 提议更新；界面展示差异，必须点击 **确认保存记忆** 才会写入。自动审批不跳过记忆审核；计划模式只能读取，不能更新。拒绝、取消、中断或切换会话都不会批准旧提议。
- **防止覆盖**：保存会校验版本；另一会话已更新时拒绝覆盖，需重新加载并核对。界面切换项目或面板时保留未保存草稿，但退出应用不会保存草稿。
- **存储与隐私**：保存在 `~/.flowork/project-memory/`（`FLOWORK_DATA_DIR` 可覆盖其父目录），不写入项目仓库，不自动同步；内容为本机明文，加载时会随请求发送给当前模型供应商，请勿保存密码、API Key 等敏感信息。清空不会删除历史聊天或撤回已发送内容。

首版仅支持本地父会话，不为 SSH 运维项目或子代理独立会话注入记忆；不提供后台自动提炼、向量检索和记忆历史版本恢复。项目记忆属于参考资料，不代表工具执行或工作流授权；审核规则不是本机文件系统安全沙箱。存储、审批及桌面交互的验证方法见 [项目记忆](docs/project-memory.md)。

## 子代理

把任务委派给拥有独立上下文窗口的子会话，适合代码侦察、独立审查、并行调查等不需要占用主会话上下文的场景。

agent 定义放在：

- 用户级：`~/.flowork/agent/agents/*.md`
- 项目级：`<项目>/.pi/agents/*.md`（项目未受信任时先确认）

```md
---
name: reviewer
description: 代码审查
tools: read, grep, find, ls
model: provider/model-id
---

你是一个代码审查代理……
```

`model` 省略时继承当前会话的模型和思考等级；`tools` 省略时使用内置工具（`read` / `bash` / `edit` / `write` / `grep` / `find` / `ls`）。项目级 agent 与用户级同名时，项目级优先。

同一项目、同一 agent 定义、工具集和模型参数的子代理会复用稳定的提示词缓存亲和标识，便于重复或并行调用共享系统提示词与工具定义缓存；子代理仍使用独立内存会话，不共享聊天内容或工具执行状态。父会话在长时间子代理运行期间可能按供应商 TTL 过期，返回后的首个请求命中率可能为 0%，不代表提示词前缀被改写。

子代理的全局行为可以在「设置 → 子代理」中配置：总开关、`parallel` 的最大任务数 / 并发数、默认模型，写入 `settings.json` 的 `flowork.subagent`，不需要手动编辑 JSON。agent 文件写了 `model` 时仍以 agent 为准；总开关和运行参数在新建或切换会话后生效。

`subagent` 支持三种模式：

- `single`：一个 `agent` + 一个 `task`
- `parallel`：默认最多 8 个任务、4 个并发，可在设置页调整
- `chain`：按顺序执行，后续任务可用 `{previous}` 引用上一步输出

审批边界：`subagent` 工具本身按当前审批策略确认一次（默认 / 全部确认模式会弹窗，自动审批模式不弹）；批准后，子代理内部的普通工具调用自动执行，不再逐个弹审批。数据库 / SSH 连接属于例外：子代理执行 `ssh`、`psql`、`mysql` 等连接命令前，仍会通过父会话逐次请求确认。请在批准前确认 agent 与任务范围。子代理在独立上下文中运行，结果显示在父会话的工具块中，运行中可看到流式进度。

运行与停止：输入框上方的 **子代理** 标签显示本轮有哪些子任务，以及排队、运行、正在停止、已停止、完成或失败的状态。点标签可查看详情；本轮结果保留到下一轮开始。对话里的执行记录默认不自动展开子代理详情，也可以从右侧 **工具面板 → 执行树** 回看。每个任务可点 **停止此任务**；同一批次可点 **停止全部子代理**，同时取消尚未启动的排队任务。单个并行任务停止不影响其他并行任务；链式步骤停止后不再运行后续步骤。历史记录不显示停止按钮，旧卡片不能控制新任务。

停止是协作式取消，执行中的工具退出后才显示“已停止”；不强制杀进程、不回滚已完成操作，也不保证第三方工具立即响应。会话输入框的 **中断 / Esc** 仍会请求停止整个当前任务及其子代理；设置里的启用开关不是停止按钮。当前没有统一的子代理运行超时。

限制：子代理只在本地会话可用，运维（SSH）会话不注册；计划模式下 `subagent` 会被阻止；子会话不落盘；单个任务输出上限 50KB。

## MCP 服务（Model Context Protocol）

支持通过 [Model Context Protocol](https://modelcontextprotocol.io) 接入任意本地命令行（stdio）或远程（streamable-http）工具服务器。

- **配置入口**：进入 **设置 → MCP 服务**，可视化添加、编辑、启用/禁用或删除 MCP 服务；提供 Fetch、Filesystem、Git、Puppeteer、SQLite 等常用官方模板一键填入。也可以在 **设置 → 配置文件** 直接编辑 `mcp.json`。
- **配置范围**：全局服务保存在 `~/.flowork/agent/mcp.json`；项目专属服务可在项目根目录创建 `.pi/mcp.json`（需受信任项目）。
- **工具挂载与审批**：服务连接后，导出的工具自动映射为 `mcp__<服务名>__<工具名>` 注册给模型调用。MCP 工具完全接入 FloWork 的审批流，默认模式下修改与非只读工具需逐次确认，计划模式下默认阻止未放行工具，保障系统安全。

## 架构

```text
界面（React 19 + Tailwind 4 + zustand）── src/renderer
   │  Transport：Electron IPC（preload，JSON 字符串跨桥）
Electron 主进程 ── src/main（窗口、原生对话框、内置浏览器与 IPC 校验）
   │  后端核心 Backend ── src/core（请求分发、会话、文件、SSH 与数据库）
   │  worker 消息：命令 / 响应 / 事件 / 登录交互（src/shared/protocol.ts）
pi worker ── src/worker（Electron utilityProcess）
   ├─ service worker × 1：会话列表、供应商与模型、登录 / 登出、测试连接、配置文件读写
   └─ session worker × N：每个打开的工作区一个，承载 pi AgentSessionRuntime
```

- pi 以 **SDK** 方式运行在独立子进程中：可以使用 SDK 的完整能力（会话树导航、OAuth 登录、资源重载等），pi 或扩展崩溃不会影响界面和后端。
- 内部协议的命令和事件命名沿用 pi RPC，并补充了 RPC 没有的能力（`navigate_tree`、`list_sessions`、交互式登录、配置读写等）。
- **适配层**：pi 的类型只在 `src/worker/adapter.ts` 中解读，界面只依赖 `src/shared/protocol.ts`。升级 pi 时优先检查适配层。pi 版本锁定在 `1.7.0`。
- **应用请求安全边界**：仅通过 preload 的 Electron IPC 暴露类型化 API，主进程校验请求来自应用窗口的主框架与合法应用地址；不监听应用控制端口。
- **内置浏览器**：网页由主进程的 Electron `WebContentsView` 承载，渲染进程只通过 IPC 下发标签命令与视口矩形，网页内容不进入应用渲染进程；网页运行在独立隔离 session 中，权限、下载、非 HTTP(S) 导航与应用自身地址一律拒绝（详见「发布版的安全边界」）。
- **运行时**：桌面主进程与 pi worker 使用 Electron 自带的 Node，不依赖用户另行安装 Node。源码开发要求 Node ≥ 22.19（项目 `.nvmrc` 为 24.21.0）。部分独立测试工具通过 `scripts/runtime.mjs` 选择合适的 Node（当前 Node → `FLOWORK_NODE` → nvm → Electron Node 模式），这不提供独立应用后端。

## 目录

```text
src/
  shared/protocol.ts        内部协议：数据形状、worker 命令与事件、Transport 信封
  shared/browser.ts         内置浏览器（桌面版）：标签状态、命令、IPC 通道与地址规范化
  core/                     后端核心（无 Electron 依赖）
    backend.ts              请求分发、推送、配置变更后通知各会话刷新
    worker-manager.ts       worker 启动、请求关联、退出处理（启动方式由外壳注入）
    fs.ts / paths.ts        文件系统检查、pi 配置目录
    smoke-checks.ts         桌面后端冒烟检查
  worker/                   pi worker
    session-host.ts         承载 pi 会话
    service-host.ts         供应商、登录、测试连接、配置文件
    flowork-extension.ts    工具审批与 write diff
    planning.ts             计划 / 执行模式、ask_user、submit_plan
    subagent.ts             内置子代理入口（工具注册、项目确认）
    subagent/               子代理发现、执行、编排与格式化
    trust.ts                项目信任
    ops-tools.ts            SSH 运维工具
    session-files.ts        历史会话的校验、重命名与删除
    config-file.ts          settings.json / models.json 的串行写入与原子替换
    adapter.ts              pi → FloWork 数据适配
  main/ + preload/          Electron 主进程与 IPC 桥；main/browser.ts 承载内置浏览器视图
  renderer/                 桌面界面
    src/api/                Electron IPC Transport 与类型化 API
    src/lib/session-tree.ts 会话树压平与当前分支计算（供窄轨使用）
    src/components/settings 设置页：模型供应商 / 自定义端点 / 偏好设置 / 子代理 / 配置文件
scripts/                    桌面截图与隔离 Electron / IPC 回归脚本
```

## pi 配置目录

默认使用 `~/.flowork/agent`，与 pi CLI 的 `~/.pi/agent` 隔离，其中存放 auth.json、models.json、settings.json、sessions/、skills/、agents/ 等。可以通过环境变量 `FLOWORK_PI_AGENT_DIR` 覆盖。

FloWork 自己的数据放在 `~/.flowork/`：projects.json（项目与分组）、hosts.json（SSH 主机；桌面版的密码经系统加密后保存）、databases.json（数据库连接、历史与收藏；桌面版密码优先系统加密）、trust.json（项目信任决定）、hosts/（运维会话的本地占位目录，pi 按它归档会话记录，不存放服务器文件）。设置页中的所有修改都写入 pi 配置目录：

| 设置页 | 写入 |
| --- | --- |
| 模型供应商（API Key / OAuth 登录 / 登出） | auth.json（明文；桌面版计划改用系统加密存储） |
| 自定义端点 | models.json 的 `providers` |
| 能力市场 | 用户级写入配置目录 skills / prompts；项目级写入项目 .pi；安装记录在 marketplace-installed.json |
| 偏好设置 | settings.json |
| 子代理 | settings.json 的 `flowork.subagent` |
| MCP 服务 | mcp.json 的 `mcpServers` |
| 配置文件 | 直接编辑 settings.json / models.json / mcp.json（auth.json 不在页面中显示） |

## 命令

```bash
npm run dev           # 桌面开发模式（Vite 热更新）
npm run build         # 构建到 out/
npm run pack:win      # 构建并打包成免安装目录 release/win-unpacked/（用于验证，可直接运行 FloWork.exe）
npm run dist:win      # 构建并打包成 Windows 安装包 release/FloWork-<版本>-x64-setup.exe
npm run smoke         # 构建并运行桌面版冒烟测试；加 --screenshot <path.png> 可保存截图

npm run typecheck     # 类型检查（全部代码）
npm run build:test    # 构建无网络监听的 Electron IPC 回归入口（先 npm run build）
npm test              # 类型检查 + 桌面与测试入口构建 + 全部回归；-- --no-build 跳过检查与构建；加关键字筛选，如 npm test -- hosts
```

Electron 二进制在首次运行（`npm run dev`）与打包（`npm run pack:win` / `npm run dist:win`）时下载；网络受限时可以设置镜像：`set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`（打包时同样读这个环境变量）。

## 桌面版发布

打包配置在 `electron-builder.yml`，产物写到 `release/`（已忽略，不入库）：

- `npm run pack:win` 出免安装目录 `release/win-unpacked/`，不需要 nsis 工具链，适合本地验证。
- `npm run dist:win` 出 nsis 安装包（可选安装目录、创建桌面快捷方式、不要求管理员权限）。

发布 Windows 桌面版时，请为对应源码创建 `vX.Y.Z` 标签，并在公开的 GitHub Release 上传 `FloWork-X.Y.Z-x64-setup.exe`；确认附件上传完成后再公开发布。客户端只检测有此附件的正式版，不把内核版本或预发布版算作应用更新。

已打包的 Windows x64 客户端会在启动后、窗口重新获得焦点时及运行期间定期检查新版，也可选择「帮助 → 检查应用更新」。支持后台更新的客户端在左下角直接显示下载进度，不打断工作。安装包通过文件大小和 SHA-256 校验后，可以选择「重启安装」；新版更新流程由 Windows 安装器显示实际安装进度。不会自动重启，有正在运行或等待交互的会话时不能安装。缺少可校验的摘要或下载失败时，可手动下载安装。更新检查不发送项目配置或凭据；v1.1.9 及更早的旧客户端不支持后台下载。

打包内容只有 `out/main`、`out/preload`、`out/renderer` 与 package.json 里的生产依赖；测试入口（`out/test-support`）、开发脚本与源码不进安装包。`node-pty` 与 `esbuild` 带原生模块 / 可执行文件，通过 `asarUnpack` 解包到 `app.asar.unpacked/`（asar 内的 `.node` 加载不到、`esbuild.exe` 也执行不了）。`npmRebuild` 关闭：node-pty 自带 N-API 预编译二进制，跨 Electron ABI 可用，不需要本地 C++ 工具链。

应用图标在 `build/icon.ico`（electron-builder 的默认资源目录，打包时自动使用；`build/icon.png` 为界面用的大图）。

发布版的安全边界：

- **CSP**：`renderer.config.ts` 中的插件只在生产构建往 `index.html` 注入 `Content-Security-Policy`；生产界面的后端通信走 IPC，`connect-src` 仅允许自身；开发模式不注入，否则 Vite HMR 的内联脚本与 websocket 会被挡掉。具体策略见该文件里的注释。
- **外链白名单**：主进程只把 `http:` / `https:` 链接交给系统浏览器（`setWindowOpenHandler`），其它协议一律拒绝并打日志；页面内导航（`will-navigate`）只允许留在应用自身，其余同样交给白名单处理。
- **内置浏览器**：网页运行在独立隔离 session（独立 partition、禁缓存），权限请求、设备权限、屏幕共享与下载一律拒绝；只允许 HTTP(S)，`will-frame-navigate` / `will-redirect` 拦截非白名单导航与重定向；禁止访问 FloWork 应用自身地址（包括开发时的 Vite 地址）；弹窗需用户手势（1 秒内点击 / 回车）才开新标签，否则拒绝。
- **凭据**：hosts.json 里的 SSH 密码在桌面版经 Electron `safeStorage`（Windows 上为 DPAPI，绑定当前系统用户）加密后落盘为 `passwordEnc`，旧的明文密码在首次读取时自动迁移。auth.json 由 pi SDK 直接读写，目前仍是明文，见路线图。
- **单实例**：启动时申请单实例锁，重复启动会把已有窗口叫到前台后退出。projects.json / hosts.json / databases.json 的写入队列都在进程内，双开会互相覆盖。
- **崩溃与日志**：主进程未捕获异常 / 未处理的 Promise 拒绝、渲染进程崩溃都会写入 `~/.flowork/logs/main.log`（超过 2 MiB 轮换为 main.log.1）。渲染进程崩溃时提示重新加载，重载 / 崩溃都会回收该界面名下的会话（后台 worker 不会变成没人能连的孤儿进程）；连续崩溃 3 次直接退出不再弹框。

## Pi 内核随桌面版更新

Pi 固定随 FloWork 桌面安装包发布，应用启动时始终使用安装包内置的版本。不再提供独立内核更新、签名内核包发布或重启切换入口；更新 Pi 请使用「帮助 → 检查应用更新」安装新版 FloWork。

旧版下载的内核目录及选择记录不再读取，也不会自动删除；现有认证、配置、会话记录和项目文件保持不变。

## 已实现

- 数据库：SQLite / PostgreSQL / MySQL 连接管理、SSH 隧道、表/视图与字段结构、筛选/排序/分页、SQL 高亮/格式化/运行、历史/收藏、CSV 导出；默认只读、逐次写入确认、超时/取消与结果上限
- 对话：流式输出、思考过程、终端式工具调用展示、Markdown 渲染
- 运行中投递：任务运行中继续输入时，Enter 排队（当前轮结束后执行）、Ctrl+Enter 插话（在工具调用之间插入送达）；输入框上方显示待发送队列，可拖拽或 ↑↓ 调整顺序，也可一键取回输入框（文字和图片一起恢复）
- 工具审批：修改与命令前确认（默认）/ 全部确认 / 关闭；可“本会话始终允许”某个工具；**数据库客户端（`psql` / `mysql` / `sqlite3` 等）和 SSH / 远程连接命令在任何模式下都逐次确认，不能“本会话始终允许”**；拒绝原因会告诉模型
- 计划与共同决策：按会话切换计划/执行模式，只读限制、交互提问、计划确认后执行；拒绝或中断不授权
- 子代理：`subagent` 支持 single / parallel / chain，子会话拥有独立上下文；agent 可放在用户级 `~/.flowork/agent/agents/` 或项目级 `.pi/agents/`，项目级需要信任；「设置 → 子代理」可配置总开关、最大任务数 / 并发数和默认模型，写入 settings.json 的 `flowork.subagent`；`subagent` 整体审批一次，内部普通工具自动放行，数据库 / SSH 连接仍逐次确认；计划模式禁用，运维会话不启用
- 修改 diff：edit 使用 pi 自带的 diff；write 由 FloWork 扩展在执行前快照、执行后生成 diff
- 会话树窄轨：会话区右缘一条竖轨，每个用户消息一条横条（屏幕上可见的最亮、当前分支上其余淡亮、其他分支最暗，当前位置加粗，分叉点带竖线与缩进）；悬停弹出节点卡片，可回到任意节点继续（用户消息会填回输入框以便修改重发）、分叉为新会话、节点标签。命令面板与标题栏「会话」菜单可隐藏 / 显示窄轨（默认显示，选择记在 localStorage）
- 会话输出滚动：默认跟随最新输出（内容长高即贴底，不做滚动动画，避免流式输出时追不上）；上滚查看历史后停止跟随，并浮出「回到最新」按钮。长会话分段渲染：打开时只挂最近 80 条消息，滚到顶部自动再加载 80 条，也可一键全部显示
- 会话折叠：历史轮次里连续的「思考 + 工具调用」收成一行摘要（思考字数 + 工具名，点击展开），正在运行的那一轮始终展开；会话头部「展开过程」按钮、标题栏「会话」菜单与命令面板可切换，选择记在 localStorage
- 远程主机（SSH）：添加 SSH 主机（ssh-agent / 私钥文件 / 密码，端口与默认目录可选，可测试连接并探测远端平台与 Node 版本）。密码登录使用 OpenSSH 自带的 `SSH_ASKPASS`（不需要 sshpass）。从左侧「远程」打开工作台，可搜索主机、查看最近连接和项目分组。点击卡片打开 SSH 终端；卡片的「⋯」菜单可打开运维会话，也可浏览服务器目录并添加为项目。连接从默认目录或登录用户的主目录开始。远程操作都走系统 `ssh`，因此 `~/.ssh/config` 的主机别名、ssh-agent、known_hosts 与 ProxyJump 都能直接复用。远程删除是永久删除（不进回收站）。服务器重装系统等导致主机密钥变化时，弹出对话框并排显示本机记录与服务器当前的指纹，用户核对并勾选确认后才更新 known_hosts（旧文件由 OpenSSH 备份为 known_hosts.old；写入前再扫描一次，指纹又变了则取消），随后自动重新连接。主机列表保存在 `~/.flowork/hosts.json`
- 运维会话（远程项目）：pi 仍在本机运行，API Key 不离开本机；`bash` / `read` / `write` / `edit` 四个工具通过 SSH 在服务器上执行（`src/worker/ops-tools.ts`，沿用 pi 自带的工具定义、只替换 operations）。会话开始时探测主机画像（发行版、包管理器、init、资源、防火墙、常见服务），连同运维守则写进系统提示词。审批按命令风险（`src/shared/command-risk.ts`）判断：只读命令在默认模式下自动执行；高危命令（删除系统目录、格式化、重启、停 sshd、改 sshd_config / 防火墙 / 账号、`curl | sh` 等）在任何模式下都要确认，且不能「本会话始终允许」；数据库 / SSH 等连接命令同样逐次确认，不因审批关闭或本会话允许而放行。`write` / `edit` 覆盖已有文件前在服务器上备份为 `<文件>.flowork-bak-<时间戳>`（保留权限与属主）。命令在远端以独立进程组运行，中断或超时时整组结束；stdin 关闭，交互式命令不会卡住会话。底部终端面板连接同一台主机的远程 shell。目前只支持 Linux / Unix 主机
- Windows：自动识别 Git Bash（包括非默认安装位置），避免 bash 工具落到 WSL；设置页显示实际使用的 shell
- 项目：侧边栏导入多个项目（可多选、可从已有会话发现），置顶、分组、拖拽排序、重命名、移除；项目展开显示会话（默认只列最近 3 个，其余在「显示全部」后，展开时列表限高内部滚动）；侧边栏「更多」菜单可一键折叠 / 展开全部会话。切换项目时原项目的 pi 进程继续在后台运行，侧边栏显示运行中 / 待确认 / 已完成。项目列表保存在 `~/.flowork/projects.json`
- 会话管理：历史会话可重命名（留空恢复默认标题）与删除；当前打开和后台项目的会话同样支持。删除前确认，只删除会话记录，不删除项目文件、不级联删除分叉会话；运行中或等待交互的会话拒绝删除，空闲的打开会话先关闭 pi 进程再删除，避免记录被重新写回
- 文件：项目文件树（按 .gitignore 置灰）、会话文件（本会话读取/修改的文件与增删行数）；可在项目文件面板中模糊搜索整个项目
- 代码查看与编辑：CodeMirror 语法高亮、查找；编辑后 Ctrl+S 保存，文件已被 AI 或外部修改时拒绝保存以免覆盖；对话中的代码块同样高亮
- 内置浏览器（仅桌面版）：右侧面板的「浏览器」标签内嵌网页，与聊天并排。多标签（最多 32 个）、前进 / 后退 / 刷新 / 停止、地址栏（Ctrl+L 聚焦），面板宽度可拖拽调整并记忆。网页由主进程的 `WebContentsView` 承载，跟随面板位置、窗口缩放与遮挡自动重排；标签属于窗口，不随聊天会话切换而关闭。网页内 Ctrl+L / Ctrl+K 会把焦点交回应用
- 能力市场：官方精选技能与提示模板目录（离线、搜索 / 分类筛选），支持全局或已信任项目的安装、更新检测、卸载与资源自动重载
- 技能与扩展：按项目列出技能、扩展、提示模板与 pi 包（含已禁用的）；导入本地文件夹（全局或仅当前项目）、启用 / 禁用、删除导入的副本、安装 npm / git pi 包；变更后各会话自动重新加载。输入框输入 / 时补全 /skill:名称、提示模板与扩展命令
- 决策与扩展界面：工具审批、内置 ask_user / submit_plan、扩展的 select / confirm / input / editor 对话框统一为输入框上方的决策卡片（键盘操作，带超时倒计时；多个请求只显示队首，其余提示排队；后台项目等待时侧边栏与状态栏计入“待确认”）；setStatus 显示在状态栏，setWidget 显示在输入框上下方，notify 显示为通知，setEditorText 填入输入框。依赖终端界面的能力（自定义组件、页眉页脚、主题切换）不支持
- 项目信任：项目含 .pi/ 配置（扩展、技能、提示词、主题、agents 等）或项目内 .agents/skills 时，未经确认不加载（pi SDK 默认会直接信任）；决定保存在 trust.json
- 版本更新提示：启动时发现版本与上次运行不同，弹窗显示 CHANGELOG.md 里当前版本的更新内容（首次运行只记录版本、不打扰）；帮助菜单与命令面板可随时重新查看
- 服务器目录：可从「远程 → 服务器文件」或远程项目右侧打开。通过 SFTP 浏览常规目录、使用系统文件对话框上传和下载；在传输队列查看进度、取消或重试。预览、编辑、新建 / 重命名 / 删除 / 移动沿用原 SSH Shell 接口。与「项目文件」（限定项目根）并存。
- 服务状态：远程项目时右侧多一个「服务状态」面板（只读监控）——资源概览（负载 / 内存 / 各挂载点用量）、systemd 服务单元列表（可过滤，失败项置顶高亮）、监听端口与对应进程、失败单元与最近的错误日志；支持手动刷新与自动刷新（10 秒，可关），面板关闭即停
- 终端连接列表：从窗口右上角终端图标打开底部面板，或用 `` Ctrl+` `` 切换。支持同目录的独立终端、横向与纵向分屏；关闭一个窗格不会关闭其他窗格。重启恢复布局，不自动重连。
- 设置：模型供应商（API Key / OAuth 登录 / 测试连接）、自定义端点、偏好设置、子代理、配置文件编辑
  - 模型供应商默认只显示「常用」的主流厂商，其余可在「全部」查看；没有可用登录方式且未配置的不展示（例如只剩订阅登录的供应商），已配置的始终显示
  - 自定义端点按模型逐个配置：显示名、上下文窗口、最大输出、思考、图片输入、价格，以及思考等级映射（`thinkingLevelMap`）等其余字段；留空的字段不写入 models.json
  - 「从接口拉取」优先读取上游模型元数据，并通过 [models.dev](https://models.dev) 补全缺失的名称、上下文、最大输出、思考 / 图片输入能力与参考价格；多供应商同名或带前缀的模型需确认资料来源，不猜测版本别名。已有模型可点「同步模型资料」预览并应用，最后保存才生效；不会覆盖手填值（包括清空、关闭能力），不会自动更改接口协议或思考等级映射
  - models.dev 的公开资料缓存于配置目录下的 `cache/models-dev.json`（24 小时有效，手动同步强制刷新）；断网时使用旧缓存，没有缓存仍可添加模型。端点 API Key 不会发送给 models.dev；资料库价格仅供参考，不代表中转端点实际报价。补全来源和手动字段保护状态保存在 `providers.<供应商>.modelSync` 中，与模型请求参数分离
  - 配置保存前校验磁盘文件是否被外部修改（mtime），不一致时提示重新加载或明确覆盖，避免静默覆盖别人的改动

FloWork 的内置扩展均以内联方式注入，不修改 pi 本身：`flowork-extension.ts`（审批与 write diff）、`planning.ts`（计划模式与共同决策）、`subagent.ts`（子代理）、`ops-tools.ts`（SSH 运维工具）。

## 开发辅助脚本

```bash
node scripts/shoot-ui.mjs <输出目录>  # 对隔离桌面应用截图，注入示例会话；先 npm run build

# 回归脚本：各自启动隔离后端（独立 FLOWORK_DATA_DIR / FLOWORK_PI_AGENT_DIR），
# 不写真实配置目录、不调用外部模型。需要先 npm run build && npm run build:test（npm test 会自动构建）。
# 应用请求通过父子进程 IPC 调用真实桌面 Backend，worker 使用 Electron utilityProcess；不保留测试用 WebSocket 后端。
# npm run smoke 另外验证完整 renderer → preload → ipcMain 请求链路。
# 只有 HTML 预览、本地模拟模型和数据库 fixture 按测试需要监听临时端口。
node scripts/test-database.mjs    # 真实 SQLite + SQL/只读/写入确认/取消/凭据回归；可选 Docker PostgreSQL/MySQL（不需要构建）
node scripts/test-hosts.mjs       # SSH 主机口令加密与迁移（不需要构建）
node scripts/test-planning.mjs    # 计划模式、ask_user、submit_plan
node scripts/test-subagent.mjs    # 子代理发现、信任、配置规范化、single/parallel/chain 编排与计划模式拦截
node scripts/test-preview.mjs     # 本地 HTML / SVG 预览
node scripts/test-sessions.mjs    # 会话重命名与删除
node scripts/test-projects.mjs    # 项目注册表
node scripts/test-resources.mjs   # 技能 / 扩展 / 提示模板与包管理
node scripts/test-marketplace.mjs # 能力市场目录、安装 / 更新 / 卸载与项目信任
node scripts/test-ext-ui.mjs      # 第三方扩展对话框与界面接口
node scripts/test-command-risk.mjs # 运维命令风险分级（不需要构建）
node scripts/test-session-store.mjs # 真实 store 的延迟响应、跨标签与草稿归属（不需要构建）
node scripts/test-worker-manager.mjs # 可控 worker 的超时、取消、交互等待与会话保锁（不需要构建）
node scripts/test-test-results.mjs   # PASS / SKIP / FAIL 分类与严格模式退出码
node scripts/test-desktop-hardening.mjs # 窗口底色常量⇄CSS、主进程日志轮换、图库收藏持久化（不需要构建）
node scripts/test-mcp.mjs          # MCP 服务配置读写、格式校验与 SessionHost 扩展注入
node scripts/test-markdown-desktop.mjs # 生产 CSP 下 PNG / SVG 实际解码、越界限制与高亮按需加载

npm test -- --require-all          # 严格门禁：有任何 SKIP 也非零退出
node scripts/analyze-renderer.mjs  # 构建并输出 out/renderer/bundle-analysis.json，不改变分包策略
node scripts/benchmark-transcript.mjs # 真实生产 Electron 的 1千 / 1万 / 3万消息压测；先 npm run build

# 运维会话的集成测试需要一台可用 root + 密码登录的测试主机（未设置时自动跳过）：
#   FLOWORK_TEST_SSH="127.0.0.1:2222" FLOWORK_TEST_SSH_PASSWORD="..."
node scripts/test-ops-tools.mjs     # 远程工具：执行、流式输出、中断与超时、读写编辑与备份
node scripts/test-ops-session.mjs   # 隔离后端 + 本地模拟模型：完整的审批与执行链路
node scripts/test-host-key.mjs      # 主机密钥变化的检测与更新（另需 FLOWORK_TEST_SSH_CONTAINER；使用临时 known_hosts）
```

测试结果分别汇总 **PASS / SKIP / FAIL / BLOCKED**：环境缺失不算通过，前置检查或构建失败时相关套件为 BLOCKED。数据库套件可同时报告 SQLite 等基础回归 PASS、PostgreSQL / MySQL 网络集成 SKIP。普通 `npm test` 允许环境跳过，发布集成门禁可使用 `--require-all`；启用数据库网络集成还需 `FLOWORK_TEST_DATABASES=1` 与 Docker。

压测会显示隔离 Electron 窗口，不调用模型；产物为 `out/transcript-performance.json` / `.png`。测量边界、基线和尚未验证事项见 [桌面稳定性与性能验证](docs/desktop-stability.md)。

## 路线图

- **桌面发布已完成**：内置终端与浏览器、electron-builder 打包、CSP 与 SSH 密码加密；已移除早期网页版，仅维护 Electron 桌面应用（见「桌面版发布」）。
- **auth.json 加密**：pi 的 `ModelRuntime.create({ credentials })` 允许注入自定义 CredentialStore，但 `AuthStorage` 未从包入口导出，且 service worker、各 session worker 与扩展都可能创建运行时；需要自行实现带跨进程锁的加密 CredentialStore，并处理 OAuth 刷新写回与 `!command` 形式的 key，风险较高，单独排期。
- **运维会话后续**：常驻 SSH 连接以降低每条命令的握手延迟（Windows 自带 OpenSSH 不支持 ControlMaster）；操作记录面板；Windows Server（PowerShell）主机；常见运维场景的技能与从备份一键回滚。

## 许可证

本项目采用 [MIT License](LICENSE) 开源。
