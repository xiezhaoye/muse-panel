# Muse Panel 轻量通信能力矩阵

**当前状态**：聊天只走轻量通道。按用户决定，**完整网页模式（含隐藏/后台账号网页）不再作为聊天通道**，原「网页兼容」通道已移除；「设置 → 通用 → 轻量通道」提供 `关闭` / `真实轻量`（默认，主进程直连 Muse 私有网关，不加载网页） / `模拟演练`（不联网、不发真实消息，列内固定标注「模拟演练 · 非真实账号数据」）。

**真实轻量通道已验证（2026-12-17）**：主进程用账号自己的登录分区取凭据，完成 Noise_XX 握手、`chat.history`、`chat.subscribe`、`chat.stream`，并用 Bob（`amv943pa1`）完成真实发送与流式接收、读回与重载核对，详见[轻量通道逆向记录](./MusePanel轻量通道逆向记录.md)。该通道路由为站点私有协议（无官方支持，可能随站点升级失效），且只实现了 standard 握手路径（confidential/RV challenge 会明确报错）。

历史证据（对应通道已移除）：Bob 曾用「网页兼容（后台完整网页）」做过 1 次真实发送与接收，保留在[验证记录](./MusePanel轻量聊天P1P2与真实账号验证记录.md)。

依据为[开发交接 §1–4、§6](./MusePanel轻量聊天与流式对话开发交接.md)、当前工作区源码和本地模拟测试。表中「已验证」仅覆盖该行写明的代码行为或模拟结果。「未验证」表示缺少直接证据。「需用户授权」表示涉及真实账号，执行前还须确认平台许可。用户授权不代替平台许可。

