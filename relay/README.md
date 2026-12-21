# FloWork 自托管远程中继

`relay/server.mjs` 是 FloWork 远程连接的最小可用中继：

- 桌面端通过 `/relay-host` 主动连出到中继，因此电脑不需要公网入站端口。
- 中继同时托管手机远程 PWA 静态文件（`resources/remote-pwa`）。
- 手机访问中继地址，通过 `/api/pair` 和 `/ws` 与桌面建立配对、会话和桌面控制连接。
- 中继只转发 HTTP API 与 WebSocket 帧；配对、设备令牌、会话与输入校验仍由桌面端处理。
- 通过 HTTPS 打开 PWA 时启用应用层端到端加密：配对请求/响应与 WebSocket 业务帧由手机和电脑使用每台设备的独立密钥加密，中继只看到密文与握手信封。

## 当前安全边界

- **必须使用 HTTPS / WSS** 对外提供服务；脚本支持直接配置证书，也建议放在 Caddy / Nginx 后。
- 端到端加密使用 WebCrypto（要求 HTTPS 或 localhost 等安全上下文）；通过普通 HTTP 局域网访问时浏览器不提供 WebCrypto，会回退到受信局域网明文模式，且桌面端不会为该设备发放端到端密钥。
- 加密配对支持扫码/链接令牌（高熵随机令牌，放在 URL `#` 片段中不会发给服务器）与连接码 + 密码（PBKDF2-SHA256 120000 次派生，抵御被动离线猜测的能力受 8+6 位数字熵限制；高安全场景优先扫码/链接）。
- 中继仍可见房间标识、WebSocket 连接中的设备令牌、消息长度与时序，并可拒绝服务或丢弃连接；但无法解密配对响应、API 参数/结果、推送或桌面帧，篡改密文会在 AES-GCM 校验失败。
- 每个桌面有一个随机房间标识和房间密钥；房间密钥与设备端到端密钥保存在电脑本机 `remote-access.json`（权限 600）。

## 直接使用 TLS 证书启动

把仓库中的 `relay/` 和 `resources/remote-pwa/` 保持相对位置（或通过 `RELAY_PWA_DIR` 指定静态目录）：

```bash
RELAY_PORT=8787 \
RELAY_TLS_CERT=/etc/ssl/flowork/fullchain.pem \
RELAY_TLS_KEY=/etc/ssl/flowork/privkey.pem \
node relay/server.mjs
```

环境变量：

- `RELAY_PORT` 默认 `8787`
- `RELAY_HOST` 默认 `0.0.0.0`
- `RELAY_PWA_DIR` 默认 `../resources/remote-pwa`
- `RELAY_TLS_CERT` / `RELAY_TLS_KEY` 同时提供时启用 HTTPS / WSS

## 放在 Caddy 反向代理后

```text
relay.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Caddy 会自动处理 WebSocket 和 TLS。随后在 FloWork 的 **设置 → 远程连接** 中：

1. 启用远程访问。
2. 填写中继地址 `https://relay.example.com`，点击「保存并连接」。
3. 使用页面上的「外网中继配对链接」在手机打开，或输入连接码和密码。
4. 手机通过 HTTPS 打开后可将远程页面添加到主屏幕；配对后的会话和桌面授权与局域网版本一致。

## 验证

```bash
RELAY_PORT=18787 node relay/server.mjs
curl http://127.0.0.1:18787/health
```
