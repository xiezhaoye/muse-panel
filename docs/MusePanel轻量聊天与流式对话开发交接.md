# Muse Panel 轻量聊天与流式对话 · 开发交接

2026-12-17（M1 试用反馈修复后更新）　｜　目标平台：macOS（测试/验收机器为 **M4**；M1 仅做试用包现场只读复核）　｜　状态：**网关（轻量聊天）固定模式；P1/UI、生成物预览/下载、大附件上传、身份确认、审批官方窗口、服务端未读、多会话/旁聊/旁聊管理、P2 真实验收、M1 试用反馈修复与订阅长连接修复完成；版本 0.4.0 已本地构建，代码已推送到 GitHub `main`（`4220663`）；M1 试用包 `/Applications/Muse Panel 试用.app` 用最新代码重打并启动待复测；按用户指示暂缓 tag/Release/R2/landing 部署与正式 App 覆盖更新；Muse Bridge 本会话后已另行完成轻量网关改造（见 Bridge 仓库 `待办.md`/`交接.md`/`架构.md`，commit `f65f04a`），待真实发送验收。**

> **给接手开发的 AI**　先读本节「当前状态/交接要点」；下面保留的原「进展快照」和「本轮代码评审与返工清单」是历史记录（session 1 及本轮早期），其中“打开完整网页/轻量开关/内存模式/固定页面/状态总览”等已被后续用户要求取代，**以本节当前状态为准**。

## 0. 当前状态与交接要点

> **最新用户反馈（M1 试用版）**　8 个账号，设置显示 592 MB。下一轮先看 §0.3.11 的现场数据、P0/P1 清单与 M4 对照方案。旧版并行占用和试用版 GPU 占用分开处理。

### 0.1 一句话
Muse Panel 现在**只有固定网关聊天模式**（内部/文档称轻量聊天）：每列由主进程直连 Muse 私有网关（Noise/HTTP-over-Noise），不加载账号网页；账号登录通过独立登录窗口完成，登录成功后自动关闭并重绑。M4 上 7/8 有效账号只读验收 PASS（Emma 401，用户确认不再补登）；M4 真实内存 A–E 对照完成（4 列真实轻量 Footprint 218.5 MiB，比旧版 4 真实网页 1310.9 MiB 降 83.3%）。P1/P2、P2 真实验收、可选项与 M1 试用反馈修复均已完成；m1/M4 `node --test` **94/94**，M4 Electron 回归 `instance-lock/login-window/p1/p2/p3/p3-unconnected/chat/chat8/pages` 全 PASS；§0.3.11 的 P0/P1 优化已落地（见 §0.3.12）。M1 试用包已用 `b79b7f8` 重打并启动，等用户复测；发布/正式 App 更新仍暂缓。

### 0.2 测试机器与目录约定
- **后续测试/验证全部在 M4 执行，不在 M1 执行**（用户指定）。
- M4 预览目录：`~/project/muse-panel-preview`（同步自 M1 当前工作树，`node_modules` 软链到 M4 旧仓 `~/project/muse-panel/node_modules`）；M4 旧版基线：`~/project/muse-panel-old-17f0162`。
- M4 正式数据目录：`~/Library/Application Support/Muse Panel`；正式 `config.json` 备份在 `/tmp/muse-panel-prod-backup-20261217/config.json`（测试后已恢复校验；未来操作前请重新备份并记录 SHA-256）。
- M4 预览启动：`cd ~/project/muse-panel-preview && nohup ./node_modules/.bin/electron . >/tmp/muse-panel-preview-app.log 2>&1 < /dev/null &`。
- M4 上验证命令：`./node_modules/.bin/tsc --noEmit -p tsconfig.json`、`./node_modules/.bin/electron-vite build`、`node --test tests/*.test.mjs`、`./node_modules/.bin/electron tests/{chat,pages,p1,p2,chat8}.cjs`。

### 0.3 本轮（session 2）主要改动（按主题）
1. **可靠性返工 7 项（`06ba985`，详见下方评审清单）**：流式 UTF-8 逐流解码隔离；历史核对修复中断回复/旧历史不回退；message.end / turn.end / task 完成分离；真实登录身份/主会话核对；同文消息只记候选、显式关联确认；缓存硬上限与正文/基线释放；后台完成回收连接/重连清理/关窗 suspendAll。新增可注入模拟网关与生产适配器回归测试。
2. **真实验收与内存（M4 为主，`d18303b`→`5d8b2a8`，`370ce85`/`1051c31`）**：
   - 只读检查默认禁用 VM 唤醒（`allowWake:false`，记录 `wake-disabled`）；用户授权唤醒后，M1 曾 7/8 只读 PASS；
   - 迁移 M4 后重跑 `READONLY REAL PASS`：7/8 在线、历史 26–30 条、订阅 ack 7/7、身份/消息无串号、`streamCalls=0`、无发送；Emma 401 按用户决定不再补登；
   - M4 真实内存 A–E（Mac mini M4 16GB，每组 3 次，缩短采样 settle 12s + 15s）：旧版 4 真实网页 1310.9 MiB；新版 4 列真实轻量 **218.5 MiB（-83.3%）**；3 轻量 + 1 真实网页 498.4 MiB；8 账号两组切组（7 在线 + Emma 失效）358.5 MiB、切组延迟中位数 51ms；E 组最小化/恢复/断网重连/关闭回退可用，恢复/重连后回到 ~217 MiB。详见《MusePanel真实只读与内存基线记录.md》与 M4 原始 JSON。
3. **P1 体验与聊天界面（`8e28ccc`、`e14bce7`、`16a0f09`、`78d5488`、`aff9b97` 等）**：
   - 聊天 UI 借鉴原网页：暖白背景、灰色 AI 气泡 `#e6e7e9`、时间分隔、代码块/行内代码/粗体、胶囊输入框 + 圆形发送/停止按钮；
   - 用户视角状态：发送中 → 短时「已发送」；AI 等待/生成三点动态动效；移除「工具运行中」技术文案；
   - 停止生成（`chat.cancel` → `/chat/cancel`，模拟通道也支持）；连接心跳 `/api/ping`；
   - 审批列顶提示条 + 后台通知去重（不含正文）；草稿按账号存 localStorage（不写 config.json）；`node_id` 按账号持久化到 userData `lightweight-devices.json`（0600）；
   - 附件：`+` 打开本列文件选择器，不再切网页；支持 `/chat/stream` items 的 `text`/`image`/`file`（base64），待发 chip、发送后清空；当前限制单个 ≤8MB、最多 5 个、总计 ≤20MB；走 `file_ref` 分块上传（`/fs/write`）未实现；解析 `delta.presentation`/`resources`/`presentations` 元数据做轻量卡片；
   - 额度：轻量列纳入定时刷新（M4 `intervalMin=60`，无网页时主进程离屏窗口串行读取约 6–20s/账号，读完即关）；手动 ↻/整组刷新立即生效；强调“xxx 亿词元”是站点额外额度剩余 `extraText`，不是固定总额度；
   - 消息右键：复制（系统剪贴板）/引用（输入框插入 `> 引用：...` 并聚焦继续输入）；
   - 设置-通用：显示当前 App 各进程内存/CPU 与合计（15 秒刷新）；定时刷新额度保留；
   - 重置显示：重置日期只读显示（来自额度接口自动校准），仅重置时间可输入；今天/明天/后天的重置统一显示为「今天/明天/后天 HH:mm 重置」（缺 resetTime 按 00:00）。
4. **界面与设置精简（`bae9fb5`、`e14bce7`、`f0f4edb`、`711d5af`、`1f332f3` 等）**：
   - 删除左上角「Muse Panel」标题；收拢侧栏悬停只变色+出现箭头，无宽度/滑动动效；
   - 删除左下角「状态总览」；「跨组搜索」移到分组最上方为输入框内嵌搜索按钮（回车/点击打开搜索并预填自动搜索）；
   - 聊天列内删除「在线/本轮回复结束/同步历史」状态条；在线状态改为账号名称右侧圆点（绿=在线，红=不在线）；
   - 设置删除：内存模式、后台保留页面、内存预算、轻量聊天开启关闭、轻量通道；固定轻量聊天（`normalizeConfig` 强制 `viewMode='chat'`、`lightChat.enabled=true`，默认通道 lightweight；旧的网页聊天模式/列与分组切换菜单/固定页面项全部移除）；
   - 工作/休眠语义：工作=在线收发消息；休眠=断开轻量连接、释放资源，切回自动重连；不再有“固定页面”；
   - 新账号/未登录：`+` 新建账号后自动弹独立登录窗口（`account:openLogin`，账号自己的 `persist:muse-<id>` 分区，不是网页聊天列）；列菜单仅在未登录/登录失效时显示「登录 Muse 账号」；未登录列先显示动态检测，确认后自动弹登录窗，关闭后自动 sync；如果仍失败只保留单个「打开登录页」，不再显示“登录+重试”双按钮；
   - 单列 ⚙ 设置菜单加宽到 310px，全局设置窗口 880×600。
5. **M4 运行现状**：8 账号固定 `viewMode='chat'` + `lightChat {enabled:true, channel:'lightweight'}`；仅 1 个渲染进程、约 4 个 Electron 进程、RSS ~500–560 MB、0 个账号网页 WebView。

### 0.3.1 最近一轮补充修复（2026-12-17 晚）
- 加载更早消息：`fetchHistory` 的 `before_seq` 分页不再要求响应包含游标本身，修复点击「加载更早消息」报 `MISSING_CURSOR`。
- 右键引用：改为整条消息逐行引用，不再截断行数/字数。
- Markdown/卡片：围栏代码块与 markdown 附件显示为带复制按钮的卡片；`delta.presentation` 解析 `options/choices/buttons/actions/...` 生成可点击选项，点击后按选项文字作为用户消息发送；通用 `card` 文案改为「交互内容/互动卡片」，不识别到标题时不再只显示生硬的「卡片」。
- 未连接状态页：显示「尚未连接」+ 渐变加载按钮/旋转指示，不再显示旧的「轻量通道尚未连接…」+普通重试按钮。
- **仍未实现**：复杂原生 presentation 的专用交互协议（如 experience/widget_element 等）未完整复刻，选项点击只是按文字发送普通消息。

### 0.3.2 生成物真实预览/下载（2026-12-17 晚，本轮完成）
- **元数据提取（`src/main/chat/lightweight/media.ts`）**：支持真实 `delta.presentation` 的 `payload.data.file` 结构（`label`/`mime`/`byte_len`/`missing`/`path: sandbox://workspace/...`/`variants.original`）以及 `resources`/`presentations`/`attachments`/`widgets`；真实 `widgets` 中 `kind:'option'` 的嵌套 `data.options` 与 `reply_to_text` 标题也能提取为可选卡片；`AttachmentInfo` 新增不透明 `resourceId?`、`missing?`。`resourceId` 只由主进程保存内部路径/URL，渲染层拿不到远端路径。历史同步里的 `delta.presentation` 也提取附件并注册引用。
- **资源读取（主进程）**：`LightweightChatTransport.fetchResource` 经当前连接 **`GET /fs/raw/<workspace 相对路径>`** 取回字节（Bob 真实文件实测 HTTP 200、1910 字节与 `byte_len` 一致）；只允许 `workspace/` 子树并拒绝 `..`/编码穿越/控制字符/不可信域；图片上限 12MB、其他文件 25MB、文本预览 1MB；`GatewayClient.http` 支持 `maxBytes` 与原始 `bytes`（超限即断流不占内存）；失败回退可信域 http 地址，再回退内联 data。
- **受限 IPC（`src/main/index.ts` + `preload/panel.ts`）**：`chat.resourceText`（Markdown/文本预览）、`chat.resourceData`（图片 data URL 预览）、`chat.saveResource`（系统保存对话框写盘，默认下载目录，文件名净化）；错误映射为中文提示（不可用/未连接/过大/404/不支持/不在允许范围），不自动重试网络请求之外的动作。
- **界面（`ChatColumn.tsx` + `styles.css`）**：图片卡片内联预览（懒加载、点击打开大图灯箱）、下载按钮、加载/失败重试状态；Markdown 文件卡片按 `resourceId` 惰性拉取正文渲染并带复制/下载按钮；普通文件（PDF/文档等）卡片带下载按钮；`missing` 文件显示「文件已失效」且不提供下载；渲染层有文本/图片（≤64MB）小缓存避免重复拉取。
- **M4 验证（只读真实 + 测试）**：`node --test tests/*.test.mjs` **66/66**（新增 `mediaResources` 4 项 + `lightweightTransport` 5 项）；`tsc --noEmit`、`electron-vite build` 通过；Electron 回归 `pages/chat/chat8/p2/p1` 全 PASS；真实只读脚本（Bob `amv943pa1`）：历史 30 条中 4 个带 `resourceId` 文件，读取真实 Markdown 文件 1910 字节与 `byte_len` 一致，未知 id 报 `RESOURCE_NOT_FOUND`，`/chat/stream` 调用 0 次 → `RESOURCE REAL PASS`；未发送真实消息、未改正式 App。

#### 0.3.3 大附件分块上传（2026-12-17 晚，本轮实现）
- `shared/chat.ts` 新增 `ATTACHMENT_LIMITS`：最多 5 个、单个 25MB、总计 50MB、内联阈值 8MB；`manager.addAttachment` 与聊天列文件选择校验同步更新（提示文案不再写死 8MB/20MB）。
- `LightweightChatTransport.send`：附件解码后 ≤8MB 仍走原有 `{type:'image'|'file', data_base64}`（既有真实路径不变）；>8MB 时先 `POST /fs/write` 按 256KB 原始字节分块上传（首块 `overwrite:true, append:false, create_parent:true`，后续 `append:true`；带 `/` 路径 400 时退回相对路径），再以 `{type:'file_ref', mime_type, path, filename}` 提交 `/chat/stream`。上传失败发出 `send.failed`，本地标 `failed-before-submit`，**不会调用 `/chat/stream`**。
- **验证**：`node --test tests/*.test.mjs` **70/70**（大附件新增 3 项：分块/overwrite/append/file_ref、上传失败不提交、25MB/50MB 限制；另 1 项真实选项 widget 提取）；`tsc --noEmit`、`electron-vite build` 通过。**真实 `/fs/write` 未实测**（会写入账号 VM workspace，需用户授权；协议来自参考实现 `protocol_muse.rs` 的 `/fs/write`），≤8MB 小附件仍走之前真实验证过的内联路径。已知限制：无上传进度条、不清理失败残留的 `workspace/user/files/` 文件、未做断点续传。

