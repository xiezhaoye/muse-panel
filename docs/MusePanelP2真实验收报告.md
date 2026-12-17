# Muse Panel P2 真实验收报告

日期：2026-12-17 晚　｜　测试账号：Bob（`amv943pa1`）及只读账号 Frank/David/Carol　｜　测试机器：M4（macOS 27 / arm64）　｜　用户已授权 P2（含真实写入、真实发送与发布）

> 说明：本轮所有真实写入/发送均使用 Bob 测试账号，消息正文明确标记「Muse Panel P2 验收」；除 Bob 外其余账号只做只读连接/唤醒耗时测量。真实只读验证脚本在 M4 执行，不修改仓库外业务状态（除下文列出的真实写入）。

## 1. 真实写入验收（Bob，`P2 WRITES REAL PASS`）

脚本：`/private/tmp/p2-writes.cjs`（当前 Panel 源码打包 harness + 正式账号登录分区）

| 项 | 操作 | 结果 |
|---|---|---|
| `chat.mark_seen` | 同步后 `unread_count=1`，调用 `manager.markSeen`，再 `refreshUnread` | 写入成功：`beforeUnread=1 → afterUnread=0`，刷新仍为 0 |
| 新建旁聊（`/session/start` + `/session/rename`） | `manager.createSession('amv943pa1','面板P2测试旁聊')` | 成功创建旁聊（`8a48…683f`），会话标题为「面板P2测试旁聊」；自动切换并 online |
| 旁聊发送 + 真实回复 | 旁聊内发送「【Muse Panel P2 验收】旁聊发送测试：请只回复「收到」」 | `send.verified`；订阅收到助手回复「收到」（2 字、已结束）；`/chat/stream` 携带 `session_id` |
| 切回主聊天 | `manager.switchSession('amv943pa1','main')` | 成功，online，主聊天历史正常 |
| 主聊天 2 轮发送 + 真实流式回复 | 第 1 轮「请只回复「收到1」」、第 2 轮「请只回复「收到2」」 | 两轮均 `send.verified` 且收到对应回复「收到1」「收到2」；耗时 5.4s / 3.3s；历史用户消息无重复 |
| >8MB 大附件（`/fs/write` 分块 + `file_ref`） | 8,454,144 字节 `.bin` 附件 + 发送文本 | `addAttachment` 成功；33 块 256KB `POST /fs/write` 无失败日志；`/chat/stream` 返回 `message_id` 且 `send.verified`；全程 9.9s；历史用户消息仅 1 条 |

本轮向 Bob 发送的真实聊天消息：旁聊 1 条、主聊天 2 轮（2 条）、大附件消息 1 条；另创建旁聊 1 个。消息均标记为测试用途。

## 2. 真实稳定性验收

### 2.1 连接中断/重连（`P2 STABILITY REAL PASS`）
- 关闭底层 WebSocket 模拟网络中断：检测到 `offline`，随后自动重连回 `online`，耗时 **8.6s**；日志出现 `ws-close → connected → subscribe-ack`。
- 重连后历史核对：30 条消息全部保留、无重复（ID 唯一，重叠 30/30）；无自动重发。

### 2.2 多设备并发归属 / 真实接收（同一脚本）
- 另一设备（独立 GatewayClient 连接、不同随机 `node_id`）发送「【Muse Panel P2 验收】多设备接收测试：请只回复「收到」」：HTTP 200，返回 `message_id=124139f2…`。
- 主轻量连接通过订阅实时收到该用户消息与助手回复「收到」；该用户消息 **没有 `sendId`**，本机 `sends` 数量不增加（不误认成本机投递）；同步历史后该消息只出现 1 次，消息 ID 唯一。

### 2.3 半条回复后重启（`P2 HALF-RESTART REAL PASS`）
- 发送约 500 字短文请求；流式收到部分文本（**9 字**、气泡未结束）时立即强退 Electron 进程（模拟应用中断）。
- 等待 10s 后重新启动并绑定：用户消息已存在且仅 1 次；助手消息由服务端完整补齐（**600 字**、`ended=true`），与前缀一致；同步前后无重复。