| 通道或能力 | 来源 | 使用许可与限制 | 登录依赖 | 当前证据 | 缺口 | 失败降级 |
|---|---|---|---|---|---|---|
| 官方网页与分区 | [主进程](../src/main/index.ts)、[默认首页](../src/shared/types.ts) | 用户显式打开官方站点 https://muse.ai/，沿用现有网页操作范围 | 独立持久分区 persist:muse-账号ID | **已验证**，静态可见分区与站点检查、登录弹窗沿用分区 | 本地账号 ID 不能证明实际登录身份及主会话 | 身份不符时停发，在网页人工确认 |
| 网页输入与点击 | [网页预加载 inject](../src/preload/muse.ts) | 仅现有网页兼容路径，真实发送须单独授权 | 已登录并打开对应会话 | **已验证**，源码检查草稿与按钮，点击后观察输入清空或用户消息数增加 | 只能初步观察，无稳定投递证据，依赖 DOM | 点击前失败保留输入，点击后不确定只核对历史或打开网页 |
| 额度临时页面 | [额度队列](../src/main/usage.ts) | 沿用现有额度用途，轻量模式优先缓存或手动串行读取 | 复用账号登录分区 | **已验证**，源码依次加载 homeUrl、提取额度并销毁离屏窗口 | 无聊天读写证据，临时页面有资源峰值 | 显示缓存和上次更新时间，按需打开网页 |
| muse2api 网页兼容路径 | `~/project/tools/muse2api/engine.py`（指挥官静态补读） | 仅静态参考：向 CDP 网页注入 cookie 后打开 `https://muse.ai/thread/new`、定位 `textarea` 发消息、轮询 DOM 文本判首字与稳定；另有 `/api/session`、`/api/hatch/vm/wake` 用于续签 cookie。均非公开文档接口，不移植其自动操作与凭据处理 | 依赖注入的登录 cookie（hatch_sess / hatch_vml / hatch_native_auth_device）与一个常驻 CDP 浏览器 | **已验证（仅源码静态）**：引擎每条消息重置到 `/thread/new` 并轮询 DOM，无独立收发接口，也无被动订阅其他设备消息的路径 | 依赖 cookie 注入 + 常驻浏览器，不满足「无账号网页」；接口许可未确认，不能作为官方支持 | 仅作线索；Panel 侧仍用现有登录分区与完整网页，不引入后台浏览器 |
| 平台明确允许的身份、主会话及历史接口 | 交接 §3 可行性要求 | 仅采用平台提供或明确允许的方式，当前材料未提供可用端点或授权依据 | 待确认合法登录方式与权限范围 | **未验证**，尚无独立通道证据 | 稳定用户 ID、主会话 ID、重叠分页、重启恢复 | 无身份则停发，历史不可读时打开网页 |
| 独立发送、投递确认与本轮流式回复 | [lightweight/transport.ts](../src/main/chat/lightweight/transport.ts)（`chat.stream` + `chat.subscribe`） | 仅用账号自己的 Panel 登录分区；真实发送需用户授权 | 已核对账号主会话（`/api/session` + `/api/hatch/token`） | **已验证（Bob 真实账号）**：`chat.stream` 返回 `message_id` → `send.verified`；订阅收到 `delta.message_start / text_append / message_done`，读回一致、重载一致 | 无服务端幂等键；仅 standard 握手；附件/多会话未接入 | 结果不确定显示「投递未知」，不自动重发，仅核对历史 |
| 外部设备消息只读订阅 | [gateway.ts](../src/main/chat/lightweight/gateway.ts)（`POST /chat/subscribe`） | 私有网关长流，无官方支持 | 同账号登录分区 | **部分验证**：`chat.subscribe` 返回 `stream_scope: all` 并持续推送主会话事件（`message.user`、`delta.*`、`agent.status` 等）；尚未专门用另一设备发消息核对归属时间线 | 多设备并发归属/断线游标未实测 | 断线后重连并 `chat.history` 核对；不做本地补发 |
| 登录、重新验证、上传、审批、复杂附件或特殊工具交互 | 交接 §3–5 | 本阶段只在完整网页由用户处理，轻量端仅显示有依据的提示 | 官方网页，登录失效时由用户重新验证 | **需用户授权**，未操作真实网页 | 无独立交互许可或完整展示证据 | 引导打开完整网页，返回后核对历史，绝不自动审批 |
| 真实轻量通道（网关直连） | [lightweight/transport.ts](../src/main/chat/lightweight/transport.ts)、[gateway.ts](../src/main/chat/lightweight/gateway.ts)、[noise.ts](../src/main/chat/lightweight/noise.ts)、[proto.ts](../src/main/chat/lightweight/proto.ts) | 站点私有协议逆向实现：用账号 Panel 登录分区取 `/api/hatch/token`，连接 `wss://hatch.metaaivm.com/v1/noise`，Noise_XX_25519_AESGCM_SHA256 + protobuf 帧 + HTTP-over-Noise；不打开任何账号网页 | 账号在 Panel 里的登录态（Cookie 仅在主进程内存使用，不导出） | **已验证（真实 Bob 发送+流式接收+读回+重载）**：`chat.history` 窗口映射、`chat.stream` 200 返回 message_id、订阅收到 `delta.message_start/text_append/message_done`、`send.verified`、回复与历史一致、重新 bind 一致；协议层单测 6 项 | 私有协议无官方支持，可能随站点升级失效；仅 standard 握手（RV challenge 会报错）；旁聊/多会话、附件渲染、群聊未接入；冷启动需 wake 重试（可能数十秒） | 连接失败/握手异常明确显示不可用；发送后 25 秒未见确认标「投递未知」，绝不自动重发；只重连并核对历史 |
| 生成物预览/下载（`delta.presentation` / `resources` 中的图片、Markdown、文件） | [lightweight/media.ts](../src/main/chat/lightweight/media.ts)、[lightweight/transport.ts](../src/main/chat/lightweight/transport.ts)（`GET /fs/raw/<workspace 相对路径>`） | 私有网关只读路由；仅允许 `workspace/` 子树，拒绝 `..`/编码穿越/不可信域；单个图片 ≤12MB、其他文件 ≤25MB、文本预览 ≤1MB；只由主进程按不透明 `resourceId` 读取，不把远端路径暴露给渲染层；不写入远端 | 同账号轻量连接（已核对身份/主会话） | **已验证（真实 Bob 只读）**：历史中 4 个真实文件 presentation 提取到 `resourceId`；读取 `首检延迟聚合对照` 返回 1910 字节，与元数据 `byte_len` 一致；单测 19 项（`lightweightTransport`）+ 4 项纯函数（`mediaResources`）覆盖图片/文件/Markdown、缺失文件、404、上限、路径越界；未发送任何消息 | 复杂 presentation/widget 专用交互协议；视频/大文件（>25MB）未做流式下载；缩略图路由未使用 | 文件不可用时卡片显示「文件已失效」或错误并保留重试/下载；未连接时提示当前未连接；不自动重发/不写远端 |
| 大附件分块上传（>8MB 走 `file_ref` + `/fs/write`） | [lightweight/transport.ts](../src/main/chat/lightweight/transport.ts)、[shared/chat.ts](../src/shared/chat.ts)（`ATTACHMENT_LIMITS`） | 站点私有网关写路由；只在用户明确点发送时写入账号 VM 的 `workspace/user/files/`，失败残留文件不清理 | 同账号轻量连接 + 已核对身份/主会话 | **已验证（真实 Bob）**：8,454,144 字节附件 33 块 `POST /fs/write`（overwrite/create_parent→append）无失败日志，`file_ref` 提交 `/chat/stream` 获 `message_id` 并 `send.verified`（9.9s）；mock 单测覆盖失败不提交/上限/分块参数 | >25MB 视频/断点续传/进度条未做；上传成功但 `/chat/stream` 失败会在 VM 留下未引用文件 | 上传失败不提交消息、保留本地 failed-before-submit；≤8MB 附件继续走内联 base64 路径 |
| 首次身份绑定确认（`viewer_id` 基线） | [identityStore.ts](../src/main/chat/identityStore.ts)、[manager.ts](../src/main/chat/manager.ts)、列顶确认条 | 本机 0600 文件 `lightweight-identities.json`；未确认前禁止发送；身份变化阻塞并隔离旧会话 | 轻量通道连接 + `/api/auth/check` 身份 | **已验证（单测）**：首次待确认/确认后发送、身份变化隔离/确认新身份、旁聊切换不误报、文件后端 0600；P2 真实账号验收（0.4.0）中真实发送/切换均使用确认基线逻辑，未单独人工点击确认条 | Electron UI 首次确认流程未做真实账号验收 | 未确认/不一致时保留只读历史，发送被拒绝并给出中文原因 |
| 审批独立官方窗口 | [index.ts](../src/main/index.ts)（`account:openOfficial`）、ChatColumn 审批条按钮 | 打开账号自己的 `persist:muse-<id>` 独立窗口人工处理；无预加载脚本、不自动审批、不嵌入聊天列；关闭后自动只读 sync | 账号登录态 | **已验证（UI 模拟）**：`tests/p3.cjs` 断言审批条显示「打开官方网页处理」按钮；窗口打开/真实审批未在自动化中触发 | 真实窗口打开与审批处理未实测 | 仍可手动打开官方网页；应用内不做审批决策 |
| 服务端未读/已读 | [transport.ts](../src/main/chat/lightweight/transport.ts)（`GET /chat/unread-count`、`POST /api/chat/{thread_id}/seen`）、manager、App 提醒 | 私有网关路由（来自站点公开 JS 方法表）；`mark_seen` 是写操作 | 已核对身份的轻量连接 | **已验证（真实）**：`chat.unread_count` 真实只读返回 `unread_count:1`、`seen_at_ms`、`thread_id`；`chat.mark_seen` P2 真实调用成功 `1→0`（Bob）；mock 单测覆盖清零/提醒优先 | — | 未读读取/标记失败不影响聊天；失败时退回本地锚点推导 |
| 多会话 / 旁聊（`session_id`） | [transport.ts](../src/main/chat/lightweight/transport.ts)、manager、ChatColumn 会话切换条 | `sessions.list`、`session/start`、`session/rename`、history/subscribe/stream 带 `session_id`（协议来自站点 JS 方法表与参考实现）；新建旁聊是写操作 | 同账号轻量连接 | **已验证（真实）**：只读：会话列表 3 个（1 主 + 2 旁聊）、切旁聊 online 读取 4 条、切回主聊天成功；P2 写入：真实创建旁聊（`session/start`+`rename`）、旁聊内真实发送并收到回复；管理：真实执行 改名→置顶→取消置顶→归档→恢复→删除 全部成功（`SESSION ACTIONS REAL PASS`）；单测覆盖切换/按 session_id 收发/管理/主聊天保护；`sessions.list` 不返回归档会话，本地仅当前运行保留归档项 | 重启后已归档旁聊不可见（站点不返回）；归档/置顶/重命名/删除已在菜单提供 | 切换失败保留原会话并提示；进行中回复/未确认发送/待发附件时禁止切换；服务端后台工具允许切走靠历史核对 |
| 卡片链接 / 副标题 / 兜底标题 | [media.ts](../src/main/chat/lightweight/media.ts)、[index.ts](../src/main/index.ts)（`shell:openExternal`） | 仅 http/https 链接经主进程校验后 `shell.openExternal`；渲染层不直接加载远端资源；citation/connector/未知 widget 展示标题/副标题/链接 | 无（仅元数据展示） | **已验证（单测+UI 模拟）**：citation/connector/未知 widget 提取 link/subtitle/fallback 标题/`links[]` 链接列表与 `complex` 标记（experience/widget_element）；聊天列渲染链接列表与复杂卡片「打开官方网页」降级入口（`p3.cjs`）；真实点击外链未测 | 专用交互协议（experience/widget_element、地图、购物、日程等）未完整复刻，仅摘要降级 | 未知卡片仍显示标题/降级文案，不执行脚本、不加载 HTML |
| 真实连接断开/重连 + 多设备接收归属 | [lightweight/transport.ts](../src/main/chat/lightweight/transport.ts) | 真实网关订阅/重连；多设备用独立连接与新 `node_id` 模拟 | 账号登录分区 | **已验证（真实 Bob）**：关闭底层 WebSocket 后 8.6s 自动重连，30 条历史无重无漏；另一设备真实发送被订阅实时接收，助手回复「收到」，主连接无 `sendId` 误归属、历史仅 1 条 | 未做物理断网（用关闭 WS 模拟）；多设备仅用独立连接模拟，未用真实手机/网页端 | 断线自动重连并核对历史；未知投递不自动重发 |
| 半条回复中断重启 | 同上 | 真实流式生成中途强退进程后重新绑定历史核对 | 同上 | **已验证（真实 Bob）**：流式 9 字时强退，重启后服务端补齐 600 字终态，用户消息仅 1 条、无重复 | — | 历史核对修复半条回复，不回退/不重复 |
| 云端 VM 冷唤醒耗时 | `gateway.ts` `/api/hatch/vm/wake` 重试 | 只读连接触发唤醒 | 账号登录分区 | **已验证（真实只读）**：Frank/David/Carol 各触发 1 次 `wake-requested`，上线耗时 13.4s / 13.0s / 12.5s，各 30 条历史 | 未做专门「冷唤醒中」提示文案（现有连接中/加载提示） | 唤醒重试失败明确报错 |
| 持续观察（4 账号真实只读，实际 23.4 分钟） | `/private/tmp/p2-soak.cjs`（M4） | 4 账号真实轻量订阅与心跳，每 30s 采样进程树 RSS/footprint/CPU 与内部缓存；按用户要求以当前测试时间为准停止，不再追加长测 | 账号登录分区 | **已验证（M4）**：4/4 全程在线；稳定期 Footprint 中位数 58.9 MiB（峰值/结束 60.8）、RSS 中位数 205.7 MiB（结束 203.9）、CPU 中位数 0%；消息 120 与缓存计数全程不变（见报告 §5） | 2 小时/24 小时长测未做（用户要求不再追加）；无窗口 headless harness（非完整 UI 渲染进程） | 连接断开自动重试；缓存达到上限趋稳 |
| 模拟演练通道（本地模拟） | [SimulatedChatTransport](../src/main/chat/simulated.ts)、[会话管理器](../src/main/chat/manager.ts)、[单元测试](../tests/chatSession.test.mjs)、[管理器测试](../tests/chatManager.test.mjs) | 仅本机演练：不联网、不开窗、不读写凭据；须用户显式选列模式且轻量通道选「模拟演练」，列内与系统设置均标注模拟 | 无 | **已验证（仅模拟与界面）**：单列流式收发、账号隔离、切组草稿与历史、切走保留/空闲暂停/回来递增代次核对、功能开关与轻量通道可回退；新增演练触发「演示资源/选项/审批」与合成 `fetchResource`（仅用于 UI 测试）；`tests/chat.cjs`、`tests/chat8.cjs`、`tests/p2.cjs`、`tests/p3.cjs`、`tests/p3-unconnected.cjs` 端到端通过 | 未测真实协议、真实账号、持久化与真实内存收益；模拟回复不是模型输出 | 轻量通道选「关闭」时列内明确显示未启用原因；不伪造内容 |

