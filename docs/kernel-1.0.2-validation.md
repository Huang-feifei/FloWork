# Pi 1.5.2 / 内核批次 1.0.2 本地验证记录

## 状态与适用目标

- **已本地构建、签名并验证；未上传 GitHub，未在用户实际内核目录安装或切换。**
- Pi：`@earendil-works/pi-coding-agent@1.5.2`，从 `1.4.0` 升级；生产依赖由 `package-lock.json` 固定。
- 放行批次：`1.0.2`；平台：`win32-x64`；Worker 协议：`1`。
- 应用范围：FloWork **1.1.4–1.1.4**。
- 目标是现有已安装的 FloWork 1.1.4，使用其原有内置适配层；不要求重装应用。
- 最低 Node：`22.19.0`；最低 Electron：`44.7.0`；本地验证使用 Node `24.21.0` / Electron `44.7.0`。

### 同版本号不等于适配层相同

本机已安装应用与当前源码构建版的应用版本号均为 `1.1.4`，但适配层不同：

| 目标 | `kernel-adapter/pi-worker.js` SHA-256 |
| --- | --- |
| 本次批准的已安装应用 | `00fbbebc5a10cfc0f021dea2e8b1ef9a5766635f3dadde31edbf88f5e357ba23` |
| 当前源码构建版 | `6ce12079e7afab201ea6c2ebf57a8ee15beae921d13edf2ab317acda22df0cec` |

**本批次不能用于第二行的源码构建版，也不能仅凭应用版本号认定适用于其他 1.1.4 安装包。** 客户端会拒绝适配层摘要不匹配的包。不要扩大应用范围或覆盖此批次来绕过检查。

## 本地产物

目录：`release/kernels/1.0.2/`（已由 `.gitignore` 忽略）。

- `flowork-kernel-win32-x64.json`：Ed25519 签名兼容清单，含 155 个固定运行依赖。
- `flowork-kernel-win32-x64.tar.gz`：完整运行依赖包，不含远程适配代码。
- 压缩包字节数：`41865176`（约 39.93 MiB）。
- 压缩包 SHA-256：`a178e0a37941a055186e14d0e799c75862aca6e81afd6e96af1cee1ff1c8d845`。

签名公钥沿用 `kernel.config.json`。已确认目标已安装应用内置相同仓库与公钥。没有重新生成密钥，没有覆盖 `1.0.1` 附件。

## 上游兼容性重点

- 1.5.0 将工具参数验证切换为 `pi-schema`；应重点验证工具参数、审批、计划模式、子代理和 MCP。
- 1.5.1 改进 grep/read/find/edit 的大文件、路径、上下文与截断处理。自定义远程 grep 不再通过 `GrepOperations.readFile` 读取上下文，需要自行实现 `execute()`；FloWork 运维会话只启用远程 bash/read/write/edit，grep 由远程 bash 执行，不依赖该回调，但真实 SSH 场景本次未验证。
- Anthropic 消息线程、OAuth、图像处理、会话恢复和 MCP 有修复；需要真实供应商验证的行为不能仅凭离线测试认定通过。
- 上游默认缓存预热由 `streaming` 改为 `idle`，可能增加空闲期间的预热请求及费用；应检查实际配置与供应商行为。

本次未修改 FloWork Worker 源码或协议，也未更改 `kernel.config.json` 的内置批次基线。更新包始终复制目标应用自己的适配层。

## 已执行验证

1. 类型检查、桌面构建及 IPC 测试入口构建通过。
2. Node 24 下离线回归通过：计划模式、参数与工具钩子、子代理、MCP、压缩、模型元数据、会话、资源、扩展 UI、内核签名/回退等已执行项目均通过。
3. 隔离桌面 Smoke 通过：renderer/preload/IPC、service/session Worker、配置刷新；无模型请求。
4. 打包流程从官方 npm 校验 155 个固定依赖的 integrity，使用客户端代码重新安全解包最终压缩包，并以目标应用适配层进行 service/session 自检。
5. 真实签名包的隔离客户端验证通过：
   - Ed25519 签名、压缩包大小、SHA-256、目标适配层兼容性。
   - 当前源码适配层摘要不匹配时正确拒绝。
   - 模拟 GitHub 响应提供本地真实附件，不发送真实网络请求。
   - 安装仅写隔离目录并暂存 `pending`，本次运行入口不变。
   - 真实 Electron `utilityProcess` 的 service/session 自检。
   - 模拟重启后离线激活，再恢复内置内核。

本地日志（均在忽略目录 `out/`）：

- `kernel-upgrade-1.5.2-tests-node24-full.log`：26 PASS / 4 SKIP / 0 FAIL / 0 BLOCKED（含类型检查、桌面构建和 IPC 测试入口构建）。
- `kernel-upgrade-1.5.2-tests-node24.log`：前一轮 23 PASS / 4 SKIP / 0 FAIL / 0 BLOCKED（复用已通过的构建产物）。
- `kernel-upgrade-1.5.2-smoke.log`。
- `kernel-upgrade-1.0.2-approve.log`。
- `kernel-upgrade-1.0.2-client.log`。

首次运行测试时 npm 脚本调用了 PATH 中的旧 Node `22.14.0`，导致 undici 导入失败；使用已安装的 Node `24.21.0` 直接运行测试入口后通过。未修改全局 Node 或 PATH。复测时须明确选择满足最低要求的 Node。

### 未覆盖项

- PostgreSQL/MySQL 网络集成、SSH 远程工具、SSH 主机密钥变化、运维会话：未配置测试环境，4 项跳过，未发起外部数据库/SSH 连接。
- 真实模型请求、真实 OAuth 登录及刷新、供应商缓存预热/消息线程、用户原会话迁移与恢复：尚需人工验收。
- 未进行实际 GitHub 发布、在线客户端检查/下载或真实用户内核激活。

## 重建与后续发布注意

本地用于构建的目标适配层副本在 `out/kernel-target-1.1.4/pi-worker.js`，来自已安装应用，只用于本地验证，不随内核附件发布。

```bash
# 使用 Node >=22.19，推荐本次验证的 Node 24；不要覆盖已生成的 1.0.2。
# 重现构建时应使用新的空输出目录，或使用新的放行批次。
npm run kernel:approve -- --version 1.0.2 \
  --min-app 1.1.4 --max-app 1.1.4 \
  --adapter out/kernel-target-1.1.4/pi-worker.js \
  --key .kernel-keys/signing-private.pem \
  --out <新的空目录>
```

**不要直接运行当前 `npm run kernel:publish`**：脚本仍硬编码 `kernel-v1.0.1` / Pi `1.4.0` / FloWork `1.1.3`，并会删除已有附件，本次未修改或运行该脚本。

现有 GitHub Actions 会从当前源码构建适配层，不能自动复现本次使用的已安装应用适配层；不要直接推送 `kernel-v1.0.2` 标签触发它。后续若批准发布，应先确定发布方式，使用这两个已验证附件、标签 `kernel-v1.0.2`，并保留 `1.0.1` 不变。发布前还需完成上述人工验收。