### 0.3.4 第二批功能（2026-12-17 晚，第二轮）
- **首次身份绑定确认 UI（`identityStore.ts` + manager + 列顶提示条）**：首次连接显示登录身份 `viewer_id`（缩略显示、悬停完整）与会话，点击「确认绑定」前禁止发送（`请先核对并确认当前登录身份绑定后再发送`）；确认后写入 `userData/lightweight-identities.json`（0600，`{userId,conversationId:'main',confirmedAt}`）。之后登录身份变化/主会话变化会阻塞发送、清空隔离旧会话并显示红条「核对无误，绑定新身份」，确认后更新基线并恢复。切到旁聊不会触发身份不一致。删除账号会清理该账号基线。
- **审批独立官方窗口**：列顶审批条新增「打开官方网页处理」按钮 → 主进程 `account:openOfficial` 打开该账号独立 BrowserWindow（同一 `persist:muse-<id>` 分区、沙箱、无预加载脚本、不自动审批、不嵌入聊天列）；关闭窗口后自动触发一次只读 `sync` 核对历史。
- **协议风险（RV challenge）**：握手返回 `GATEWAY_RV_CHALLENGE_UNSUPPORTED` 时停止自动重连并在列内明确提示「云端会话要求恢复挑战（RV challenge），当前轻量通道暂不支持；请在官方网页处理或联系支持」。
- **服务端未读/已读**：
  - 只读 `chat.unread_count`（`GET /chat/unread-count`）真实响应 `{ok:true,result:{seen_at_ms,thread_id,unread_count}}`；`syncInternal` 同步主会话未读到快照 `serverUnread/serverUnreadSeenAt`；
  - `chat.mark_seen`（`POST /api/chat/{thread_id}/seen`，body `{}`，`thread_id` 取 `unread_count.thread_id`，旁聊用会话 id）在列可见且最新消息变化时调用，成功后本地未读清零并更新会话列表未读数；分组提醒优先使用 `serverUnread`，否则退回本地锚点推导。
  - **真实只读已验证**：`unread_count` 返回 `unread_count:1`、`seen_at_ms` 为数字；`mark_seen` 为写操作，**仅 mock 验证未真实调用**。
- **多会话 / 旁聊（session_id）**：
  - `sessions.list`（`GET /api/session/list?include_peer_sidechats=true`）真实响应 `result.sessions[{session_id,title,is_primary,is_thread,unread_count,pinned,archived,updated_at_ms,...}]`；M4 真实 Bob 返回 3 个会话（1 主聊天 + 2 旁聊）。
  - 旁聊读取：`GET /chat/history?...&session_id=<sid>`（真实只读返回 4 条事件、`channel:"all"`）；订阅：`POST /chat/subscribe` body `{delta_stream:true, session_id:<sid>}`（真实只读 ack `session_id` 等于旁聊 id、`subscribed:true`）；发送：`/chat/stream` body 带 `session_id`；主聊天路径保持原样（不带 session_id、订阅 body `{}`）。
  - 新建旁聊：`POST /session/start` body `{method:'/api/session/start', params:{origin:'fresh', lifecycle:'persistent'}}`，取 `session_id` 后可选 `POST /session/rename {session_id,title}`（协议来自站点 JS 方法表与参考实现，**仅 mock 验证，未真实创建会话**）。
  - UI：聊天列顶部会话切换按钮 + 下拉菜单（主聊天/旁聊 + 未读数）与「＋ 新建旁聊」；草稿按账号 + 会话隔离（主会话沿用原账号键，旁聊键 `accountId::sessionId`）；进行中回复或未确认发送/有待发附件时禁止切换（服务端后台工具/审批允许切换后靠历史核对）。
  - **真实只读验证（Bob）**：会话列表 3 个、切换旁聊 online、4 条消息、切回主聊天成功，`streamSeen` 零写调用 → `SESSIONS/UNREAD REAL PASS`。
- **卡片类型扩展**：`citation` / `internal_link_action_card`（connector）/未知 widget 提取 `subtitle`、兜底标题（`reply_to_text`/`fallback_text`）与外部 `link`（仅 http/https，主进程 `shell:openExternal` 校验后打开，渲染层不直接加载）；真实选项 widget 之前已支持；复杂原生专用交互协议仍未复刻。
- **UI 断言补充**：新增 `tests/p3.cjs`（模拟演练合成资源：Markdown 预览+复制+下载写盘、图片预览灯箱、选项点击发送、审批条独立官方入口按钮）与 `tests/p3-unconnected.cjs`（轻量通道关闭时「尚未连接」+原因+加载按钮）；模拟演练通道支持「演示资源/选项/审批」触发与 `fetchResource` 合成数据（仅演练，不触真实账号）。Markdown 复制此前已由 `tests/p1.cjs` 覆盖。
- **README 更新**：`README.md` / `README.en.md` 重写为当前轻量聊天固定模式（功能、会话/休眠、限制、数据隐私、首次身份确认、测试命令），移除内存模式/网页模式/状态总览/固定页面等旧描述。
- **测试**：m1 与 M4 `tsc --noEmit`、`node --test tests/*.test.mjs` **78/78**；M4 `electron-vite build` 通过；Electron 回归 `p1 / p2 / p3 / p3-unconnected / chat / chat8 / pages` 全部 PASS。真实只读验证：`RESOURCE REAL PASS`（生成物 `/fs/raw` 1910 字节）、`SESSIONS/UNREAD REAL PASS`（未读/会话列表/旁聊只读切换，零写入）。

### 0.3.5 P2 真实验收（2026-12-17 晚，用户授权 P2 后完成；详见《MusePanelP2真实验收报告.md》）
- **真实写入（Bob，`P2 WRITES REAL PASS`）**：`chat.mark_seen` 真实调用 `unread_count 1→0`；真实创建旁聊「面板P2测试旁聊」（`/session/start` + `rename`）、旁聊内真实发送并收到回复；主聊天 2 轮真实发送 + 真实流式回复（5.4s / 3.3s）；8.45MB 附件经 `/fs/write` 33 块上传 + `file_ref` 真实发送 `send.verified`（9.9s，无上传失败日志）。向 Bob 发送的测试消息均带「Muse Panel P2 验收」标记（旁聊 1 条 + 主聊天 2 条 + 大附件 1 条）。
- **真实稳定性**：底层 WebSocket 关闭后自动重连 **8.6s**，30 条历史无重无漏；另一设备（独立连接 + 新 `node_id`）真实发送被主连接实时接收、无 `sendId` 误归属、历史仅 1 条 → `P2 STABILITY REAL PASS`；半条回复（9 字）强退进程 → 重启后补齐 600 字且用户消息仅 1 次 → `P2 HALF-RESTART REAL PASS`；冷唤醒 Frank/David/Carol 均触发 1 次 wake，约 12.5–13.4s 上线 → `P2 WAKE/CONNECT PASS`。
- **持续观察长测（实际 23.4 分钟，按用户要求以当前测试时间为准停止）**：4 账号（Bob/Frank/David/Carol）真实轻量只读订阅 23.4 分钟，4/4 全程在线无重连；稳定期 Footprint 中位数 58.9 MiB（峰值 60.8 MiB，结束 60.8）、RSS 中位数 205.7 MiB（结束 203.9）、CPU 中位数 0%；消息 120 与内部缓存计数全程不变（无增长）；详见报告 §5。
- **设备/推送评估**：站点 JS 方法表的 `node.register` 是设备节点登记（用于站点「设备」设置/ping），无 Web Push/Service Worker 推送订阅；Panel 不做自动注册（避免污染账号设备列表），保持 `node_id` 持久化用于归属核对，推送不实现。
- **剩余未做**：真实物理断网（未切 SSH 网络，改用关闭底层 WebSocket 模拟）、2 小时长测（按用户要求不再追加长测，以 23.4 分钟为准）、复杂 presentation/widget 专用协议（experience/widget_element、地图/购物/日程等仍降级显示）。
- **自动化**：m1/M4 单测 **78/78**、M4 Electron 回归 7 个脚本全 PASS；版本 **0.4.0**，产物 `MusePanel_0.4.0_arm64.dmg` / `.zip` 已本地构建；**按用户指示因网络原因暂缓大文件上传**（R2/GitHub Release 上传、landing 部署、M4 正式 App 覆盖更新未执行），代码提交/推送状态见 0.5。

### 0.3.6 可选项开发（2026-12-18 续做；按用户要求不含大体积附件上传/生成测试与长测）
- **旁聊管理（重命名/置顶/取消置顶/归档/恢复/删除）**：
  - 协议：`session.rename` body `{session_id,title}`（真实调用成功）；`session.pin/unpin/archive/unarchive/delete` 的 body 需带 `method` 字段：`{method:'/api/session/pin', session_id}` / `{method:'/api/session/archive', session_id}` / `{method:'/api/session/delete', session_id}` 等；`sessions.list` 不返回已归档会话。
  - 实现：`LightweightChatTransport.manageSession`、`ChatManager.sessionAction`（主聊天禁止改名/归档/删除；删除或归档当前旁聊时先自动切回主聊天；服务端不返回已归档会话时本地保留归档项以便本会话内恢复/删除）、IPC `chat.sessionAction`、聊天列会话菜单「⋯」操作区（重命名输入框回车保存/Esc 取消、置顶/取消置顶、归档、删除带确认、已归档区恢复/删除）。
  - **真实写入验证（Bob）**：对测试旁聊连续执行 改名→置顶→取消置顶→归档→恢复→删除 全部成功（`SESSION ACTIONS REAL PASS`）；并清理了之前 P2 创建的「面板P2测试旁聊」及另两个测试旁聊。**残留**：更早探测时归档的一个测试旁聊因 `sessions.list` 不返回归档列表且未保存完整 id，无法按 id 清理（在会话列表不可见）。
- **卡片链接列表与复杂 widget 降级**：`AttachmentInfo` 新增 `links?`（从 `items/results/sources/links/citations/entries/references/related_links` 提取 http/https 链接，去重、最多 8 条）与 `complex?`（`experience`/`widget_element` 或 `widget_type` 标识）；聊天列卡片渲染链接列表（打开经主进程校验）与「复杂交互卡片 · 应用内仅展示摘要，请在官方网页查看」+「打开官方网页」按钮；模拟演练新增「链接」触发用于 UI 回归。复杂专用交互协议仍未复刻。
- **测试**：m1/M4 单测 **80/80**；M4 Electron 回归 `p1/p2/p3/p3-unconnected/chat/chat8/pages` 全 PASS（`p3.cjs` 新增链接列表与复杂卡片降级断言）。未做长测、未做大体积附件上传与生成测试。

### 0.3.7 登录窗口与连接重试修复（2026-12-17 晚，M1 试用版反馈）
- **登录窗口自动关闭**：`account:openLogin` 创建独立登录窗口后每秒轮询该账号分区 `POST https://muse.ai/api/auth/check`（带 Origin/Referer），返回 `viewer_id` 视为登录完成，约 0.7s 后自动关闭登录窗口并回到 Panel；窗口关闭后 Renderer 改为调用 `chat.retry` 强制重新绑定（不再只调用 `sync`）。窗口标题提示「完成后自动关闭返回面板」。
- **连接失败/加载按钮修复**：新增 `ChatManager.retry(accountId)`（丢弃旧会话/传输状态并强制重新绑定，清理 error/older 后 resume）与 IPC `chat:retry`；聊天列「加载」按钮、登录完成后、自动登录流程都改用 `retry`（旧实现 `sync` 在无 session 时直接返回快照，点加载无变化）。`GATEWAY_WS_ERROR` 等网关错误映射为中文提示「连接轻量网关失败（…）：可能是网络或代理问题，请点击「加载」重试。」`GATEWAY_NO_VM/NO_TOKEN` 也有独立提示。
- **测试**：新增 `tests/login-window.cjs`（隔离数据目录 + 拦截账号分区 https：未登录自动弹登录窗 → 模拟登录成功 `/api/auth/check` 返回 `viewer_id` → 登录窗自动关闭、主窗口保留，PASS）；`lightweightTransport` 新增连接失败/重试单测（旧 `sync` 无变化 vs `retry` 恢复在线与历史）。m1/M4 单测 **81/81**，M4 Electron 回归含 `login-window/p3/p3-unconnected/p1` 全部 PASS。
- **M1 现场诊断**：修复后重新在 M1 打试用包 `/Applications/Muse Panel 试用.app`（显示名「Muse Panel 试用」，内部名仍 `Muse Panel` 以沿用现有登录目录，原 `/Applications/Muse Panel.app` 0.3.7 不动）。M1 上原 App 反馈的 `GATEWAY_WS_ERROR` 经只读自检复现：`/api/auth/check` 200、`/api/hatch/token` 200，但直连 `wss://hatch.metaaivm.com/v1/noise` 升级被服务端返回 401/1006（M4 同一账号同一 token 路径可 101 成功）；`curl` 经本机 mihomo 代理出口为 GCP IP，切换 5095 节点/本地代理仍 401，判断为 M1 当前代理/网络路由对 hatch WebSocket 的拦截，非 App 代码问题；界面已给出可读提示且「加载」可重试，网络恢复/换节点后即可连接。

### 0.3.8 M1 试用反馈迭代（2026-12-17 晚）
- **首次身份确认界面改为可读名称**：`transport.bind` 连接后读取网关 `GET /identity` 的 `result.name`（账号在 Muse 设置的身份名称）作为 `Binding.displayName`；身份确认条显示「Panel 账号名（如 Admin）+ Muse 身份：<name> + 会话 主聊天」，原始 `viewer_id` 只放在账号名的悬停提示里；新增说明文案「确认只会在本机记住该登录身份；以后登录身份变化会暂停发送并隔离旧会话，避免消息串号。不确认仍可查看内容，但不能在本列发送。」`lightweight-identities.json` 同步可选保存 `displayName`。
- **旁聊列表不显示修复**：`sessions.list` 拉取在首次静默失败后旧实现不会再重试；现在每次打开会话菜单都强制刷新旁聊列表，失败清除缓存键并可点「重试」，菜单内显示「正在加载旁聊… / 加载旁聊列表失败 / 暂无旁聊」状态；M4 只读核对 Admin（`amvbknyek`）真实返回 21 个会话（1 主聊天 + 20 旁聊），对 20 个旁聊逐一读取 `/chat/history?...&session_id=` 均 200 有历史（2–5 条窗口），确认后端与解析正常，问题在前端列表拉取/刷新时机；现已每次打开菜单重新拉取并保留错误重试。
- **M1 网络备注**：用户确认 M1 的 mihomo 中 `metaaivm.com` 已配置走 `Proxies`；我们的只读复测仍观察到 M1 直连/经代理对 `hatch.metaaivm.com` WebSocket 升级返回 401（M4 同账号可 101），判断与 mihomo 当前节点/链路出口有关（需换可用节点或让 Muse 相关域名走可握手线路）；App 已能正确提示并重试。
- **yezhu/ALLEN/BOB 仍网关失败诊断（2026-12-17 晚）**：M1 上三账号 `/api/auth/check` 200、`/api/session?vm_state=live` 200（`status:assigned`, `vm_state:UNKNOWN`）、`/api/hatch/token` 200，但对 `wss://hatch.metaaivm.com/v1/noise` 的原始 WebSocket 升级返回 **401**（Allen/Emma 之后还出现 502），响应头 `proxy-status: http_request_error`（Envoy 代理错误）；同一时刻 M1 上处于活动/已唤醒状态的 Admin 返回 101，M4 上同一批账号（Bob/Allen/yezhu）也返回 101（M4 预览进程保持其连接）。`POST /api/hatch/vm/wake` 在 M1 返回 200 `wake_requested`，但多次/连续 60s 唤醒后升级仍 401；切换 mihomo Proxies 节点（5095-局域网，出口 IP 与 M4 相同）仍 401。判断为这些账号的云端 VM 处于休眠/边缘代理无法连通状态，M1 侧唤醒未真正拉起（非 App 逻辑）；已把 `GatewayClient.connect` 改为**每次重试前都重新请求唤醒**（`retry_count=attempt`、`wake_trigger:'connect'`、`connect_attempt_id` 每次新生成），并在文案中只称「网关」。**后续复核（同日晚些时候，用户切换出口后）**：M1 与 M4 的 Chromium/Node 出口 IP 均为 `174.136.205.80`；M1 对 Bob 的原始 WS 升级恢复 101；用当前代码 harness 在 M1 依次连接 yezhu / Allen / Bob：三者均 online（yezhu 5.2s、Bob 5.2s，Allen 触发 1 次 wake 后 16.7s 上线），说明此前 401 与 VM 休眠+旧出口/唤醒状态有关，当前重复唤醒逻辑可正常拉起休眠 VM；App 提示与「加载」重试链路已可用。
- **测试**：m1/M4 单测 **81/81**；M4 Electron 回归（login-window/p1/p2/p3/p3-unconnected/chat/chat8/pages）全 PASS。