## 待授权的单账号真实收发清单

1. 先取得平台允许使用该通道的依据，再请用户明确指定一个目标账号、主会话并确认下列全文。计划 **Panel 最多提交 1 次**，无追加发送、无自动重试。测试不触发工具、上传或审批。

~~~~text
你好，这是 Muse Panel 单次收发验证。
请逐行复述下面的代码块，再用中文解释每一行，不要执行代码。
```js
const greeting = "你好";
console.log(greeting);
```
~~~~

2. 在官方网页人工确认身份和主会话。检查未发送草稿、上传和生成状态，有冲突就停止。释放账号网页，再用许可接口核对稳定身份、主会话和最近历史（含上次锚点）。记录无账号网页时进程数、整树内存、空闲 CPU，排查隐藏常驻页面或额外服务。
3. 发送前断网，确认停发且保留输入。恢复网络并只读同步，核对身份仍一致后执行唯一一次提交。观察首段可见文本耗时、同 ID 增量与整段改写、结束事件。若出现半条输出就断网，保留已显示部分，标记待核对，未确认投递则置为未知。恢复或重启后递增代次、重新绑定并从锚点本身重读。锚点消失则重读最近窗口。没有可控的中断时机就标记该项未验证。
4. 回官方网页核对目标账号、主会话和用户气泡仅出现一次，逐字符对照中文、换行、缩进、代码围栏与最终回复。用服务端发送消息 ID、父消息或执行关系核对归属。证据不足显示「归属未确定」，不可按最后一条回复推断。只读观察已有的其他设备活动，无独立证据不标记实时监听。
5. 登录自然过期时确认该账号停发、提示重新登录，用户在网页恢复后重新核对身份。由用户切换已有会话后确认旧事件被拒绝，不能把旧草稿或半条回复带到新会话。不得为造故障清除登录数据或重置会话。
6. 提交瞬间断网与半条输出后断网若不能在一次提交中同时覆盖，分别列为待测。再次发送或在其他设备主动造消息都需另行确认目标、内容及次数。未知状态只提供「核对历史」「打开网页」，后续人工重发先提示可能重复。

仅记录脱敏标识、耗时、事件类型和错误码。正文只现场核对，不保存页面快照或任何登录材料。身份、许可、收发和资源全部通过后再评估接入一列。