### 2.4 VM 冷唤醒 / 连接耗时（`P2 WAKE/CONNECT PASS`）
- 对 Frank / David / Carol 三个只读账号连接（均处于冷启动状态）：
  - Frank：online，**13.4s**，触发 `wake-requested` 1 次，连接失败重试 1 次，历史 30 条；
  - David：online，**13.0s**，`wake-requested` 1 次，历史 30 条；
  - Carol：online，**12.5s**，`wake-requested` 1 次，历史 30 条。
- 结论：云端休眠后首次连接约 12.5–13.4s 可恢复在线（带唤醒重试与历史同步）；当前 UI 显示「正在连接/加载」，未做专门的「冷唤醒中」提示文案。

### 2.5 持续观察（4 账号真实轻量只读连接；实际运行 23.4 分钟，按用户要求以当前测试时间为准停止，不再追加长测）
- 脚本：`/private/tmp/p2-soak.cjs`（4 账号：Bob/Frank/David/Carol，只读订阅 + 心跳，每 30s 采样进程树 RSS/footprint/CPU 与内部缓存计数）。
- 结果见本报告末尾「持续观察结果」。

### 2.6 旁聊管理真实写入（2026-12-18 可选项开发）
- 对 Bob 的测试旁聊连续执行：重命名 → 置顶 → 取消置顶 → 归档 → 恢复 → 删除，全部真实成功并反映在会话列表中（`SESSION ACTIONS REAL PASS`）；删除后列表不再包含该会话。
- 协议要点：`session.pin/unpin/archive/unarchive/delete` 请求体必须带 `method` 字段（如 `{method:'/api/session/pin', session_id}`），否则 400；`session.rename` 用 `{session_id,title}`；`sessions.list` 不返回已归档会话。
- 测试残留：已清理「面板P2测试旁聊」及后续两个测试旁聊（其中一个早期探测归档的旁聊因未保存完整 session_id 且列表不返回归档项，无法按 id 删除，在会话列表不可见）。

## 3. 其他 P2 项结论

- **设备注册/推送**：已分析站点公开 JS 方法表。`node.register`（`/api/nodes/register` 等）用于把 Web/桌面客户端登记为「设备节点」（`commands_v2.ping` 等设备管理能力），不是聊天/推送通道；站点客户端也没有 Web Push / Service Worker 推送订阅（通知来自页面内/系统通知权限）。Panel 保持 `node_id` 按账号持久化用于归属核对，**不自动注册节点以避免污染账号设备列表**，推送未实现（已评估：无可用外部推送订阅接口）。
- **复杂 presentation/widget**：已完成 `file/image/markdown` 生成物、`citation`、`option`（含真实 `kind:option` 嵌套选项）、`internal_link_action_card`（connector）等；`experience`/`widget_element` 等专用交互协议（地图、购物、日程等）仍未完整复刻，未知类型以标题/副标题/兜底文案卡片降级，不执行脚本/HTML。
- **备注**：未真正切断 M4 物理网络（保留 SSH 管理通道），以关闭底层 WebSocket 模拟网络中断；长测按用户要求以当前已运行的 23.4 分钟为准，不再做 2 小时长测；真实发送内容均为测试提示并要求模型只回短文本，未触发审批/自动操作。

## 4. 自动化测试与构建

- m1 与 M4：`tsc --noEmit` 通过；`node --test tests/*.test.mjs` **82/82** 通过（P2 后新增旁聊管理/登录窗/身份显示/重试/`fs/raw` 串行等测试）；M4 `electron-vite build` 通过。
- M4 Electron 回归：`tests/login-window.cjs`、`tests/p1.cjs`、`tests/p2.cjs`、`tests/p3.cjs`、`tests/p3-unconnected.cjs`、`tests/chat.cjs`、`tests/chat8.cjs`、`tests/pages.cjs` 全部 PASS。
- 真实只读验证：`RESOURCE REAL PASS`（生成物 `/fs/raw` 1910 字节）、`SESSIONS/UNREAD REAL PASS`（未读/会话列表/旁聊只读切换，零写入）。
- 版本：`0.4.0`；产物已本地构建：`MusePanel_0.4.0_arm64.dmg`、`MusePanel_0.4.0_arm64.zip`（M1 `dist/`；可选项开发后需重新 `npm run dist` 再发布）。
- **发布说明**：按用户指示**暂缓发布**（R2/GitHub Release 的 dmg/zip 上传、landing 部署与 M4/M1 正式 App 覆盖更新未执行）；代码提交已推送到 GitHub `origin/main`（最新 `1c2fbad`，含 P2 后可选项与 M1 试用反馈修复），tag/Release 待用户确认后执行。已做本地打包 app 启动冒烟测试（0.4.0 进程正常启动）；M1 另有试用包 `/Applications/Muse Panel 试用.app`（最新代码，待用户复测）。