### 0.3.9 M1 反馈修复（2026-12-17 晚）
- （追加）`GatewayClient.connect` 唤醒改为每次重试前都请求 `/api/hatch/vm/wake`（见下方 yezhu/ALLEN/BOB 诊断）。界面所有“轻量网关/轻量通道/轻量聊天”用户可见文案统一为“网关/聊天”。
- **生成物读取失败真正根因（修复）**：聊天列挂载时为所有可见 Markdown 卡片并发调用 `chat.resourceText` → 同时发起多条 `GET /fs/raw` → 网关/代理连接被对端以 1006 断开（随后 fallback HTTP 域名不可解析，错误被覆盖成笼统「读取文件失败」，点重试时连接已断/再次并发仍失败）。修复：
  - `LightweightChatTransport.fetchResource` 按账号**串行队列**（`resourceQueues`）执行，逐个取回 `/fs/raw`，不再并发压垮连接；
  - 保留主路径（daemon `/fs/raw`）错误，不被回退 HTTP 的 DNS 失败掩盖；`RESOURCE_HTTP_<code>` → `读取文件失败（HTTP code）`、`RESOURCE_FETCH_FAILED` → `文件暂时无法读取，请稍后重试`；
  - M1 真实 app IPC 复测 Emma（`amxn9c0z1`）7 个 Markdown 附件并发自动加载：连接保持 online，`resourceText` 连续 3 次成功读取 3669 字节，无 ws-close。
- **去掉「轻量/Web 版」措辞，统一称「网关」**：用户可见文案 `连接轻量网关失败`→`网关连接失败`、`正在连接轻量通道`→`正在连接网关`、`当前未启用轻量聊天通道…`→`网关当前未启用。`、`轻量通道尚未连接…`→`网关尚未连接或尚不可用，请点击「加载」重试。`、休眠确认/搜索占位/附件提示/模拟通道说明等同步去掉「轻量」；不再区分“轻量版/Web 版”。
- **组名数字徽标**：原来只有数字（`未读 N` 的 badge 无标签），现改为 **`N 未读`**（tooltip 「N 条未读新消息」）；组内账号数单独加 `.tab-acc-count` 并带 tooltip「本组 N 个账号」，避免混淆。
- **组名右键菜单不收起**：为右键菜单添加全屏透明遮罩 `.ctx-backdrop`（z-index 55，菜单 60），点击主界面任意处（pointerdown / 右键）立即收起；保留原 Esc/窗口失焦/外部 pointerdown 关闭逻辑；`tests/p3.cjs` 增加右键菜单 → 点击遮罩收起断言。
- **测试**：m1/M4 单测 **82/82**（新增 `/fs/raw` 串行队列测试：并发 3 个资源读取 maxActive=1 且成功）；M4 Electron 回归 `login-window/p1/p2/p3/p3-unconnected/chat/chat8/pages` 全 PASS。M1 app IPC 复测 Markdown 读取成功。（后续订阅修复后总计 85/85，见 0.3.10）
- **M1 试用包与最新复核**：M1 `/Applications/Muse Panel 试用.app` 已用 `1c2fbad` 重新打包并启动（内部 `CFBundleName` 仍 `Muse Panel`、Bundle ID 不变以复用已有账号目录与登录态，仅显示名改为「Muse Panel 试用」，不与正式 App 互相覆盖）；用户待复测 yezhu/Allen/Bob 在 M1 上点「加载」后的网关连接。只读 harness 复核（M1/M4 出口 IP 均 `174.136.205.80`）：M1 对 Bob 原始 WS 升级恢复 101；按当前代码依次连 yezhu 5.2s、Bob 5.2s、Allen（触发 1 次 wake 后 16.7s）均 online。

### 0.3.10 多轮对话显示机制与长连接订阅 20 秒静默失效修复（2026-12-17 晚）
- **用户反馈**：轻量版 Allen 对话不是最新；用户在 M1 试用包提问「平台晚启动是啥意思？」，服务端已存有该用户消息与 429 字回答（`/chat/history` 可读），但界面未显示。
- **多轮对话显示机制（修复后）**：
  1. 首次显示/唤醒/切回可见：`ChatManager` 绑定账号 → `LightweightChatTransport.fetchHistory` 读 `/chat/history?limit=30&transcript_mode=messages`（最近 30 条），按 `seq` 排序、去重后写入 `ChatSession`；更早历史点「加载更早」用 `before_seq` 每次 30 条（本地 `older` 上限 300 条）。
  2. 实时更新：绑定后打开 `POST /chat/subscribe` 长连接，NDJSON 推送 `message.user` / `message.assistant` / `delta.message_start` / `delta.text_append` / `delta.message_done` / `tool` / `approval` / `task.status`；transport 转成 `message.start` / `text.append` / `text.replace` / `message.end` / `turn.end` 等事件，经 `ChatSession.apply` 按 `messageId`、`revision` 增量合并；遇到 revision/序号缺口置 `sync='overlap'`，重连/恢复时按锚点或整窗历史核对补齐。
  3. 发送：先本地落 `send.observed`/`send.submitted`，调 `POST /chat/stream` 用返回 `message_id` 在 `send.verified` 中确认；用户消息与流式回答仍由订阅事件和历史同步驱动显示。发送结果未知不自动重发。
  4. 断线/休眠：不可见且无在途工作时释放订阅；恢复可见重新绑定并拉历史核对；WS 断开自动重连后也按历史补齐。
- **根因（已修复）**：`GatewayClient.makeChannel` 对 `openStream` 的 20 秒定时器在收到 HTTP 响应头后**没有清除**，导致 `/chat/subscribe` 长连接在连接建立 20 秒后被本地 `failChannel` 标记结束并从 `channels` 表删除；底层 WebSocket 仍开着、`/api/ping` 心跳正常、界面一直显示在线，但之后所有订阅事件被静默丢弃，且没有重连/历史同步。因此启动后 20 秒内发送的第一轮可正常流式显示，之后的下一轮（如 6 分钟后 Allen 的提问）只在服务端落地，界面停留在旧对话。
- **修复（`b79b7f8`）**：
  - `src/main/chat/lightweight/gateway.ts`：流式通道定时器仅用于等待响应头；`decoded.kind==='response'` 首次解析到响应头时清除 `ch.timer`；`finish/failChannel` 清定时器并置 null；`openStream` 返回 `done` promise。
  - `src/main/chat/lightweight/transport.ts`：订阅流 `done` 结束/失败（WebSocket 未断）时主动走 `onDisconnected` 重连并按历史补齐；忽略手动关闭/旧代次。
  - 测试（新增 3 项，合计 **85/85**）：`tests/gatewayStream.test.mjs` 验证响应头后清除定时器、>超时后仍收 bodyChunk、未响应头仍会超时；`tests/lightweightTransport.test.mjs` 验证订阅流结束后自动重连、历史补齐并继续接收实时事件。mock gateway 增加 `done`/`endSubscription()`。
- **验证**：M1/M4 typecheck + `node --test` 85/85；M4 `electron-vite build`；M4 Electron 回归 `login-window/p1/p2/p3/p3-unconnected/chat/chat8/pages` 全 PASS。M4 真实只读 Allen 长连接验证：绑定后 `channels=1`、等待 24 秒后仍 `connected=true, channels=1`（修复前 20 秒即被删）、`readHistory` 仍返回 30 条且 includes 最新「平台晚启动是啥意思？」与回答。M1 试用包用 `b79b7f8` 重打并重启。

### 0.3.11 M1 试用版内存专项评审与下一轮任务（2026-12-17）

**给开发 AI**　基于本地 HEAD `4c98de6`，上一个代码提交为 `b79b7f8`。保留当前网关聊天架构。上一轮 7 项可靠性改进已经落地，本轮先区分工作集和 macOS 内存足迹，优先排查 GPU，再处理隐藏列、流式快照及附件的额外开销。下列条目是评审建议，均未改代码、未跑新的应用测试。按 §0.2，后续开发验证只在 M4 做，M1 本次只读观察已运行的进程。沿用已定范围，不重启用户应用，不主动发消息、唤醒 VM、做真实大附件压测或长测，不动 Bridge 和发布流程。

#### 现场结论与可复核数据

用户反馈 8 个账号、设置页显示 592 MB。M1 当时配置为 2 组 × 4 个账号，均选聊天，自动刷新额度关闭。试用窗口实际为 2202 × 1266 点。**配置 8 个、同屏列数、实际在线订阅数是三个不同数字**，此次没有读取运行中连接内容，无法确认 8 路均在线。试用版仅 4 个进程，没有看到每个账号常驻网页的旧结构。

| 0.4.0 试用版进程 | PID | 用户看到的工作集（界面标 MB） | M1 现场 footprint（MiB） |
|---|---:|---:|---:|
| 窗口界面 | 40754 | 224 | 95.6 |
| 主进程 | 40723 | 216 | 66.9 |
| GPU | 40751 | 92 | **682.2** |
| 工具进程 | 40752 | 60 | 11.6 |
| 合计 | | **592** | **856.3** |

