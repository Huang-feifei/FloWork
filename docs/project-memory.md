# 项目记忆（第一版）

## 使用

打开本地项目，点击导航栏中的 **项目记忆**，或右侧工具面板中的同名页签，也可在 Ctrl+K 命令面板搜索“管理项目记忆”。

建议记录稳定信息：

```markdown
# 项目概况
Electron 桌面应用，React + TypeScript。

# 开发约定
优先复用已有组件；新增 IPC 接口必须补充共享类型。

# 关键决策
项目记忆仅由用户手动保存，或审核 AI 提议后保存。

# 常用命令
npm run typecheck
npm run build
```

正文最多 16,000 字符。不自动保存聊天，不在后台调用额外模型提炼。编辑器显示更新时间、字符数与未保存状态。切换项目或工具面板保留进程内草稿；重新加载前确认丢弃草稿；退出应用不保存草稿。

## AI 更新与授权

- 本地父会话每次模型请求都读取当前已保存记忆，作为参考资料注入上下文；不把它反复追加到聊天历史。已有会话也会加载更新后的内容，清空后不再注入旧内容。
- `read_project_memory` 返回正文、revision 和更新时间，计划模式下可用。
- `propose_project_memory` 接收完整的新正文、预期 revision 与原因。界面显示项目、原因及修改差异。只有 **确认保存记忆** 才会落盘。
- 自动审批或“本会话始终允许”不会跳过记忆审核；计划模式禁止提议修改。拒绝、取消、中断和会话切换不会批准旧提议。
- 版本在弹出审核前及实际保存时分别校验；审核过程中其他会话更新会让旧提议保存失败，不自动重试覆盖。
- 记忆不能授权工具、切换工作模式或替代当前用户要求。模型被明确要求不得用 Shell / write / edit 绕过审核；这不是操作系统安全沙箱，受信任的扩展和本机程序仍拥有其原有权限。

首次启用此版本时，已经启动的 worker 需要关闭并重新打开项目会话，才能注册新增工具。

## 存储与隐私

- 路径：`~/.flowork/project-memory/<sha256>.json`，`FLOWORK_DATA_DIR` 可覆盖 `~/.flowork`。文件名是项目 `realpath` 后规范路径的摘要；Windows 路径忽略大小写。
- 不向项目仓库添加文件、不自动同步、不修改 AGENTS.md。路径别名归于同一份记忆，不同项目目录隔离；移动项目目录后不会自动迁移旧记忆。
- JSON 保存 `content`、随机 `revision` 和 ISO `updatedAt`。首次为空版本；清空保存空正文及新 revision，防止旧版本覆盖。此处没有历史版本恢复功能。
- 保存通过跨进程排他锁、revision 检查、同目录临时文件与 rename 原子替换实现。不静默覆盖损坏文件。发生并发保存时可能提示稍后重试；若进程异常终止留下 `.lock` 文件，须关闭 FloWork 后按错误提示删除对应锁文件，不自动抢占可能仍在使用的锁。
- 从项目列表移除项目不会删除其记忆；需要删除正文时先在记忆面板清空。
- 内容是本机明文，发送请求时会交给当前模型供应商，可能出现在会话上下文或工具调用记录中。不要存放密码、API Key、个人敏感数据。清空不能删除历史聊天，也不能撤回已发送给供应商的数据。
- 首版不覆盖 SSH 运维项目，不向独立子代理会话注入记忆；不提供全局记忆、后台自动提炼、向量数据库或搜索召回。

## 实现位置

| 文件 | 职责 |
| --- | --- |
| `src/shared/project-memory.ts` | 数据类型、字符上限和 IPC 方法形状 |
| `src/core/project-memory.ts` | 项目规范化、隔离存储、并发控制与原子保存 |
| `src/core/backend.ts` | `memory.get` / `memory.save` 请求分发，本地项目限制 |
| `src/worker/project-memory.ts` | 上下文注入、读取和提议工具 |
| `src/worker/session-host.ts` | 本地会话挂载、计划模式优先、避免重复普通工具审批 |
| `src/worker/extension-ui.ts` | 专用记忆审核请求与取消处理 |
| `src/renderer/src/components/panels/ProjectMemory.tsx` | 查看编辑、草稿保留、保存清空与冲突提示 |

## 验证

使用 Node ≥ 22.19，推荐 `.nvmrc` 指定版本。旧版 Node 可能在加载 Pi 的 undici 依赖时缺少 Zstandard API。

```bash
npm run typecheck
npm run build
npm run build:test
npm test -- --no-build project-memory planning prompt-cache compaction session-store worker-manager desktop-hardening subagent mcp projects sessions ext-ui
node scripts/shoot-ui.mjs out/shots memory project-memory project-memory-dark chat
```

`project-memory` 回归使用临时目录和真实 SDK 会话，覆盖项目隔离、规范路径、字符限制、拒绝/中断/切换取消、明确审核保存、新会话共享、清空后的上下文刷新、审核期间冲突、跨进程写入及损坏文件保护，不调用模型、不读写真实用户配置。

截图场景运行隔离 Electron，通过真实 renderer → preload → Backend IPC 验证手动保存/取消、切换面板草稿保留、并发冲突与重新加载、清空/取消，以及浅深色界面；`chat` 场景验证工具页签增加后原会话工具仍可用。

本次实施执行了上述类型检查、构建、12 组定向回归（无跳过）及 3 个 Electron 交互截图场景；未调用在线模型，未运行全部数据库/SSH 集成测试。
