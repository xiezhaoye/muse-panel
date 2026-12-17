# Muse Panel 移动端（iPhone）轻量网关改造交接

> 2026-12-18 启动。目标：把 `ios/` 里旧的「每账号 WKWebView 常驻网页」iPhone App 升级为与桌面端相同的**原生轻量聊天**模式：WKWebView 只在登录/收集每账号 Cookie 时短暂使用，登录后的历史、订阅、流式、发送全部走 Muse 轻量网关（HTTP API + Noise_XX WebSocket + protobuf HTTP-over-Noise）。

## Phase 1 已完成（首版原生聊天链路）

新增 `ios/MusePanel/Lightweight/`：

| 文件 | 内容 |
|---|---|
| `Proto.swift` | 最小 protobuf 编解码；`NoiseTransportFrame`/`ServiceRequest`/`ServiceResponse`/`AppRequest` 与 `src/main/chat/lightweight/proto.ts` 对齐 |
| `Noise.swift` | CryptoKit 实现 `Noise_XX_25519_AESGCM_SHA256` 握手、HKDF2、AES-GCM 128-bit tag/4 字节 0 + 大端 64 位 nonce、RV challenge 识别 |
| `GatewayClient.swift` | `GET /api/session?vm_state=live` → `POST /api/hatch/token` → `wss://hatch.metaaivm.com/v1/noise`；失败按 `connectDelaysMs` 重试并 `POST /api/hatch/vm/wake`；流式 head 超时只在响应头前生效；发送串行门保证 Noise nonce 顺序；HTTP 请求/订阅流通道管理 |
| `ChatSession.swift` | 从 `WKWebsiteDataStore(forIdentifier:)` 取该账号 Cookie；`POST /api/auth/check` 取 `viewer_id` 并首次绑定（UserDefaults 按账号 UUID）；连接网关、订阅 NDJSON、历史分页/合并、流式消息、`/chat/stream` 发送、每账号持久化 `node_id`、25s `/api/ping` 心跳、断线自动重连、登录失效检测 |
| `PanelModel.swift` | 账号列表（沿用 `AccountStore`/`accounts.json` 与原 UUID 登录分区）、当前账号会话、切换/添加/改名/删除/排序/登录入口 |
| `LoginWebView.swift` | 独立 `WKWebView` 登录页（每账号原 `WKWebsiteDataStore` 分区）；每秒查 Cookie + `/api/auth/check`，成功后自动关闭 |
| `NativeAccountSwitcher.swift` | 原生账号切换列表（切换、添加、改名、删除、排序；未登录账号提示） |
| `LightweightChatView.swift` | 原生聊天界面：头像/账号名/在线圆点、连接状态、气泡历史、流式生成提示、加载更早、错误条、输入框与发送、每账号草稿（UserDefaults） |

- `MusePanelApp.swift` 根视图改为 `PanelModel` + `LightweightRootView`；旧 `AppModel`/`WebViewPool`/`WebContainer`/`SnapshotStore` 暂保留未使用（便于回退/参考），XcodeGen 继续编译。
- `ios/project.yml` 版本 0.2.0（build 2）；`ios/README.md` 更新为轻量聊天说明。
- 构建：Xcode 27 / iOS Simulator Debug 与真机 Release 编译通过（`** BUILD SUCCEEDED **`）。
- 协议验证：M1 上 `swiftc` 编译 `Proto/Noise/GatewayClient` 为 CLI 对接 `muse-bridge` 的本地 Mock Noise 网关（`ws://127.0.0.1`）：握手成功、HTTP-over-Noise `/chat/history` 返回历史、`/chat/stream` 返回 `message_id`。
- 真机：`ios/install.sh` 已安装到已连接 iPhone 13 Pro Max（bundle `site.xiezhaoye.musepanel`，保留原账号显示数据/登录分区）；安装后设备处于锁屏，无法自动启动 UI 验收。

## 已知限制 / Phase 2 待做

1. **旁聊/多会话**：当前只读主聊天 `main`；`/chat/subscribe` 主聊天 body `{}`；旁聊切换/新建/管理未接入。
2. **停止生成**：无 `chat.cancel` 按钮；流式回复完成前不能取消。
3. **未读/已读**：未调用 `chat.unread-count`/`chat.mark_seen`；账号切换列表未显示服务端未读。
4. **附件/生成物**：仅文本发送；图片/文件上传（≤8MB 内联/`/fs/write` 分块）与 `/fs/raw` 预览下载未接入。
5. **审批与复杂卡片**：`approvals.snapshot`/`tool` 仅简单 `working` 提示；无独立官方网页审批窗口。
6. **发送结果核对**：`/chat/stream` 返回 `message_id` 即本地显示；网络超时/无 id 只报错，不轮询历史核对；无失败重试队列。
7. **Cookie 失效自动刷新**：当前 401/403 直接标记 `loginRequired` 弹出登录页；不做自动重试。
8. **多账号后台**：当前只保持当前账号一个网关连接；切换账号关闭旧连接；未做后台多账号订阅/内存对照。
9. **界面细节**：Markdown/代码块/引用/复制/粘贴/草稿跨重启/滚动锚点等简化；UI 仅在模拟器编译与适配，尚未真机视觉验收。
10. **协议验证范围**：Mock 已验证握手、历史、发送 HTTP；订阅 NDJSON 使用真实协议字段但还未在真机/真实账号上观测流式回复（设备锁屏，待解锁后只读验收）。

## 下一步

1. 用户解锁 iPhone 后可启动新 App：确认原账号登录态可复用 → 只读验证历史/订阅/连接状态（不发送真实消息）→ 再做授权后的发送验收。
2. Phase 2 按优先级补：旁聊/多会话 & 停止生成 → 未读/已读 → 附件/生成物 → 审批/官方网页；每步在 M1 Xcode/真机验证并更新本文件。
3. 桌面 Panel 的 M1 试用包更新 / 正式发布仍按用户指示暂缓；Bridge 真实发送验收另行授权。