- 两列来自不同时间、不同口径，不能相减计算增量。[主进程统计](../src/main/index.ts#L195) 使用 Electron workingSetSize，逐进程除 1024 取整；[设置页](../src/renderer/src/components/SettingsDialog.tsx#L212) 把取整值相加。现场 20:28:09～20:28:30 用 ps 对同四个 PID 采三次 RSS 合计约 610～612 MiB。用与[旧基线采样脚本](../tests/memory-sim.cjs#L98)一致的 footprint 求和，三次约 856.3、856.5、857.0 MiB。样本时间短，不能推断泄漏或长期稳定性。
- GPU 占该次 footprint 的 **约 80%**。vmmap 汇总显示 GPU 进程当时 682.2 MiB，进程历史峰值 821.7 MiB，IOSurface 驻留约 421.8 MiB，owned unmapped (graphics) 约 236.2 MiB。分类只用于定位，不能再加到进程总量上。GPU 工作集较小仍可能承担很大图形开销。暂未证明哪些界面元素持有这些资源。
- **正式版也在运行。** 0.3.7 主 PID 29977，另有 7 个子进程，独立 footprint 合计约 931 MiB。两套进程树合计约 1.75 GiB，旧版没有算进上表。旧版窗口 1680 × 915 且当时不在屏幕上，不能拿这两份数据评价版本降幅。lsof 显示两套进程都打开了同一 `~/Library/Application Support/Muse Panel/Partitions/` 下的文件。未观察到数据损坏，存在并行占用及配置写入竞争风险。
- [M4 早期报告 §7](./MusePanel真实只读与内存基线记录.md) 的 218.5 MiB 是旧构建四列短采样，358.5 MiB 是八账号分组切换、七个有效账号、四列可见；[P2 报告 §5](./MusePanelP2真实验收报告.md) 的 58.9 MiB 是无界面四账号连接。三者均不能代表今天的大窗口试用版。测试须同时记录构建、窗口及渲染像素、可见列、在线数、消息与媒体量、弹窗状态。

#### P0　先定位最大的两项现场开销

- [ ] **避免同一数据目录同时运行两个版本。** [入口](../src/main/index.ts#L41) 已支持隔离数据目录，当前代码未见主实例锁。先确定 userData，再在初始化账号、读写配置之前获取单实例锁。相同目录重复启动应聚焦现有窗口或提示退出另一版本，不强杀进程。旧版可能不参与新锁，另行验证跨版本保护；检测到冲突时提示，不删除锁文件。试用包明确区分独立测试目录和用户已有登录态，禁止静默切换造成看似掉号。验收覆盖双击、正式版与试用版并开、不同测试目录、关窗重开和异常退出后重启。此项降低整机重复占用，不计为单个版本的优化收益。
- [ ] **修正指标和采样方式。** 设置页明确标注「进程工作集合计（MiB）」与更新时间，原始值先求和后显示。区分进程数、当前可见列和在线订阅。诊断脚本按本实例根 PID 动态发现子进程，输出每个 PID 的 footprint、RSS、CPU 与窗口状态；采不到标为不可用，不能用 RSS 冒充 footprint。正式界面避免常驻高频拉起外部工具。用窗口外的采样器记录打开设置前、打开期间和关闭后的状态，防止观察动作影响结论。
- [ ] **GPU 第一组对照，设置弹窗。** [styles.css 第 220 行](../src/renderer/src/styles.css#L220) 的全窗遮罩使用 backdrop-filter 模糊和饱和度。相同内容下分别测原版遮罩、只用半透明纯色、关闭弹窗，记录 GPU footprint、IOSurface、主进程和界面占用。连续开关设置 5 次并观察关闭后 10 秒及 60 秒能否回落。只有可重复降低占用才替换。不要把模糊直接定为根因。
- [ ] **GPU 第二组对照，窗口像素与合成。** 固定同一组四列和内容，比较 1440 × 900 与 2202 × 1266，记录实际 devicePixelRatio、可见列变化及屏幕缩放。若 2× 下 2202 × 1266 点对应 4404 × 2532 像素，单张全窗 RGBA8 缓冲约 42.5 MiB。只作量级估算，不由此倒推缓冲数量。依次对照纯文本静止、流式滚动、图片、弹窗和最小化恢复。优先排查重复全窗合成、离屏纹理和持续动画，必要时在隔离构建中对照硬件加速开关，比较总占用、输入延迟、滚动和 CPU。默认不降分辨率、不关闭硬件加速。

#### P1　减少可见列之外的工作，压低流式与媒体峰值

- [ ] **隐藏列只保留需要的状态。** [App.tsx](../src/renderer/src/App.tsx#L647) 遍历全部账号，[隐藏列](../src/renderer/src/styles.css#L125) 靠 display:none，[聊天列](../src/renderer/src/components/ChatColumn.tsx#L1493) 对历史与当前消息逐条渲染。主进程已经有 [maybePause](../src/main/chat/manager.ts#L403)，但暂停连接不会卸载 React 树。先将不可见列的消息、Markdown、图片、灯箱移出渲染树，保留拖拽外壳、草稿、会话与滚动锚点、未读和在途任务。长列表按视口渲染，测试上翻历史、返回原位置、流式变高、复制与搜索定位。验收以 DOM 节点、已挂载媒体数量和切组后回落为准。
- [ ] **先合并事件，再构建快照。** [manager.ts](../src/main/chat/manager.ts#L224) 目前逐事件 build 后才交给 [batch.ts](../src/main/chat/batch.ts)，即使 60ms 内只推一次，仍重复构建消息、会话和最多 300 条旧历史。普通文本事件只记变动，刷新时构建一次；结束、错误和审批保持顺序并立即刷新。旧历史按翻页或修订单独下发，重连、缺口才全量核对。记录每秒收到的事件、build 次数、发送字节和端到端显示延迟。
- [ ] **渲染层只订阅一次。** [App.tsx](../src/renderer/src/App.tsx#L98) 与[每个 ChatColumn](../src/renderer/src/components/ChatColumn.tsx#L640) 都监听完整快照，顶层每次更新也会让其他列参与渲染。建议统一入口，按账号订阅；侧栏和总览只读摘要，消息行按稳定 ID 和版本复用。复核 [自动跟随滚动](../src/renderer/src/components/ChatColumn.tsx#L698) 与 [smooth 滚动](../src/renderer/src/styles.css#L363) 的叠加，合并到动画帧，仅在可见且位于底部时跟随。验收用一列流式、其余列静止，检查静止列是否反复解析 Markdown 或重排。
- [ ] **预览按需加载，分开管压缩字节和解码像素。** [图片缓存](../src/renderer/src/components/ChatColumn.tsx#L186) 已有 24 张和 64 MiB 限制，文本限制 40 条；组件状态仍可能引用被淘汰的内容。[资源钩子](../src/renderer/src/components/ChatColumn.tsx#L205) 挂载即读取，img 的 lazy 属性无法阻止更早的 IPC 获取。仅接近可视区域时请求缩略图，点击查看原图，离开后释放引用；同资源请求合并，保留已有按账号串行读取。增加文本字节、图片像素和总缓存预算，按账号及身份代次失效。用本地模拟图片测试，记录缓存和已解码尺寸。此次没有证据表明现场一定有大图片。
- [ ] **附件上传避免整文件反复复制。** [界面](../src/renderer/src/components/ChatColumn.tsx#L1079) 先生成 Data URL，[主进程](../src/main/chat/manager.ts#L454) 保留 Base64，[上传模块](../src/main/chat/lightweight/transport.ts#L1852) 再解码分块。优先评估由主进程管理用户选择的文件、界面只持有不透明引用，按块读取及编码。保持账号隔离、取消、上限与失败恢复。仅做离线合成文件压测，单列上传峰值，不把峰值归到当前空闲占用。
- [ ] **额度刷新单独统计。** [App.tsx](../src/renderer/src/App.tsx#L145) 允许聊天账号定时进入[离屏额度读取](../src/main/usage.ts#L156)，旁边只复用已加载页的注释已经过时。保留手动刷新及串行队列，自动刷新按可见性、缓存有效期、最小化状态调度，防止切组触发整批冷加载。当前用户关闭自动刷新，不以此解释本次 GPU 读数。

#### P2　验证和交付

1. M4 上对照当前未优化的 **0.4.0 网关版** 和候选版本，不能再用旧版四个完整网页代替基线。先用相同离线消息夹具做空窗口、单列、四列、两组八账号切换、单列流式和图片预览。再按已有授权范围安排真实数据验证。每个关键组合重复 3 次，稳定 60 秒后短采样 60 秒，报告中位数、峰值、关闭后 60 秒值和最差一轮。M4 无法复现 M1 的显示器布局时明确记录差异。
2. 建议阶段目标为同像素、同内容下，先让四列稳定 footprint 回到 500 MiB 以内，两组八账号切换后争取低于 700 MiB；若基线已低于目标，重点验证优化后无回退、弹窗与切组不逐次累积。另报工作集，不以替换统计指标作为节省。不牺牲可见列数量、画质、草稿、订阅、审批、消息完整性及跨账号隔离。
3. 逐项记录单变量前后差值、复测脚本、提交号及未解决风险。优先交付 GPU 分解和单实例保护，依据测量结果决定是否继续重构。若 GPU 仍是主因，先留存脱敏的图层与进程统计，不盲目重写框架、强制 GC 或清空用户缓存。

### 0.3.12 §0.3.11 内存专项 P0/P1 全部落地与 M4 对照结果（2026-12-17 晚）
- **提交**：`4220663`（代码/测试）；本文件更新随后提交。单元 **94/94**，Electron 回归 **9 个脚本**（新增 `instance-lock.cjs`）全 PASS；M4 `tsc --noEmit`、`electron-vite build` 通过。
- **环境差异**：M4 屏幕 **1920×1080@1x**（非 M1 的 2202×1266 点/2x 像素布局）；请求 2202×1266 被系统钳制到 **1920×986**，无法在 M4 复现 2x 下 4404×2532 像素缓冲；下表的 2202 请求组实际均为 1920×986，另做 1440×900 对照。`footprint` 分项采样见 `tests/memory-sim.cjs`/`tests/gpu-sim.cjs`；非全量 60s+60s×3 长测（采用 3s settle + 10–15s 采样/3 次重复，原文档 3 次重复要求已做；长时长按早先约定缩短并标注差异）。

#### P0 逐项结果
1. **单实例锁/同目录冲突（完成）**：`src/main/instanceLock.ts` + `src/main/index.ts` 在读写 config/创建窗口前执行 `app.requestSingleInstanceLock()`；二次启动聚焦/恢复主窗口；用进程表 `--user-data-dir` 检测不参与新锁的旧版并提示退出（不删锁文件、不静默切目录）；支持 `MUSE_PANEL_INSTANCE_CONFLICT_MARKER` 自动化验收。`tests/instance-lock.cjs` 覆盖同目录二次启动聚焦、不同隔离目录并行、旧版同目录冲突不初始化 `config.json`、SIGKILL 后陈旧锁重开；`tests/instanceLock.test.mjs` 覆盖带空格路径/前缀相似目录/当前进程树排除。**注意**：M1 上旧试用包与正式版仍为旧代码，未重启/未替换（按约束只读）；下次打包会带该保护。
2. **指标与采样（完成）**：`MetricsSnapshot` 保留每进程 `memKB`（workingSetSize 原始 KiB）、`totalMemKB` 先求和后除 1024；设置页标注「进程工作集合计（MiB）」+ 更新时间（HH:mm:ss），新增「可见列 / 在线 / 订阅 / 已跟踪账号」计数；`ChatManager.stats()` 提供数据。`usePages`/预加载改为返回快照；`tests/chat.cjs` 断言更新。`tests/memory-sim.cjs` 按本实例根 PID 动态发现子进程，逐 PID 输出 `rssMiB/cpu/footprintMiB/ppid` 与窗口 state；`footprint` 失败/不全标记 `unavailable/partial`，总 footprint 不回落 RSS；`SCENARIO=S1` 单列补充。实测 `memory-sim` S0/S1/S4/S8 均 `footprintStatus=ok`。
3. **GPU 设置弹窗对照（完成，保留纯色遮罩）**：去掉 `.set-mask` 的 `backdrop-filter: blur(3px) saturate(120%)` 与淡入动画，改半透明纯色 `rgba(0,0,0,.28)`。M4 baseline（3 次）：打开设置中位 GPU **79.5 MiB** / 总 **199.5 MiB**（range 79.3–103.7 / 197–221.4）；连续开关 5 次关闭后 10s GPU **88.8→84.8** / 总 **211.7→209.2**，60s GPU **84.8→83.5** / 总 211→213；候选（3 次）：打开设置中位 GPU **51.1** / 总 **174.9**（range 50.8–55.4 / 172.2–177.7）；关闭 10s GPU **41→38.2** / 总 **166→163.7**，60s GPU **38.2→37** / 总 164.7→165.9；cycle3 峰值 GPU 241.6→184.5 / 总 359.6→306.2。可重复回落（纯色遮罩保留，不恢复 blur）。
4. **GPU 窗口像素/合成对照（完成但受 M4 屏幕限制）**：同四列离线模拟内容静态：1440×900 总中位 **147.4** / GPU **34.4** vs 1920×986 总 **154.3** / GPU **39.7**（baseline 同口径 148.6/33.8 vs 155.2/40.0）；流式中位 baseline 总 420.6 / GPU 241.2（峰值 GPU 276.7）→ 候选 403.2/225.7（峰值 277.5，结束 GPU 241→216.3）；图片预览合成 baseline 总 175.1 / GPU 54.7（峰值 126.1）→ 候选 172.7/53.5（峰值 78）；最小化恢复 baseline 37.5/159.4 vs 候选 47.2/162.8（单次波动，未确认回归）。未关闭硬件加速、未降分辨率；M4 无法验证 2202×1266@2x，需在 2x 显示器另测。

#### P1 逐项结果
5. **隐藏列状态保留与瘦身（完成）**：`AccountColumn` 始终保留 `ChatColumn` 外壳/滚动容器/草稿/会话/未读/在途状态；`ChatColumn` 在 `visible=false` 时不渲染消息、Markdown、附件/图片卡、子任务和灯箱（清理临时菜单/灯箱），状态仍由主进程/渲染仓库保留。旧历史初次只渲染最近 40 条，按步进展开（最多 300 条），加载更早页保持滚动锚点。`tests/chat8.cjs` 新增隐藏组 DOM 断言：8 账号切到第二组后总节点 baseline 472→candidate 436，`.chat-msg` 8→4，隐藏组消息 4→0，隐藏组媒体 0；切回保留外壳与消息恢复。
6. **事件先合并再构建快照/旧历史分离（完成）**：`batchSnapshots` 支持惰性构造器，文本流 60ms 合并窗口内不 build（`chatSession.test` 断言 3 个文本事件只构建 1 次）；终态/错误/审批立即排队。`ChatManager.build(includeOlder)` 在实时事件快照中省略 `older`（`olderIncluded:false`），渲染层 `chatStore` 沿用上次旧历史；仅在加载更早/切换会话/整窗历史同步等时下发旧历史。`ChatManager.perfStats()` + `MetricsSnapshot.chatPerf`：M4 `MUSE_PANEL_CHAT_STATS=1` 流式 4 列 8s：事件 **344**（约 23–54/s，桶内 47/40/28/32/44/20）、构建 **440**（20–56/s）、发布快照 404、JSON 字节 **2,100,006**（185–449 KB/s）、渲染端显示延迟最后 9ms / 峰值 18ms。
7. **渲染层只订阅一次/按账号复用（完成）**：新增 `src/renderer/src/chatStore.ts`，全应用仅挂一次 `chat.onSnapshot`，按账号分发；`App` 用 `useSyncExternalStore` 只读摘要（`AccountChatSummary`：可用/连接/审批/忙碌/未读/消息 ID 角色摘要），流式正文变化不触发顶层重渲染；`ChatColumn` 使用账号快照 store，`MessageBody` memo 避免静止 Markdown 重解析；自动滚动去掉 `scroll-behavior:smooth`，合并到 `requestAnimationFrame` 且仅可见且贴底时跟随（顺带发现并移除 `overscroll-behavior:contain`，后者在 M4 单独抬升 GPU ~13 MiB）。
8. **预览按需加载/缓存预算（完成）**：新增 `src/renderer/src/resourceCache.ts`：`IntersectionObserver`（rootMargin 260px）附近才请求图片/Markdown 预览；离开可视区域释放组件引用；同 key 并发请求合并；文本缓存 40 项/4MiB，图片缓存 24 项/压缩 32MiB/解码像素 64MiB，PNG/JPEG/GIF/WEBP 尺寸解析；key 含账号+登录身份，身份变化清账号缓存；暴露 `window.__museResourceCacheStats`。`tests/resourceCache.test.mjs` 覆盖预算/尺寸/清理；`p3.cjs` 回归通过（懒加载后资源正常显示/复制/下载/灯箱）。
9. **附件上传主进程管理（完成）**：新增 IPC `chat:pickAttachments`（主进程 `dialog.showOpenDialog` 选择文件，按 `stat` 取大小与扩展名 MIME，只把不透明元数据交给界面；`chat:attach` 渲染层入口忽略 filePath）；`ChatManager` 暂存 filePath，`LightweightChatTransport` 对 >8MB 文件按 256KB 从磁盘读取分块上传（base64 兼容路径保留），小文件按文件读取内联；避免 Web FileReader DataURL + Base64 多份副本。`tests/p1.cjs` 改为 mock 文件对话框；`tests/lightweightTransport.test.mjs` 新增 filePath 小文件内联 + 8.2MB 文件分块上传验证；附件上限/失败不提交/移除/取消保持。
10. **额度刷新调度（完成）**：新增纯函数 `src/renderer/src/usageSchedule.ts` 并接入 App；自动刷新只选当前组、视口可见、未休眠且过期的账号；窗口最小化/页面隐藏时暂停；切组不触发后台整批冷加载；当前用户 `intervalMin=0`。`tests/usageSchedule.test.mjs` 覆盖可见性/最小化/组切换/休眠/过期。
- **M4 快照场景对照（`tests/memory-sim.cjs`，稳定采样 3 次重复）**：
  - 短采样（2s settle + 6s）：S0 基线 122.8 vs 候选 123.4 MiB；S1 154.6 vs 159.1；S4 178.8 vs 186.1；S8 279.7 vs 277.0。
  - 较长采样（3s settle + 15s，3 次）：S4 基线 **159.8**（runs 159.8/160.1/158.7，峰值 246.4）vs 候选 **159.3**（163/157.5/159.3，峰值 248.6）；S8 基线 **261.7**（262.9/261.7/261.2，峰值 307.8）vs 候选 **279.7**（279.7/280.2/269.8，峰值 331.3，rss 516.9 vs 489.6）。四面静态明显低于 500 MiB 目标；八账号两组切组候选低于 700 MiB 目标，但 GPU 在快速反复切组后驻留较 baseline 高约 18 MiB（DOM 节点/消息下降，渲染层重建消息触发 GPU 缓存保留；作为残留风险记录，后续可在真机慢速切换/切组长度上复测）。
  - 切组后加长回落验证（`TAIL_MS` 参数，S8 最后一次切组后停止操作）：15s 静置后候选 stable footprint **216.6**（末次 GPU 39.2 / Renderer 58.2）vs baseline **237.0**（GPU 40.0 / Renderer 59.1）；60s 静置后候选 **163.9**（末次 GPU 40.8 / 总约 161）vs baseline **174.0**（GPU 46.8 / 总约 170）。快速切组后的瞬时 +18 MiB GPU 驻留会随静置回落，候选长时间静置后反而更低，未发现累积泄漏；memory-sim 已加 `TAIL_MS` 支持。
  - 最小化恢复加长到恢复后 20s：候选 restored 中位 GPU 40.7 / 总 159.0（结束 40.7/160.1）vs baseline 37.0/157.2（结束 37.0/162.3）；GPU 略高 3.7 MiB 但总 footprint 低 1.1 MiB，无持续增长。
  - 所有候选状态四列峰值：closed ~159、open ~188、flow ~425、image ~201、toggle 关闭后 ~169 MiB（含 GPU 峰值），均低于 500 MiB 阶段目标；旧版 4 真实网页 1310.9 MiB 对比仍为 -83%+。
- **残留与未做**：未做完整 60s settle + 60s 采样 ×3（缩短采样并在 §0.3.12 记录）；M4 1x 屏不能复现 M1 2x/2202×1266；S8 快速切组后的瞬时 GPU 驻留已用 15s/60s 静置复测确认回落（无累积）；真实账号（Bob/Allen 等）未重新连接/发送，M1 正在运行的试用包/正式版未重启或替换；发布/上传/正式 App 更新继续暂缓。下一轮若要继续：在 2x 显示器复测、按用户授权做真实客服场景复验、安排 M1 试用包更新。

## 0.4 当前残留限制 / 未完成（Panel 侧，非本轮阻断）
- **审批入口**：聊天列内审批提示「等待审批 · 请在 muse.ai 官方网页处理」，并提供「打开官方网页处理」按钮打开独立官方窗口人工处理（不自动审批、不嵌入聊天列）；仍无应用内审批决策 UI。
- **真实异常与稳定性**：已实测底层连接断开/重连 8.6s 历史一致、半条回复强退重启补齐、多设备真实接收与归属、冷唤醒 12.5–13.4s、23.4 分钟持续观察（见 0.3.5）；未做物理断网（改用关闭底层 WebSocket 模拟）与 2 小时长测（用户要求不再追加长测）；真实发送后续仍需逐条授权（本轮 P2 授权范围内完成测试短消息）。
- **附件大文件**：>8MB 走 `/fs/write` 分块上传 + `file_ref`（见 0.3.3）；已在 P2 真实写入验收（Bob 8.45MB 文件 33 块上传并成功发送 `send.verified`，9.9s）；单个 25MB/总计 50MB；无进度条/断点续传。
- **生成物预览/下载已实现**（见 0.3.2）：图片/Markdown/文件卡片预览与下载；剩余：复杂 presentation/widget 专用交互、>25MB 流式下载、缩略图路由未使用。
- **旁聊/多会话**：已接入主聊天 + 旁聊列表、切换、新建、按会话收发（0.3.4）以及重命名/置顶/归档/删除管理（0.3.6，真实写入验证通过）；`sessions.list` 不返回已归档会话，本地仅在当前运行内保留已归档项以便恢复/删除，重启后归档项不可见（站点行为）。
- **首次身份绑定确认 UI**：已实现列顶确认条与持久化基线（见 0.3.4）。
- **未读接入服务端**：已接入 `chat.unread_count`（真实只读验证）与 `chat.mark_seen`（P2 真实调用成功，未读 1→0）；分组提醒优先服务端未读。
- **设备/推送**：`node_id` 已按账号持久化；已评估站点 `node.register` 是设备管理节点而非推送通道，站点无 Web Push 订阅；Panel 不做自动节点注册，推送未实现（见 0.3.5）。
- **长测与完整验收报告**：已完成 23.4 分钟 4 账号真实只读观察（按用户要求以当前时间为准停止，不再追加长测）；P2 真实验收报告已写入 `docs/MusePanelP2真实验收报告.md`；README 已按当前网关模式更新（含 M1 修复）；0.4.0 已本地构建，**tag/Release/R2 上传/landing 部署/正式 App 更新按用户指示暂缓**（M4 正式 App 0.3.0、M1 正式 App 0.3.7 保持未动；仅 M1 试用包为最新 0.4.0 代码）。
- **协议风险**：confidential / RV challenge 信封明确报错 `GATEWAY_RV_CHALLENGE_UNSUPPORTED` 并停止自动重试（见 0.3.4）；仍不支持该握手，需跟踪站点升级。

### 0.4.1 全部待办总表（2026-12-17 整理）

**A. Muse Panel（当前仓库，按优先级）**
1. ~~生成物真实预览/下载~~（2026-12-17 完成，见 0.3.2：`GET /fs/raw/` 真实预览与下载，图片/Markdown/文件卡片）。
2. ~~附件大文件~~（2026-12-17 实现并 P2 真实写入验收：>8MB 走 `file_ref` + `/fs/write` 分块上传，上限单个 25MB/总计 50MB；Bob 8.45MB 33 块真实发送成功，见 0.3.3/0.3.5）。
3. 复杂 presentation/widget 交互（部分完成，见 0.3.4/0.3.6）：通用选项、`subtitle`/兜底标题、外部 `link`、卡片内链接列表（`links[]`）与复杂卡片降级提示（`complex` + 打开官方网页）已支持；专用交互协议（experience/widget_element、地图、购物、日程等）仍未完整复刻。
4. ~~审批入口~~（2026-12-17 完成：列顶审批条「打开官方网页处理」→ 账号独立官方窗口人工处理，不自动审批；见 0.3.4）。
5. ~~旁聊/多会话~~（2026-12-17 完成主聊天+旁聊列表/切换/新建/按会话收发；2026-12-18 补齐重命名/置顶/归档/删除管理并真实验证；见 0.3.4/0.3.6）。
6. ~~首次身份绑定确认 UI~~（2026-12-17 完成：确认条 + `lightweight-identities.json` 基线 + 身份变化隔离；见 0.3.4）。
7. ~~服务端未读~~（2026-12-17 完成并 P2 真实调用验证：`chat.unread_count` 真实只读、`chat.mark_seen` 真实未读 1→0，并接入可见已读与提醒；见 0.3.4/0.3.5）。
8. 设备/推送（已评估，见 0.3.5）：`node_id` 已持久化用于归属核对；站点 `node.register` 是设备管理节点，无 Web Push 订阅；Panel 不自动注册设备，推送未实现（保持不做）。
9. 协议风险：confidential / RV challenge 信封明确报错并停止自动重试（见 0.3.4）；仍不支持该握手，需跟踪站点升级并评估支持/降级。
10. ~~真实异常与稳定性~~（2026-12-17 P2 完成：连接断开/重连 8.6s 历史一致、半条回复强退重启补齐、多设备真实接收/归属、冷唤醒 12.5–13.4s；物理断网与 2 小时长测未做，见 0.3.5）。
11. 长测：23.4 分钟 4 账号真实只读观察已完成（按用户要求以当前时间为准停止，不再做长测；结果见 P2 报告 §5）。
12. ~~文档/发布~~（已同步：README/交接/P2 报告记录当前状态与 M1 试用反馈修复；代码已 push 到 GitHub `main` `1c2fbad`；0.4.0 dmg/zip 已本地构建；**tag/Release/R2/landing 部署/正式 App 覆盖仍按用户指示暂缓**，等用户确认发布或反馈后再执行，见 0.5）。
13. ~~可选测试补充~~（2026-12-17 新增 `tests/p3.cjs`、`tests/p3-unconnected.cjs`，覆盖未连接页、选项点击、生成物预览/下载/复制/灯箱、审批条入口；Markdown 复制已有 p1 覆盖）。

**B. Muse Bridge（仓库 `~/project/muse-bridge`；本轮已完成轻量网关改造，见其文档）**
- 已完成：从 Playwright DOM 投递/读取升级为轻量网关（HTTP API + Noise WebSocket + protobuf，移植 Panel 协议）；cookie 缓存 `profiles/<id>/bridge-cookies.json`（0600，缺失/401 时从 Chrome profile 提取）；`read` 走 `/chat/history`（ISO 时间、`limit/all/after`，最多 20 页/600 条）；`send` 走提交前基线→单次 `/chat/stream`→历史读回核对（`ack_timeout`/`readback_miss`/`readback_error`/`stream_rejected`/`pre_click`）；`login`/`check`/`status` 适配；mock 改为本地 Noise 网关；m1/M4 单元 40 + 集成 30 全过；M4 真实只读 `check`/`read`（Bob）通过。提交 `7b44445`/`26a85a1`/`f65f04a`，文档 `README/架构/部署/维护手册/错误码表/CLI样例/待办/交接/错题本` 已同步。
- 待做（接手见该仓文档）：真实多轮 3 轮发送验收与真实 taskId 流程（需用户逐条/批次授权）；其余账号首次 `check`/`login` 与失败场景复验；>600 条历史游标、真实 4xx/5xx 与 ack/readback 边界、复杂 presentation 降级、附件/多模态（Bridge 范围仅文本）；旧 DOM 模块/旧签名模块与测试归档清理；指挥官看守/补发与执行者规则不在该仓库。

**C. 移动端（最后做）**
范围/目标端/仓库尚未定义；等 Bridge 改造完成后再明确移动端需求与拆分。

### 0.5 本地提交清单（`main`；P2 后已推送到 GitHub `origin/main`，tag/Release/R2 待大文件上传恢复后执行）
- 可靠性返工：`06ba985`（7 项返工+模拟网关/9 项测试）；`90d8d96`（评审勾选文档）；`d18303b`（allowWake/内存脚本）；`b90e34f`（只读/模拟基线文档）。
- 真实验收/内存：`149aed7`（M1 唤醒只读 7/8 PASS）；`370ce85`（测试统一 M4 约定）；`c4fff3d`（M1 A–E 初步）；`2bbd939`（M4 部署记录）；`5d8b2a8`（M4 7/8 只读 PASS + M4 A–E 真实结果及原始数据）；`1051c31`（M4 验收结束）。
- P1/UI：`8e28ccc`（P1 体验+界面改版）；`e14bce7`（加号附件/隐藏归属/气泡灰）；`16a0f09`（发送/生成用户状态动效）；`78d5488`（轻量列额度自动刷新）；`bae9fb5`（状态总览移除/顶部搜索/在线圆点）；`f0f4edb`（固定轻量模式+设置精简）；`711d5af`（新账号登录窗口/菜单设置加宽/移除固定页面）；`1f332f3`（登录自动检测/重置日期只读）；`aff9b97`（设置内存列表/右键复制引用/重置统一时间）。
- 文档提交：`00fa2b3`、`59174a0`、`d0044aa`、`1fca2b3`、`ee4737c`、`0b76c54`、`7782995`、`af956a9`、`78a5884` 等（对应上述功能的交接/说明更新）。
- 本轮新增：`6db2d40`（生成物真实预览/下载：`media.ts`、`/fs/raw`、IPC、聊天列预览/下载、66 项测试、真实只读 `RESOURCE REAL PASS`）；`9e41620`（大附件 `/fs/write` 分块上传 + `file_ref`）；`d258db4`（真实选项 widget 提取）；`22729dd`（首次身份绑定确认、审批独立官方窗口、RV challenge 处理、服务端未读、多会话/旁聊、卡片链接、README 与 p3 测试）；`42301c8`（P2 真实验收与版本 0.4.0）；`e2db104`（P2 持续观察结果与验收报告）；`aa37fb6`（旁聊管理 + 卡片链接列表/复杂降级）；`59f032e`（登录窗口自动关闭 + `chat.retry` 强制重绑 + 网关错误提示 + `login-window.cjs`）；`44ed681`（身份确认显示账号名/`/identity` 名称 + 会话菜单打开即刷新旁聊/失败重试）；`c82e97a`/`3cba8e4`（`/fs/raw` 按账号串行队列与真实错误保留、文案统一「网关」、`N 未读` 徽标、组名右键遮罩、每次重试前重复唤醒、82 项测试）；`1c2fbad`（M1 三账号复核与文档）；`b79b7f8`（订阅长连接 20 秒静默失效修复 + 多轮显示机制文档/§0.3.10）；以上均已推送到 `origin/main`。**未执行**：tag v0.4.0 创建/推送、`landing/release.mjs`（dmg/zip 上传 R2 与 GitHub Release）、landing 部署、M4 `/Applications/Muse Panel.app` 与 M1 正式 App 覆盖更新——按用户指示暂缓；M1 仅 `/Applications/Muse Panel 试用.app` 使用最新构建。

### 0.6 下一步（跨 session 计划）

**当前优先项**　先完成 §0.3.11 内存专项的 P0 定位和基线记录。下列历史计划中的试用包版本以 §0.1 为准。

1. **等用户反馈 M1 试用包复测结果**：`/Applications/Muse Panel 试用.app`（`1c2fbad`）上 yezhu/Allen/Bob 点「加载」是否可连上；若仍失败，继续排查 M1 对 `hatch.metaaivm.com` 的出口/代理/VM 唤醒（Panel 侧触发文案与重试已就绪）。
2. **发布/正式 App 更新**：若用户确认可发布，再执行 tag `v0.4.0`、`node landing/release.mjs`（dmg/zip 上传 R2、GitHub Release、landing 更新）并更新 M4/M1 正式 App；否则保持暂缓。
3. **Muse Bridge**：轻量网关改造已完成（`~/project/muse-bridge`，提交 `f65f04a`，文档已同步），下一步需用户授权后做真实多轮 3 轮/真实 taskId 验收；其余可选项见该仓 `待办.md`。
4. **移动端改造（已启动，2026-12-18）**：Phase 1 原生轻量聊天链路完成（`ios/MusePanel/Lightweight/`，编译+Mock 协议握手/历史/发送通过，已安装到 iPhone 待解锁验收），详见 `docs/MusePanel移动端改造交接.md`。
5. Panel 侧如有反馈/验收问题再回改；如需 M4 真机测试，按 0.2 备份/恢复正式配置并只在 M4 执行。

---

## 进展快照（历史记录，session 1 起；部分已被 0 节用户新要求取代）

## 进展快照（2026-12-17 更新）

**一句话**：聊天列已全部改为轻量通道（主进程直连 Muse 私有网关，不加载任何账号网页），P0/P1/P2 主体功能完成、本地测试全绿；真实账号（Bob）完成历史读回、发送、流式回复、重载核对。用户决定放弃「完整网页聊天模式」，相关网页兼容通道已删除。**下一步是真实验收 + 内存/资源对照实验 + 稳定性与功能补齐**。

**测试机器约定（2026-12-17 用户指定）**：后续这类测试和验证（真实账号只读/发送验收、内存/性能对照、Electron/预览验收、长时间稳定性观察等）**全部在 M4 那台机器上执行，不在 M1 执行**。M1 上已完成的结果保留为初步参考；后续在 M4 重跑/补齐并以此为准。M4 执行前需先备份正式数据目录、准备本地预览构建与账号登录态，结束后恢复并校验配置。

**相关文档**：[轻量通道逆向记录](./MusePanel轻量通道逆向记录.md)（协议细节与真实验证）｜[轻量通信能力矩阵](./MusePanel轻量通信能力矩阵.md)｜[P1/P2 与真实账号验证记录](./MusePanel轻量聊天P1P2与真实账号验证记录.md)｜[P0-B 开发记录](./MusePanel轻量聊天P0-B开发记录.md)｜[真实只读预检与内存基线记录](./MusePanel真实只读与内存基线记录.md)（2026-12-17 后续推进）

**本地提交（main，未推送）**：`397367c` P0-A 协议抽象/状态机 → `cead9e2` P0-B 单列接入/模拟通道/配置开关 → `d46cf50` P1 翻页、分组提醒、整组切换、8 账号切组回归 → `538b465` P2 总览/搜索/附件提示 + Bob 网页兼容实测（通道后续已删）→ `9d605e4` 按决定移除网页兼容通道 → `f711c41` 逆向网关并接入真实轻量通道。

### 已完成（可勾选）

- [x] **P0-A 协议抽象与状态机**：统一事件模型、`ChatTransport` 接口、`ChatSession`（epoch/seq/gap、同 ID 追加/替换、历史核对含锚点、归属判定、发送状态机含 `unknown` 不自动重发、30 条有界缓存）、60ms 批量刷新；模拟适配器与 16 项单测。
- [x] **P0-A 能力矩阵与来源说明**：`docs/MusePanel轻量通信能力矩阵.md`（含使用限制、证据状态、缺口、降级方式与真实验证清单）。
- [x] **P0-B 单列轻量聊天接入（可关闭）**：配置 `account.viewMode` + `rules.lightChat = { enabled, channel: 'none' | 'lightweight' | 'simulated' }`（旧配置/旧 `simulate` 字段迁移，旧账号/分组/排序/休眠/固定/额度保持）；主进程 `ChatManager`（账号串行、代次、历史核对、进行中保留/空闲暂停、清理、脱敏日志）；受限 IPC（snapshot/subscribe/send/sync/verify/older/search）；`ChatColumn`（流式、终态、工具/审批/子任务独立显示、归属未确定标记、本地发送状态与核对/重发、草稿按账号隔离、上翻不跟随 + 新消息计数、模拟演练横幅）；`usePages` 不把聊天列交给网页挂载调度；切组/空闲释放连接，恢复时重新绑定并核对历史。
- [x] **P1**：向上按需加载历史（每页 30、去重、保持位置）；分组提醒（未读、等待审批、进行中，仅依据快照、不含正文）；组右键整组切换（带草稿/上传/生成中/待审批/未确认发送的账号默认跳过并逐条说明原因）；8 账号 2 组切组 20 次零账号网页回归（`tests/chat8.cjs`）。
- [x] **P2**：侧栏「状态总览」（按分组列出方式、聊天/网页状态、等待审批、未读、投递未知、额度与更新时间，可跳转）；侧栏「跨组搜索」（主进程搜索已连接列的实时窗口 + 向上翻页缓存，高亮片段，点击跳转，不为搜索加载网页）；附件/卡片提示（`hasAttachment` 只提示不渲染）。
- [x] **轻量列额度自动刷新（2026-12-17）**：`refreshStaleAccounts` 纳入轻量聊天账号；到间隔（M4 当前 60 分钟）后走主进程离屏窗口串行读「使用情况」，不再因无网页而跳过；单个约 6–20 秒，同一时间只跑 1 个，读完即关。手动 ↻ / 整组刷新仍立即生效。额度口径：周额度为站点 `monthlyUsage.usedPercent`（或文字/进度条）直接读取；列头“xxx 亿词元”是站点“额外使用额度（不过期）剩余”文案 `extraText`，不是固定总额度。
- [x] **设置内存列表/右键复制引用/重置文案（2026-12-17）**：设置-通用列出当前 App 各进程内存/CPU 与总占用；消息右键支持复制/引用；重置统一显示「今天/明天/后天/日期 HH:mm 重置」。
- [x] **登录检测自动化与重置日期只读（2026-12-17）**：未登录列自动动态检测并弹出独立登录窗（不再显示登录/重试双按钮）；列菜单登录入口仅在未登录时出现；重置日期改为只读显示（来自额度接口），仅重置时间可输入。
- [x] **新账号登录与设置窗口加宽（2026-12-17）**：新增账号自动弹出该账号 `persist:muse-<id>` 独立登录窗口（`account:openLogin`），列菜单/不可用占位也可打开；关闭登录窗后轻量列自动 sync 重连。移除无效的「固定页面」项；工作=在线收发、休眠=断开连接。单列设置菜单加宽到 310px，全局设置窗口 880×600。
- [x] **固定轻量聊天模式与设置精简（2026-12-17）**：删除左上角标题；收拢侧栏悬停仅变色+出现箭头（无动效）；设置通用只保留「定时刷新额度」（删除内存模式/后台保留页面/内存预算/轻量开关/轻量通道）；账号固定为轻量聊天，移除列/分组菜单的完整网页切换与旧的网页聊天模式。
- [x] **UI 精简（2026-12-17）**：删除左下角「状态总览」入口；「跨组搜索」移到分组最上方并改为输入框内嵌搜索按钮；聊天列内移除“在线/本轮回复结束/同步历史”状态条，在线状态改为账号名称右侧圆点（绿=在线，红=不在线）。
- [x] **P1 体验补齐与聊天界面改版（2026-12-17，`8e28ccc`；后续修正 `e14bce7`）**：用户视角发送状态（发送中→短时「已发送」）、AI 思考/生成三点动态动效，移除「工具运行中」技术文案；加号改为本列附件选择（不切换完整网页）；附件经 `/chat/stream` items（image/file base64）发送，当前限制单个 ≤8MB、最多 5 个、总计 ≤20MB；隐藏「归属未确定」显示并补充 turnId 归属匹配；助手气泡底色对齐原网页取样色 `#e6e7e9`。聊天列借鉴原网页风格（暖白底、圆角气泡、时间分隔、代码块/行内格式、胶囊输入框 + 圆形发送/停止按钮）；停止生成（`chat.cancel` + `/chat/cancel`）；`/api/ping` 心跳保活；审批列顶提示条/打开完整网页与后台通知去重（不含正文）；草稿 localStorage 持久化（不写 config.json）；`node_id` 按账号持久化（userData `lightweight-devices.json` 0600）；附件/卡片元数据轻量卡片（点击去完整网页）。M4 验证：`node --test` 54/54，`tests/p1.cjs`、`chat.cjs`、`chat8.cjs`、`p2.cjs` 全部 PASS。
- [x] **真实轻量通道（逆向私有网关）**：`src/main/chat/lightweight/`（`proto.ts`/`noise.ts`/`gateway.ts`/`transport.ts`）；`/api/session` + `/api/hatch/token` 取凭据 → `wss://hatch.metaaivm.com/v1/noise` Noise_XX_25519_AESGCM_SHA256 握手（standard 路径）→ protobuf 帧 + HTTP-over-Noise；`chat.history` / `chat.subscribe`（NDJSON 记录）/ `chat.stream`（返回 `message_id`，事件 `message.user`、`delta.message_start/text_append/message_done`、`delta.tool_start/done`、`approvals.snapshot`）；断线重连 + 重取历史；VM 休眠时 `vm/wake` 重试；发送 25s 无确认标「投递未知」，绝不自动重发。默认 `channel = lightweight`。
- [x] **真实账号验证（Bob / `amv943pa1`，用户授权）**：轻量通道下完成历史读回（27 条）、真实发送 → `send.verified`（用户消息 ID）→ 订阅流式 `收到` → `delta.message_done` → 「本轮回复结束」；暂停重绑（epoch 2）读回一致，`LIGHTWEIGHT REAL PASS`。详见逆向记录。
- [x] **测试与回归**：`npm run typecheck`、`npm run build`、`node --test` 40/40（`pagePolicy`/`chatSession`/`chatConfig`/`chatManager`/`lightweightProto`）、`electron tests/pages.cjs`、`tests/chat.cjs`、`tests/chat8.cjs`、`tests/p2.cjs` 全 PASS（本地隔离数据目录与假页面；不触正式配置）。
- [x] **关闭功能可回退**：设置关闭「轻量聊天」或把轻量通道设为关闭后所有账号回到原网页路径，账号/登录分区/配置不变；测试覆盖。

### 未完成 / 待做（历史记录；部分已由 0 节当前状态取代）

- [x] **用户本地预览验收**：已在 M4 预览版 `~/project/muse-panel-preview` 打开并登录使用；**2026-12-17 用户确认 M4 验收可以结束，不再补登最后一个账号**（本轮所有改动均未推送、未覆盖正式 App）。
- [x] **真实多账号验证（M4 执行）**：M4 上 7/8 有效账号完成只读在线/历史/订阅/身份隔离验收（PASS）；Emma 仍 401，按用户 2026-12-17 决定**不再补登，验收到此结束**。
  - 进展见[真实只读预检与内存基线记录](./MusePanel真实只读与内存基线记录.md)：M1 上曾验证 7/8 在线与身份隔离；**迁移 M4 后在 M4 重跑真实只读 `READONLY REAL PASS`：7/8 账号（Emma 登录失效除外）在线、历史 26–30 条、订阅 ack 7/7、身份/消息无串号、零发送**。Emma 重登后补 8/8。
- [x] **M4 内存对照实验（已按用户决定结束验收）**（交接 §6）：按 A–E 五组、每组 ≥3 次，记录启动峰值、稳定 60 秒后连续 5 分钟中位数/峰值、空闲 CPU、首个可见文本耗时、切换延迟、网页数量与整棵进程树；另做 30 分钟持续观察；核对「B 相对 A 降低 ≥30%、争取稳定 ≤1 GiB」工程目标，未达给出占用分解与复测。
  - 进展（`d18303b`）：已完成隔离模拟初步基线（S0/S4/S8/S4MIX 各 3 次 + S8 60 秒切组冒烟，Footprint 稳定中位数 191/212/306/240 MiB，轻量聊天 0 个账号 WebView；离线 1000+1000 次发送缓存稳定）。
  - **M1 初步对照（仅参考，不再作为验收机器）**：旧版 4 真实网页 1421.4 MiB；新版 4 列真实轻量 340.6 MiB（降低 76.0%）；3 轻量 + 1 真实网页 744.6 MiB；8 账号两组（7 在线 + Admin 失效）562.9 MiB；E 组恢复/重连后约 444 MiB 未回落初始 338 MiB。
  - **M4 真实 A–E 对照（Mac mini M4 16GB，正式配置备份已恢复校验，`5d8b2a8`）**：旧版 `17f0162` 4 真实网页 **1310.9 MiB**；新版 4 列真实轻量 **218.5 MiB（降低 83.3%）**；3 轻量 + 1 真实网页 **498.4 MiB**；8 账号两组切组（7 在线 + Emma 失效）**358.5 MiB**、切组延迟中位数 51ms；E 组最小化/恢复/断网重连/关闭回退均可用，恢复/重连后回落到 ~217 MiB，关闭后 4 真实网页 1334.5 MiB。每组 3 次，缩短为 settle 12s + 采样 15s（非 60s+5min），未做 30 分钟/2 小时长测，详见[记录](./MusePanel真实只读与内存基线记录.md#7-m4-真实内存对照-ae2026-12-17)。
- [ ] **真实异常与稳定性**：真实断网/重连（含重连后历史核对不重不漏）、VM 冷唤醒体验与耗时（连接中/预热提示）、登录过期/401 处理与重新登录引导、半条回复后重启、多设备同时发消息的归属与时间线。
- [x] **停止生成**：聊天列圆形停止按钮接 `chat.cancel`（`8e28ccc`）；连接期间 `/api/ping` 心跳保活，断开/关闭自动清理。
- [x] **审批与通知增强**：`approvals.snapshot` 接入列顶审批条与可点击「打开完整网页」，后台通知按账号+工作项去重且不展示正文（`8e28ccc`）。
- [x] **附件/卡片预览**：从 `delta.presentation`、`resources`、`presentations` 提取元数据，轻量卡片展示（图片/文件/卡片）并可点击打开完整网页；无法解析时保留降级提示（`8e28ccc`）。
- [ ] **旁聊 / 多会话**：`session_id` 支持（当前只用主会话 `main`）；搜索覆盖更长历史/向上翻页缓存以外的范围说明或实现。
- [ ] **首次身份绑定确认 UI**：评审建议首次绑定由用户确认稳定账号/会话标识；目前以首次成功绑定为基线，尚无独立确认界面。
- [ ] **未读接入服务端**：`chat.mark_seen` / `chat.unread_count` 接入分组未读（当前未读由快照 + 已读锚点推导）。
- [x] **设备标识**：`node_id` 按账号持久化到 userData `lightweight-devices.json`（0600），重连/重启复用（`8e28ccc`）；服务端设备注册/推送影响仍待实测。
- [x] **草稿持久化**：按账号保存到渲染层 localStorage（`muse-panel.chat-drafts.v1`），重载界面/重启保留，不写入 config.json（`8e28ccc`）。
- [ ] **风险跟踪**：若站点下发 confidential / RV challenge 信封（需 recovery key 证明），当前明确报错 `GATEWAY_RV_CHALLENGE_UNSUPPORTED`；需跟踪站点升级并评估支持或降级方案。
- [ ] **验收报告与收尾**：四列验收报告（真实环境）、文档与测试记录定稿；**Panel 验收后再由用户决定是否/何时启动 Muse Bridge 改造**（本阶段未动 Bridge）。

## 本轮代码评审与返工清单（历史：06ba985 返工记录；实现细节以 0 节为准）

2026-12-17 · 评审基线 `5e8bcf7`，轻量通信实现 `f711c41`。以下为评审意见，未勾选项尚待开发者修复和验证。此节更新原快照中的下一步顺序，保留上方已完成事项和待办供追溯。

**结论**　继续沿用 Electron、React、TypeScript 及 ChatManager / ChatSession / ChatTransport 分层。保留独立账号分区、可关闭的轻量聊天、官方网页登录与审批入口、投递未知时禁止自动重发的行为。暂缓新增功能。优先证明多账号流式收发可靠、断线可以补齐、长期内存有界。

**证据范围**　评审者复跑了 `npm run typecheck` 和 `node --test tests/*.test.mjs`，类型检查通过，单测 40/40 通过。Bob 单账号结果来自开发者记录，评审者未复发真实消息。现有 [管理器测试](../tests/chatManager.test.mjs) 中标为真实轻量通道的用例注入了 MockChatTransport，[协议单测](../tests/lightweightProto.test.mjs) 主要覆盖底层编解码。请补测生产适配器实际处理事件的路径。以下除独立解码实验外均为源码审查发现的风险，尚未在真实多账号环境复现。

**返工完成记录（2026-12-17，提交 `06ba985`）**　7 项已在离线/模拟网关路径修复并补测：
- 生产 `LightweightChatTransport` 可通过 `options.createGateway` / `identityProvider` 注入模拟网关；新增 [lightweightMockGateway.mjs](../tests/lightweightMockGateway.mjs)（只模拟传输边界）与 [lightweightTransport.test.mjs](../tests/lightweightTransport.test.mjs)（9 项，覆盖下图 P0/P1 验收场景）。
- 复跑证据：`npm run typecheck` 通过；`npm run build` 通过；`node --test tests/*.test.mjs` **50/50**（原 40 + 新 9 + 协议补测 1）；`node_modules/.bin/electron tests/chat.cjs`、`tests/chat8.cjs`、`tests/p2.cjs`、`tests/pages.cjs` 均 PASS（隔离数据目录，模拟通道）。
- **仍未做**：真实多账号（四列/八账号）复验、真实 M1 内存对照与 2 小时长期运行；本轮只完成可靠性返工与模拟回归，未发送任何真实消息、未推送、未部署。

### P0　真实多账号验收前优先解决

- [x] **1. 隔离每条流的 UTF-8 解码状态。** [proto.ts 第 6 行](../src/main/chat/lightweight/proto.ts#L6) 导出了共享解码器，[transport.ts 第 268 行](../src/main/chat/lightweight/transport.ts#L268) 用它做流式解码，普通响应也复用同一实例。独立实验中，先输入「你」的前两个字节，再输入另一条流的「好」，最后输入「你」的剩余字节，出现了替换字符。请为每个订阅流独立创建解码器和行缓冲，断开、重连及解绑时重置，普通响应单独解码。**验收**　8 路中文、Emoji、换行和 JSON 交错分块，中间插入普通响应和单路断线。逐路结果应与完整原文一致，无乱码、漏行或跨账号污染。
  **完成（`06ba985`）**：`proto.ts` 移除共享可变 `td`；每个 State 独立 `TextDecoder` + 行缓冲，断线/重连/解绑重置；`gateway.ts` 响应按完整字节独立解码。测试：`lightweightTransport.test.mjs`「#1 八路中文/Emoji/JSON 交错分块…」与 `lightweightProto.test.mjs`「普通响应/字段解码不受流式状态影响」通过。限制：真实八账号未复跑。

- [x] **2. 让历史核对真正修复中断的回复。** [transport.ts 第 596–622 行](../src/main/chat/lightweight/transport.ts#L596) 命中旧记录后继续返回本地正文及结束状态，可能丢掉服务器已补齐的后半段。还要检查 [session.ts 第 126–149 行](../src/main/chat/session.ts#L126) 的版本合并，重绑后局部计数可能重新开始。按稳定消息 ID 核对锚点本身，结合可信的版本、终态和请求期间收到的增量决定合并顺序。证据不足时保留待核对状态。**验收**　半条回复断网，重连后同 ID 完整历史能修复正文和终态。反向测试让旧历史晚于新增量到达，不能回退、重复或误删新消息。
  **完成（`06ba985`）**：`fetchHistory` 对已有记录按服务端 canonical/终态修复并递增单调 revision；请求期间有增量时只允许延长；`ChatSession.reconcile` 按稳定 ID/版本合并，整窗同步也保留本地更新/新增消息，同版本冲突保留本地并保持待核对。测试：「#2 断线后完整历史修复半条回复；迟到的旧历史不回退新增量」「#2 会话层版本合并…」通过。限制：上游历史无逐消息版本号，依赖消息 ID、canonical 文本/ready 与本地单调版本；真实断网重连待验。

- [x] **3. 分开处理消息结束、整轮结束和任务完成。** [transport.ts 第 439–440 行](../src/main/chat/lightweight/transport.ts#L439) 连续发出 message.end 和 turn.end，[第 502–516 行](../src/main/chat/lightweight/transport.ts#L502) 在非完成状态下也会进入结束处理。当前多处用消息 ID 代替轮次 ID。请统一检查流式事件、完整消息和历史恢复三条路径，结合可用的轮次关系、工具、审批和子任务判断。缺少可靠结束证据时显示「等待后续」或「待核对」。**验收**　同轮两条回复之间穿插工具、审批、子任务及中断，第一条气泡结束不提前结束整轮，子任务正文不混入主回复，任务完成仍以有效回执为准。
  **完成（`06ba985`）**：`message.end` 与 `turn.end` 分开；轮次优先取 `reply_to_message_id`/`turn_id`，工具、审批、子任务在途时只结束气泡；中断/失败只结束气泡并保留待核对；明确 `task.status` 完成且无在途时才结束整轮；子任务按事件角色独立保存不混入主回复。测试：「#3 消息结束/整轮结束/任务完成分开判断…」通过。限制：协议无独立 turn 结束事件，缺少工具/任务证据时显示「等待后续」；业务任务完成仍以有效回执为准。

- [x] **4. 核对真实登录身份与主会话。** [transport.ts 第 124–158 行](../src/main/chat/lightweight/transport.ts#L124) 返回的 userId 由本地 accountId 拼出，[manager.ts 第 200–207 行](../src/main/chat/manager.ts#L200) 建立会话时也未比对真实身份。首次绑定由用户确认稳定账号与会话标识，登录变更、重连和发送前核对当前绑定。身份不明或变化时暂停发送，隔离旧消息、草稿和迟到事件，提示用户核对。**验收**　在模拟环境中让 Bob 分区改登 Allen，验证旧列不能以新身份发送，旧会话数据不进入新账号。账号名和列标题不得作为唯一依据。
  **完成（`06ba985`）**：默认通过 `/api/auth/check` 取真实 `viewer_id`（拿不到即 `IDENTITY_UNKNOWN`/`LOGIN_REQUIRED`，不再用本地 accountId 拼 userId）；重绑比对已确认身份与主会话，发送前再次核对；身份变化/不明时拒绝提交、清空隔离旧会话并给出原因；subscribe ack/history/stream 的 `session_id` 变化会阻断。测试：「#4 登录身份/主会话核对…」通过（含 Bob→Allen、未知身份、conversation 变化）。限制：首次绑定尚无独立用户确认弹窗，当前以首次成功绑定作为确认基线；真实账号改登/多账号隔离待验。

- [x] **5. 防止同文消息被误认作本机回执。** [transport.ts 第 374–381 行](../src/main/chat/lightweight/transport.ts#L374) 在正式响应前可能按正文直接确认，[第 691–705 行](../src/main/chat/lightweight/transport.ts#L691) 历史核对也依赖正文与基线。正文相同只能标记候选，优先采用与本次提交有明确关系的服务端消息 ID。关联冲突或证据不足时保留未知，不自动再发。**验收**　本机和手机同时发送「好的，继续」，分别模拟订阅先到、响应先到、响应丢失和 ID 冲突，不能把另一设备的消息标成本机投递成功。切组、断线和重新打开后仍可核对未知项。
  **完成（`06ba985`）**：正文相同只写入候选，不确认；优先用 `/chat/stream` 返回的消息 ID 或事件显式 `node_id`/`client_message_id` 关联；同一设备多条未确认时用最小正文指纹消歧，仍不唯一或冲突则保留未知、不自动重发；未知项保留最小记录，切组/断线/重开后可由历史显式关联核对。测试：「#5 同文消息只记候选…」覆盖响应先到、订阅先到、响应丢失、ID 冲突、切组重开核对。限制：若服务端响应丢失且历史事件不带可关联的设备/客户端标识，则按设计保持未知；真实双设备并发待验。

### P1　内存与连接回收，和 P0 一起进入本轮回归

- [x] **6. 限制底层缓存，释放已确认发送的正文与基线。** [session.ts 第 112 行](../src/main/chat/session.ts#L112) 的 30 条窗口只覆盖会话层。[transport.ts 第 356 行](../src/main/chat/lightweight/transport.ts#L356) 和 [第 660 行](../src/main/chat/lightweight/transport.ts#L660) 所在路径会保留 pending、verified、recs、seqByMessage 及每次发送的历史 ID 集合。[manager.ts 第 417 行](../src/main/chat/manager.ts#L417) 的旧页也持续累加。请明确各缓存的条数或字节上限、淘汰条件与重新加载办法。已确认项及时释放大对象，未知项独立保留最小核对信息。**验收**　离线连续模拟 1000 次发送及反复翻页，记录各 Map 条目数、基线总大小、内存峰值和稳定值。达到上限后应趋稳，未确认消息仍可核对。
  **完成（`06ba985`）**：`transport.ts` 上限 `CACHE_LIMITS`：recs 200、seqByMessage 500、verified 200、unresolved 200、订阅行缓冲 1 MiB；已确认/未知发送即时释放正文与基线（未知仅留 sendId/deviceId/clientToken/createdAt/最小指纹）；`session.ts` 发送记录上限 120 且已确认清空正文；`manager.ts` older 分页上限 300，达到后停止继续加载。测试：「#6 1000 次发送与反复翻页…」「#6 会话层限制发送缓存…」通过，记录 Map 条目数/基线为 0 并验证最近未知项可核对。限制：本轮只在 Node 模拟中记录条目数，未做真实 M1 进程内存峰值/稳定值测量。

- [x] **7. 后台工作完成后再次判断是否释放连接。** [manager.ts 第 209–216 行](../src/main/chat/manager.ts#L209) 的事件回调更新快照，[第 261–282 行](../src/main/chat/manager.ts#L261) 在离开视口时遇到进行中任务会暂缓暂停。请在发送、回复、工具和审批结束后再次检查可见性与在途状态。检查 [主窗口关闭](../src/main/index.ts#L109) 后 macOS 进程仍运行的场景，以及 [重连逻辑](../src/main/chat/lightweight/transport.ts#L235) 中连接成功但历史读取失败时的旧连接清理。**验收**　切组时任务仍进行，完成后空闲连接按策略释放。反复断网、切组、关窗与重开 20 次，订阅、定时器、监听器和连接数量可回落，单账号只有一个有效订阅，旧连接迟到事件不进入新会话。
  **完成（`06ba985`）**：`ChatManager.maybePause` 在事件回调、发送/核对/同步/翻页后重查可见性与在途状态；`LightweightChatTransport` 重连替换前关闭旧连接，历史失败时释放新建连接/订阅再退避；主窗口 `closed` 调 `ChatManager.suspendAll()` 释放全部订阅/连接但保留会话与未知记录，窗口重开按需重绑。测试：「#7 后台完成后回收连接…」覆盖后台完成回收、重连历史失败清理、20 次切组/断线循环、关窗/重开，校验订阅/连接/监听/定时器回落且单账号仅 1 订阅。限制：真实 Electron 关窗/系统休眠/网络切换场景待实测。

### 建议执行顺序和交付证据

1. **离线复现和修复。** 让生产 LightweightChatTransport 可注入模拟网关，使用脱敏事件样本驱动实际的分块、订阅、历史、回执、断线处理逻辑。每项先补失败用例再修复。复跑 §6 的类型检查、构建、单测及隔离 Electron 回归。逐项在本节勾选，附提交号、测试名、结果及剩余限制。
2. **真实验收与 M1 内存对照。** 先单账号，再四列，最后八账号两组。沿用 §6 的 A–E 对照和授权范围。注意 [gateway.ts 第 119–132 行](../src/main/chat/lightweight/gateway.ts#L119) 连接失败可能请求唤醒 VM，所谓只读检查应禁用主动唤醒并记录是否产生副作用。未经确认不发送真实消息。分开报告在线、历史读回、实际发送和跨设备监听，不能以连通代替全部验收。
3. **长期运行。** 在 §6 的 30 分钟观察之外，建议追加 2 小时持续测试，条件允许时延长到 24 小时。记录进程树物理内存、RSS、CPU、账号网页数、连接数、缓存大小和恢复情况。原四列相对降幅 ≥30%、稳定 ≤1 GiB 的工程目标保持不变。下表仅用于探索优化空间，不作为已测结论或新增硬性门槛。

| M1 场景 | 建议挑战目标 |
|---|---:|
| 无账号连接 | ≤250 MiB |
| 单轻量账号 | ≤350 MiB |
| 四个轻量账号 | ≤500 MiB |
| 八个轻量账号 | ≤700 MiB |
| 七个轻量账号加一个完整网页 | ≤1 GiB |

4. **再补体验功能。** 根据实测结果安排停止生成、登录失效提示、审批通知、草稿持久化、附件及旁聊。保留功能开关和官方网页回退入口。对未验证的协议变化明确降级，避免静默失败。
5. **提交 Panel 验收报告后停止。** 将本轮修复、未解决风险、真实测量数据、可回退版本和复测步骤交给用户。用户确认 Panel 验收并决定启动下一期前，不改 Muse Bridge，不部署、不推送。

---

## 先读这一页

**本期只迭代 Muse Panel。** 用户希望同时看到多个账号的对话，能在任一列直接输入、接收流式回复、识别等待审批与执行状态，同时尽量减少常驻的完整 Muse 网页。保留完整网页供登录、核对、审批和特殊操作使用。

**第一项开发任务是验证单账号轻量收发。** 先证明关闭该账号的网页后，仍能可靠识别账号与主会话、读取历史、接收新消息、发送一次并核对回复归属。验证通过再扩大到四列和八账号。先做高风险的通信验证可以避免界面做完后发现仍需每列常驻一个网页。

**Muse Bridge 整体延后。** 本期不修改其仓库、CLI、Token、数据库、SSH 入口、M4 部署或运行状态。Panel 可独立运行，不依赖 Bridge 在线。Panel 验收后再单独评审 Bridge 的改造范围。另一工作区里的初版执行桥架构稿已被 Bridge v2 取代。

### 用户希望看到的结果

1. 打开当前四列分组，每列能同时显示自己的聊天记录、当前状态、额度及更新时间。常规轻量聊天不创建账号 WebView。
2. 在 Bob 列发送一条消息，文字逐步出现在该列。Bob 调用工具时显示进度，其他列继续可用。切换分组再返回，回复不重不漏。
3. Carol 需要审批时，列头及分组给出提示。用户点「打开完整网页」处理，其他列无需切换。回到轻量聊天后核对最新记录。
4. 如果某账号无法使用轻量通信，明确显示原因和最后同步时间，可单独切回完整网页。其他账号不受影响。发送结果未知时不得自动再发。

## 1. 开发基线与问题定位

仓库位于 `~/project/muse-panel`。交接时 HEAD 为 `a42bce9`（0.3.7），当前工作区另有尚未提交的内存优化代码与测试。先检查 `git status --short`、`git diff` 及未跟踪文件，保留现有改动。若开发者使用另一份克隆，先核对下表文件是否齐全。仅检出 0.3.7 会缺少部分代码。

| 现有入口 | 需要保留或调整的逻辑 |
|---|---|
| [App.tsx](../src/renderer/src/App.tsx) | 账号、分组、拖拽、额度刷新、配置更新。保留稳定的列顺序 |
| [AccountColumn.tsx](../src/renderer/src/components/AccountColumn.tsx) | 列头、视口观察、网页创建与销毁。新增轻量聊天视图，按账号选择内容 |
| [pagePolicy.ts](../src/renderer/src/pagePolicy.ts) / [usePages.ts](../src/renderer/src/usePages.ts) | 当前组、视口、固定、休眠、最小化、内存预算。仅把需要完整网页的账号交给挂载调度 |
| [webviewRegistry.ts](../src/renderer/src/webviewRegistry.ts) / [muse.ts](../src/preload/muse.ts) | 网页状态、草稿保护及输入逻辑。现有“输入清空或消息数增加”只作为初步观察 |
| [主进程](../src/main/index.ts) / [面板预加载](../src/preload/panel.ts) | 登录分区、沙箱、进程统计、IPC。通信与账号互斥放主进程 |
| [额度读取](../src/main/usage.ts) | 沿用现有临时页面串行队列。轻量模式下不能由定时额度刷新重新打开一批网页 |
| [类型](../src/shared/types.ts) / [配置](../src/main/config.ts) | 保留旧配置及迁移逻辑。每个账号的展示方式独立于全局内存策略 |

### 为什么要改变页面结构

前次 M1 现场记录中，窗口约 2202 × 1266，8 个账号分两组，每组 4 个。开启极致省内存且后台不保留时，四个可见网页仍全部运行。四个较大渲染进程合计约 650 MiB，GPU 进程在多次采样中约 530～780 MiB，整棵进程树的 macOS 内存采样约 1.35～1.6 GiB，RSS 合计约 2 GiB。不同口径不可直接比较。这些是历史观察，开发时须复测。

现有 `memoryMode = 3` 的「轻量面板」只自动激活一列完整网页，其余列显示摘要。新功能称为「轻量聊天」，要求多列都能收发。保留旧枚举 0～3、后台数量 `-1` 不保留和 `0` 不限的含义。建议为账号新增可选 `viewMode: 'web' | 'chat'`，缺省为 web，首轮以明确选择的账号试用。手动休眠优先于模式和固定选择。原有「固定页面」只对网页生效，避免后台暗中加载轻量列。

## 2. 参考实现及采用边界

参考 [multi-agent-account-manager](https://github.com/ldjx7/multi-agent-account-manager/tree/d3a228e48df5a73e6274c9a98c4aeef9b08cff88) 的固定快照。该仓库使用 Tauri 和 Rust，目前只做过静态阅读，未验证其在用户账号上的兼容性、速度或内存占用。优先复用设计，保留 Electron、React、TypeScript 和现有登录分区。

| 参考源码 | 借鉴点 | Panel 的落地要求 |
|---|---|---|
| [账号视图切换](https://github.com/ldjx7/multi-agent-account-manager/blob/d3a228e48df5a73e6274c9a98c4aeef9b08cff88/src/main.ts#L5484) | 单账号切换轻量和网页 | 同一组内混排，保留原有菜单、列宽及拖动 |
| [Muse 流式事件处理](https://github.com/ldjx7/multi-agent-account-manager/blob/d3a228e48df5a73e6274c9a98c4aeef9b08cff88/src-tauri/src/protocol_muse.rs#L4132) | 文本追加、消息结束、工具和子任务事件、批量更新 | 对外统一输出可验证的消息状态，不把内部子任务文本拼到主回复 |
| [尚有工作判断](https://github.com/ldjx7/multi-agent-account-manager/blob/d3a228e48df5a73e6274c9a98c4aeef9b08cff88/src-tauri/src/protocol_muse.rs#L2505) | 单条文字结束时工具可能仍在运行 | 一条消息、一轮对话和业务任务分别建模 |
| [历史轮次归属与恢复](https://github.com/ldjx7/multi-agent-account-manager/blob/d3a228e48df5a73e6274c9a98c4aeef9b08cff88/src-tauri/src/protocol_muse.rs#L3689) | 按发送消息、父消息和执行关系核对 | 不能把会话最新回复直接归给本机最后一次发送 |
| [账号锁和在途记录](https://github.com/ldjx7/multi-agent-account-manager/blob/d3a228e48df5a73e6274c9a98c4aeef9b08cff88/src-tauri/src/session_manager/mod.rs#L1241) / [群聊提交状态](https://github.com/ldjx7/multi-agent-account-manager/blob/d3a228e48df5a73e6274c9a98c4aeef9b08cff88/src-tauri/src/session_manager/group_execution.rs#L679) | 同账号互斥、发送不确定时限制回退 | 切换视图、断流或重启不得触发隐式补发 |

同机 `~/project/tools/muse2api/engine.py` 可参考页面初始化、连接提示及回复稳定性判断。仅用于完整网页兼容路径。不要照搬自动切号、重置会话、自动审批、导出登录凭据及后台常驻轮询。第三方项目的私有协议实现只能作为可行性线索，不能预设为官方支持。若引入代码或二进制，先记录依赖、来源、版本和许可证处理，参照[上游许可证](https://github.com/ldjx7/multi-agent-account-manager/blob/d3a228e48df5a73e6274c9a98c4aeef9b08cff88/LICENSE)。

## 3. 先验证轻量通信是否成立

### P0-A　用一个账号做可行性验证

先用本地模拟适配器验证状态机。并行准备一张通信能力表，每项记录接口来源、使用许可、登录依赖、已验证证据及缺口。优先使用平台提供或明确允许的接口。不要读取其他应用的凭据、导出 Cookie、绕过登录验证或平台限制。真实账号发消息前必须获得用户对目标和测试内容的明确授权。

| 验证项 | 通过证据 |
|---|---|
| 身份与隔离 | 能确认稳定的当前用户 ID 和主会话 ID。切换账号不会共用消息、草稿、缓存或连接 |
| 独立运行 | 释放账号网页后能读回历史、接收新消息，重启后仍能恢复登录或明确提示重新验证 |
| 实际收发 | 一条授权测试消息仅发一次，能在官方网页读回完全一致的内容，包含中文、换行和代码块 |
| 流式能力 | 记录首个可见文本、同 ID 追加或修订、最终完整文本及结束依据。确认能否只读订阅来自另一设备的新消息 |
| 异常 | 断网恢复、登录过期、会话改变、部分输出后断线均可解释，无重复提交 |
| 资源 | 记录无账号网页时的进程树、内存和空闲 CPU，检查有没有隐藏的常驻账号浏览器或额外服务 |

**决策点**。只有在身份、权限、收发和资源验证通过后，才能把该通道标为可用。只有发送时能收到回复的通道，不能宣称能实时监听另一设备的消息。按能力降级为手动同步并显示更新时间。若暂时没有可用的独立通信方式，先交付模拟验证、网页兼容增强及缺口报告，保留旧面板。不得用隐藏的四个网页冒充轻量聊天，也不得将模拟页结果作为真实验收。

### P0-B　接入一列真实聊天

建议分层如下，文件名可随项目调整。

```text
AccountColumn → ChatColumn / WebviewHolder
       ↕ 仅传递必要的普通数据
preload/panel.ts → 类型明确的 IPC
       ↕
主进程 AccountSessionManager
       ├── 账号身份、会话代次、写锁、发送记录
       ├── ChatTransport → 可用的轻量通信适配器 / 模拟适配器
       ├── WebView → 现有网页能力，供用户显式打开
       └── 消息合并、历史核对、断线恢复、资源清理
```

- 以 `accountId + conversationId` 隔离消息，以 `accountId` 串行处理发送和视图切换。不同账号可并发，避免某个长任务阻塞全部列。每次重新绑定或重连递增会话代次，旧连接的迟到事件必须丢弃。
- 通过受限 IPC 提供读取历史、订阅或取消订阅、发送、核对结果、切换视图。主进程核对来源窗口和账号绑定，网页内容不得直接调用管理接口。渲染层不持有登录凭据，不开放执行任意脚本的接口。
- 建议保持原有沙箱与上下文隔离。消息渲染禁用原始 HTML，代码块按文本处理。拒绝不受信任的链接协议。默认日志只记脱敏标识、耗时、事件类型和错误码，不记录正文、凭据或页面快照。
- 先用有界内存缓存。每列首次展示最近 30 条，向上按需加载，长列表虚拟化。草稿按账号及会话隔离，切组不丢失。发送未核验前保留可恢复的输入副本。不要把整段聊天记录写进现有 config.json。

## 4. 流式对话的实现契约

以下是 Panel 内部事件建议，不要求上游使用相同字段。连接级事件只需标明账号、会话、代次和本地序号。消息级事件增加消息 ID、版本和轮次关联。区分本地临时 ID 与服务端稳定 ID，切换时合并同一条消息。

```json
{"event":"text.append","accountId":"a1","conversationId":"main","epoch":3,"seq":42,"turnId":"t7","messageId":"m8","revision":2,"text":"第二段"}
```

| 事件 | 客户端行为 |
|---|---|
| `connection.changed` | 显示连接中、在线、离线、需重新登录或未知，和执行状态分别展示 |
| `send.observed` / `send.verified` / `send.unknown` | 区分本地已显示、已取得可靠投递证据、提交结果不确定 |
| `message.start` / `text.append` / `text.replace` | 创建消息、追加增量、替换当前完整文本。上游若提供累计快照，先比对前缀，不可把快照直接当增量拼接 |
| `tool.changed` / `approval.required` | 有可靠事件才显示运行、等待审批等状态。引导用户前往完整网页处理，不能自动批准 |
| `message.end` / `turn.end` | 结束当前气泡或整轮交互。工具、审批或子任务仍在进行时保留活动状态 |
| `history.synced` / `stream.interrupted` | 对齐历史或标明内容可能不完整，保留已收文本及恢复入口 |

### 必须处理的三类故障

**同一消息继续变化。** 第一次收到 m8 的「正在检查」，再次收到同 ID 的「正在检查第二个文件」。再次同步须包含上次锚点本身，核对版本或内容差异，不能只读取 m8 以后的消息。使用服务端可用的稳定标识和版本，缺失时读取重叠历史并显式处理不确定归属。DOM 数组下标不能跨重载作为稳定游标。流内序号只用于当前连接，不能假设重连后沿用。出现缺口、乱序或锚点消失时重新核对历史。

**多个来源同时发送。** 本机发 A，手机或 M4 又发 B，助手先后回复两者。优先按上游父消息、执行标识、发送消息 ID 关联。没有足够证据时按时间顺序显示为会话内容，并标记归属未确定。子任务进度独立展示，避免与主回复混排。流式文本合并后每 40～80 毫秒集中刷新一次界面，结束和错误立即刷新。慢消费者允许合并文本快照，不能丢失终态。

**提交后断线。** 发送前生成本地 sendId，记录目标和发送阶段。确认身份、主会话、原有草稿、上传和生成状态后，只提交一次。点击或提交后即使超时也先核对历史。网页输入框清空、出现本地气泡或暂时没有回复都不足以判断最终送达。已取得消息确认再进行必要的重读，避免过早刷新打断提交。结果不确定时只提供「核对历史」「打开网页」，手动重发要提示可能重复。仅对连接和只读同步采用有上限的退避重试。不同视图的切换不能触发第二次发送。

消息流关闭、数秒静默或工具停止均不能直接标为任务完成。未取得可验证任务回执时最多显示「本轮回复结束」。第一版不要求接入信箱或 Bridge。

## 5. 多列交互与资源策略

### P1　四列并排，再验证八账号

沿用分组栏、拖动排序、列头与额度布局。每列菜单增加「轻量聊天」「打开完整网页」「休眠」。不得用切换视图隐式清除登录态。批量切换先列出有草稿、上传、审批或发送未确认的账号，默认跳过并显示原因。

```text
分组      Allen · 输出中      Bob · 在线        Carol · 待审批       David · 离线
工作 2    额度 / 更新时间      额度 / 更新时间     额度 / 更新时间       上次同步时间
项目 1    聊天记录             聊天记录           完整网页             缓存消息
          流式回复             未读分隔线         用户处理审批         重新连接
          本列输入框           本列输入框                              暂停发送
```

- 可见列同时输出，输入焦点明确绑定账号。用户上翻历史时保持位置并显示新消息计数。在底部时才自动跟随输出。切组再返回恢复各自位置和草稿。
- 有进行中的发送或回复时，切组只卸载不需要的视图，保留必要的接收状态。不可见空闲列按需暂停订阅，恢复时先同步。休眠断开空闲连接并停止主动请求，若有未完成工作须先提示。禁止用定时重新加载完整网页维持在线。
- 完整网页继续使用原 `persist:muse-<id>` 分区。仅用户明确打开或维护登录时加载相应账号。切回轻量聊天前核对草稿、上传、审批和提交状态；不能安全关闭则保留原视图并解释原因。
- 状态提示和通知只根据可用证据显示。建议分组未读、等待审批提醒和应用后台通知去重。不要把聊天正文默认展示在系统通知中。
- 额度优先显示缓存和更新时间。若无独立的额度来源，仅复用已打开网页或按现有手动操作临时串行读取。峰值测试单列这类临时页面。
- 账号删除、退出登录和重新绑定时清理本账号订阅、监听器、消息及凭据引用，避免旧账号消息进入新会话。清除持久登录数据沿用原有用户确认流程。

### P2　后续增强

多账号状态总览、附件预览、跨组搜索、批量视图切换可逐步增加。首版附件或工具卡片无法完整渲染时提供「在网页查看」。群聊编排、自动派活、自动审批、代理管理、移动端改造和桌面框架重写均不纳入本期。

## 6. 测试、验收与回滚

先保留并运行已有检查。以下命令在项目根目录执行，Electron 测试依赖 macOS 图形环境，先核对测试使用独立数据目录和模拟页面。

```bash
npm run typecheck
npm run build
node --test tests/pagePolicy.test.mjs
node_modules/.bin/electron tests/pages.cjs
```

新增测试文件和运行命令随代码交付。默认使用隔离的 `MUSE_PANEL_USER_DATA` 和模拟数据。禁止测试覆盖正式配置或向真实账号自动发送。需要真实发送时先向用户说明目标、消息内容和次数，再按确认的范围测试。

| 用例 | 通过条件 |
|---|---|
| 旧配置升级、关闭新功能 | 原账号 ID、登录分区、分组、排序、休眠、网页固定和额度设置保持不变 |
| 四个轻量账号同时显示 | 无账号 WebView、隐藏账号窗口或替代浏览器常驻。逐个发送和接收可区分，四列连续输出不串号 |
| 同 ID 追加、整段改写、重复事件、乱序、重连 | 最终文本与同轮可信历史一致，不漏、不错拼、不重复 |
| A/B 两条交错、子任务插入、审批等待 | 有证据才关联，主回复不混入子任务，等待审批不显示完成 |
| 点击前失败、提交后断网、收到半条回复后退出重开 | 不隐式重发。投递状态可解释，恢复后有明确核对结果或保留未知 |
| 四列混排，切组、滚动、最小化、拖动和模式切换 | 页面数与选择一致，草稿、上传、滚动位置和其他列工作不受影响 |
| 账号过期、身份不符、无接口支持 | 停止该账号发送，提供网页核对入口；其他账号正常。用户可关闭试验功能 |
| 连续切组及轻量/网页往返 20 次 | 连接、监听器、网页和缓存数量可回落，无脱离账号的残留进程 |

### 内存对照实验

在同一台 M1、同一系统缩放、同一窗口大小、同一组账号与可比历史长度下进行。旧版基线使用本次迭代前含内存优化的构建，记录实际版本、提交及工作区差异。使用同一采样工具统计整棵进程树，包含外部辅助进程，单列主进程、UI、GPU、网页和通信模块。macOS 物理内存指标为主，RSS 工作集合计另列。不能把共享内存简单累加后与另一口径对比。

| 组别 | 场景 | 要回答的问题 |
|---|---|---|
| A | 原面板 4 个真实网页 | 当前机器的可复现基线是多少 |
| B | 新版 4 列轻量，0 个账号网页 | 同等可见列数量下是否降低常驻内存 |
| C | 3 列轻量 + 1 个完整网页 | 打开及关闭单网页的额外成本是多少 |
| D | 8 个账号分两组，反复切换、接收消息 | 列表、订阅和 GPU 资源是否随操作持续增长 |
| E | 最小化、恢复、断网重连、关闭新功能 | 资源能否回落、状态能否恢复、回退是否可靠 |

每组建议至少 3 次，记录启动峰值、稳定 60 秒后连续 5 分钟的中位数和峰值、空闲 CPU、首个可见文本耗时、切换延迟及网页数量。另做 30 分钟持续观察。分别报告模拟和真实结果。建议目标为 B 相对 A 降低至少 30%，并争取稳定在 1 GiB 以内；这是工程目标，尚无实测承诺。未达目标需给出占用分解、原因和复测结果。不能通过少显示账号、停止必要的收发或只换统计口径来达标。

### 开发交付清单

- [x] 单账号可行性报告、能力矩阵、来源及依赖说明。明确哪些功能只能在完整网页使用。（见上「进展快照」与《轻量通道逆向记录》/《能力矩阵》）
- [x] 可关闭的轻量聊天功能，四列收发、混合视图、断线恢复、账号隔离与旧配置测试。（模拟/假页面端到端覆盖四列与混合；真实多账号验收见待做清单）
- [ ] 可复现的本地预览构建、测试记录、M4 同条件内存对照表与已知限制。未经用户明确同意不覆盖正式 App、不推送或发布。
- [x] 关闭轻量功能后可恢复原网页路径，保留原账号和登录态。无需卸载、清理分区或降级数据库。
- [ ] 向用户演示实际四列体验并完成 Panel 验收。**到此停止，等待用户决定何时开始 Bridge。**

## 7. 留给下一期的材料

仅在 Panel 仓库记录可复用的事件字段、消息归属规则、断线恢复用例、账号锁边界及真实兼容性结果。Panel 验收后，Bridge 开发者再根据实际可用能力评估 chat、watch、增量游标与历史核对。此时无需抽公共包，也不改变现有 Bridge 的发送策略。
