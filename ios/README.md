# Muse 面板 · iPhone 版（原生轻量聊天）

在一个 App 里登录多个 Muse 账号，右上角头像一键切换。**登录仍使用每个账号独立的 WKWebView 数据存储；登录后的聊天历史、实时订阅、流式回复、发送全部走 Muse 轻量网关（HTTP API + Noise_XX WebSocket + protobuf HTTP-over-Noise），不再常驻账号网页。**

## 当前阶段（Phase 1：原生读取/发送主链路）

- 账号列表/切换/添加/改名/删除/排序复用原 `accounts.json` 与每账号 `WKWebsiteDataStore(forIdentifier:)`，升级安装保留已有登录态与账号顺序。
- 登录：独立 `LoginSheet` 用 `WKWebView` 打开 `muse.ai`；每秒检查该账号 Cookie（`hatch_sess`）并调 `/api/auth/check` 验证 `viewer_id`，成功后自动关闭并进入原生聊天。
- 原生聊天：
  - `GET /chat/history?limit=30&transcript_mode=messages` 拉取主聊天历史，向上翻页 `before_seq`；
  - `POST /chat/subscribe` NDJSON 实时事件（`message.user` / `message.assistant` / `delta.message_start` / `delta.text_append` / `delta.message_done`）；
  - `POST /chat/stream` 发送原样文本（每账号持久化 `node_id`），本地立即显示已接受用户消息；
  - 25 秒 `/api/ping` 心跳、WS 断开 2 秒自动重连、身份 `viewer_id` 首次绑定与变化阻断；
  - 每账号草稿保存在 UserDefaults；连接/登录失效提示与重新登录入口。
- 协议层：`ios/MusePanel/Lightweight/Proto.swift`、`Noise.swift`、`GatewayClient.swift` 与桌面端 `src/main/chat/lightweight/` 对齐；Swift CLI 已对本地 Mock Noise 网关验证握手 + HTTP-over-Noise 历史读取 + `/chat/stream` 发送（返回 `message_id`）。

## 待做（Phase 2+）

- 旁聊/多会话、会话管理（重命名/置顶/归档/删除）、停止生成 `/chat/cancel`；
- 附件/生成物预览下载（`/fs/raw`、`/fs/write`、`file_ref`）、审批提示与官方网页窗口；
- 服务端未读/已读 `chat.unseen_count`/`chat.mark_seen`、草稿/未读/滚动锚点切换恢复；
- 后台/多账号同时订阅策略与内存对照；登录 Cookie 401 自动刷新/提示；离线发送结果核对；
- 真机解锁后 UI/真账号只读验收，再按授权做真实发送。

## 安装

需要 macOS + Xcode、[XcodeGen](https://github.com/yonaskolb/XcodeGen)（`brew install xcodegen`），以及一个 Apple 开发者账号（免费的也可以）。

1. 把你的 Team ID 写进 `ios/.team`（或设置环境变量 `MUSE_TEAM_ID`）。
2. 手机用数据线连 Mac，信任这台电脑，在「设置 → 隐私与安全性」里打开「开发者模式」。
3. 执行：

```bash
ios/install.sh
```

免费账号的签名 7 天过期，过期后重新执行一次即可，登录状态不受影响。

## 结构

| 文件 | 作用 |
|---|---|
| `MusePanel/Lightweight/Proto.swift` | protobuf / NoiseTransportFrame / HTTP-over-Noise 编解码 |
| `MusePanel/Lightweight/Noise.swift` | Noise_XX_25519_AESGCM_SHA256 握手与 CipherState（CryptoKit） |
| `MusePanel/Lightweight/GatewayClient.swift` | `/api/session` → `/api/hatch/token` → wake 重试 → Noise WS → HTTP/订阅流 |
| `MusePanel/Lightweight/ChatSession.swift` | Cookie/身份绑定、历史合并、订阅事件、发送、心跳与重连 |
| `MusePanel/Lightweight/PanelModel.swift` | 账号列表与当前会话装配 |
| `MusePanel/Lightweight/LoginWebView.swift` | 每账号独立登录 WebView + 自动检测关闭 |
| `MusePanel/Lightweight/LightweightChatView.swift` | 原生聊天界面（列表/气泡/输入/错误/登录入口） |
| `MusePanel/Lightweight/NativeAccountSwitcher.swift` | 原生账号切换列表 |
| `MusePanel/AccountStore.swift` | 账号数据（`Application Support/accounts.json`，兼容旧版） |
| `MusePanel/Resources/rules.json` | 站点地址、登录 Cookie 名、拦截域名等规则 |