## 5. 持续观察结果（实际 23.4 分钟，用户要求以当前时间为准停止）

- 配置：4 账号（Bob/Frank/David/Carol）真实轻量只读连接（订阅 + 心跳），M4 headless Electron harness，每 30s 采样 `ps` RSS/CPU 与 `footprint -j`；采样 47 次（其中稳定期 43 次），总时长 **1,401,296 ms（约 23.4 分钟）**。
- 在线与连接：开始 4/4 在线，结束 4/4 在线；`states=4, clients=4, listeners=4, timers=4` 全程不变。
- 内存：稳定期 **Footprint 中位数 58.9 MiB、最小 58.1 MiB、峰值 60.8 MiB、结束 60.8 MiB**（首次稳定值 58.2 MiB）；进程树 RSS 中位数 205.7 MiB、结束 203.9 MiB（启动初期 285.7 MiB 后回落，无持续增长）。
- CPU：中位数 0%，结束 0%。
- 缓存/消息：消息数全程 120（4×30 窗口）不增长；`recs=120, seqByMessage=120, pending=0, unresolved=0, verified=0, approvals=0, subBufChars=0` 前后一致；`resources=3, activeTools=3` 为真实历史状态、未增长。
- 结论：4 账号真实轻量连接 23.4 分钟内无断线、无重连、无缓存/内存持续增长；作为本次长测结果记录，不再延长。


## 6. P2 后续与 M1 试用反馈修复（2026-12-17 晚，0.3.6–0.3.9）

- **旁聊管理（`aa37fb6`）**：Bob 真实完成改名→置顶→取消置顶→归档→恢复→删除（`SESSION ACTIONS REAL PASS`）；清理测试旁聊，残留 1 个早期归档旁聊因 `sessions.list` 不返回归档项且缺完整 id 无法删除（列表不可见）。
- **登录窗口自动关闭（`59f032e`）**：`account:openLogin` 每秒轮询 `/api/auth/check`，取得 `viewer_id` 后自动关窗并调用 `chat.retry` 强制重新绑定；新增 `tests/login-window.cjs`。
- **首次身份确认可读显示（`44ed681`）**：身份条显示 Panel 账号名 + `/identity` 的 `result.name`（Muse 身份名）+ 会话；`viewer_id` 仅悬停提示；会话菜单每次打开强制刷新旁聊并支持加载/失败重试（Admin 真实 21 会话：1 主 + 20 旁聊，均 200 有历史）。
- **生成物并发读取根因修复（`c82e97a`/`3cba8e4`）**：多张 Markdown 卡片并发 `/fs/raw` 触发对端 1006 断开且 DNS 回退错误覆盖真实原因；改为按账号串行队列、保留主路径错误并新增 `RESOURCE_HTTP_<n>`/`RESOURCE_FETCH_FAILED` 提示；M1 真实 App IPC 复测 Emma 7 个附件连续读取 3669 字节成功且连接保持 online。
- **界面与文案**：统一称「网关」（去除轻量/Web 版）；分组徽标改为 `N 未读`、账号数独立 `.tab-acc-count`；组名右键菜单加全屏遮罩点击即收起。
- **网关唤醒**：`GatewayClient.connect` 每次重试前重新 `POST /api/hatch/vm/wake`（`vm_id`、`retry_count=attempt`、`connect_attempt_id`、`wake_trigger:'connect'`）；M1 现场只读复核出口 IP `174.136.205.80`，harness 依次连接 Bob 5.2s、yezhu 5.2s、Allen 16.7s（1 次 wake）均 online。此前 yezhu/Allen/Bob WS 升级 401/502 判断与 VM 休眠/出口/唤醒状态有关；M1 试用包已用最新代码重打并启动，等用户复测「加载」连接。
- **测试**：m1/M4 `node --test` **82/82**；M4 Electron 回归 `login-window/p1/p2/p3/p3-unconnected/chat/chat8/pages` 全 PASS。
