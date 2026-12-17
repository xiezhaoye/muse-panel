# Muse Panel 轻量通道逆向与接入记录

日期：2026-12-17　｜　范围：Muse Panel（Muse Bridge 未改动）　｜　来源：站点公开静态资源中的客户端协议实现 + 已授权账号的真实网关交互

## 结论

Muse 网页聊天的数据面是私有的 Noise 网关。本机主进程现在可以直接完成**不加载任何账号网页**的登录态取凭据、握手、读历史、订阅事件、发送消息、接收流式回复，已接入为「轻量通道 · 真实轻量」（`src/main/chat/lightweight/`）。

## 协议要点（已实测）

1. **网关与凭据**（全部走账号自己的 `persist:muse-<id>` 登录分区，用 `session.fetch` 携带会话 Cookie，带 `Origin/Referer: https://muse.ai/`）：
   - `GET /api/session?vm_state=live` → `endpoint_url`（`wss://<vm>.metaaimv.com/`）、`vm_id`、`vm_name`
   - `POST /api/hatch/token` `{ vmAddress: endpoint_url, vmName }` → `{ token (muse-secret-…), notary_token (endorsement.v1.…) }`
   - 冷启动（VM 休眠）时 `POST /api/hatch/vm/wake` `{ vm_id, retry_count, connect_attempt_id }`，随后重试（实测冷唤醒可能需要数十秒）。
   - WebSocket URL：`wss://hatch.metaaivm.com/v1/noise?vm_id=…&auth_token=…&notary_token=…&app_id=hatch-web&app_version=2&request_id=<uuid>`
2. **握手**：`Noise_XX_25519_AESGCM_SHA256`（本站实现细节：SHA-256 哈希；HKDF 两路输出；AES-GCM 128-bit tag；nonce = 4 字节 0 + 大端 64 位计数器）。
   - msg1 payload：protobuf `field1 bytes = 32 字节随机 client nonce`
   - msg2：32B 服务端临时公钥 + 48B 服务端静态公钥密文 + payload（实测 70 字节 = SNP attestation，未命中 RV challenge 信封 → standard 路径）
   - msg3 payload：standard 路径为空（confidential/RV challenge 需要 recovery key 证明，目前不支持并会明确报错）
   - `split()` 得到发送/接收 CipherState。
3. **帧与 HTTP-over-Noise**：WebSocket 二进制帧 → Noise 解密 → protobuf `NoiseTransportFrame{chunk_id,chunk_index,total_chunks,payload}`（单块上限 65489；兼容多块重组）→ `ServiceResponse{payload:ServiceFrame}` → `ServiceFrame{stream_id, response | body_chunk | reset}` → `ApplicationResponse{status,headers,body,end_body}`。请求方向对称：`ApplicationRequest{verb,path,headers,body,end_body}` → `ServiceFrame{stream_id, request}` → `ServiceRequest{service=daemon, payload}` → 分块加密发送。多路复用按 `stream_id`；`reset` 用于取消订阅。
4. **用到的路由**（从站点方法表核对）：
   - `POST /api/auth/check`（站点会话校验接口，携带账号分区 Cookie）→ 校验响应含 `viewer_id`（稳定账号身份）与 `session_binding_id`；轻量通道用它核对真实登录身份，拿不到身份时明确报 `IDENTITY_UNKNOWN`/`LOGIN_REQUIRED`，不再用本地 accountId 冒充。
   - `GET /chat/history?limit=30&transcript_mode=messages`（翻页 `before_seq`）→ `{ok:true,result:{channel,chat_events,has_more,transcript_revision}}`；`chat_events` 是事件流：`message.user` / `message.assistant`（含 `display_text`、`display_text_ready`、`seq`、`occurred_at_ms`）、`delta.presentation` 等。
   - `POST /chat/subscribe`（`{}`）→ HTTP 200 长流，NDJSON 记录：`{type:'res',payload:{agent_id,conn_id,session_id,subscribed:true,stream_scope:'all',supported_external_content_kinds:[...],…}}` 以及 `{type:'event',event,payload,seq,ts_ms}`。主聊天 ack 的 `session_id` 是实际会话 UUID（如 `963608fe-…`），不是字面 `main`；`channel:"main"`。该流长期存在无响应体结束哨兵；客户端 head 超时（20s）只能在收到响应头前生效，不能按总超时掐断，否则 20 秒后静默丢失全部事件（见交接 §0.3.10）。
   - `POST /chat/stream`（`{items:[{type:'text',text}],node_id,capabilities:[]}`）→ `{channel, message_id, reply_to_message_id, session_id}`（`message_id` 即被接受的用户消息 ID，用于投递核对）。
   - 相关事件：`message.user`；`delta.message_start`（`message_id` 助手消息 ID、`message_seq`）；`delta.text_append`（`text` 增量、`message_seq`）；`delta.message_done`（`status`、`transcript`）；`delta.tool_start` / `delta.tool_done`；`approvals.snapshot`；其余（`agent.status`、`task.status`、`model_lock.updated`、`widget.state_updated` 等）暂忽略。
   - 数据不做 zstd 压缩协商（请求不加压缩头，响应也直接返回未压缩 JSON）。
5. **生成物文件读取（2026-12-17 补测）**：
   - 真实历史里的文件类 `delta.presentation` 形状：`payload.data.file = { byte_len, height, label, mime, missing, path: "sandbox://workspace/...", variants: { original: "https://<vm>.metaaivm.com/media/raw/workspace/..." }, width }`（`payload` 无顶层 `kind` 时以 `mime`/扩展名判定类型）。
   - 文件字节走网关 daemon 路由 **`GET /fs/raw/<workspace 相对路径>`**（路径段 percent-encode，只能取 `workspace/` 子树）：Bob 真实文件 `首检延迟聚合对照`（`workspace/proactivity/2026-12-17-hook-delay-fleet-draft-v2.md`）返回 HTTP 200，1910 字节，与 `byte_len` 完全一致。
   - `POST /fs/read` 需要额外 `offset` 字段（返回 422 `missing field offset`），当前未采用；`GET /fs/thumbnail/<path>` 返回 202（异步生成缩略图），暂未使用。
   - `variants.original` 的 `https://<vm>.metaaivm.com/media/raw/...` 在 M4 网络实测 DNS 无法解析（`ERR_NAME_NOT_RESOLVED`），只作为理论回退；Panel 以 `/fs/raw/` 为主路径。
   - `/api/session/fileserver-read?path=...` 返回 200 但此场景无正文数据，未采用。
6. **大附件上传（`POST /fs/write`，参考实现协议；2026-12-17 P2 已真实写入验证）**：
   - 请求体 `{ path, data_base64, overwrite, append, create_parent }`，daemon 服务路由 `POST /fs/write`；上传路径形如 `workspace/user/files/<stem>_<idx>_<tag><ext>`，首块 `overwrite:true, append:false, create_parent:true`，后续块 `overwrite:false, append:true`（256KB 原始字节/块，base64 传输）；若带前导 `/` 的路径返回 400 则退回不带 `/` 的路径。
   - `/chat/stream` items 使用 `{ type:'file_ref', mime_type, path:<workspace 相对路径>, filename }`（不内联 base64）。参考实现把 ≤2MB 图片内联、非图片一律 `file_ref`；Panel 为保持既有小附件已验证路径不变，仅在单个附件解码后 >8MB 时走分块上传 + `file_ref`。
   - **2026-12-17 P2 真实写入验证通过**：Bob 8,454,144 字节附件经 33 块 `/fs/write` 上传后 `file_ref` 提交成功并 `send.verified`（9.9s，无失败日志）。

7. **会话列表、旁聊、未读与已读（2026-12-17 补测，路由来自已登录页面公开站点 JS 方法表）**：
   - `GET /api/session/list?include_peer_sidechats=true` → `{ok:true,result:{sessions:[{session_id,title,is_primary,is_thread,unread_count,pinned,archived,created_at_ms,updated_at_ms,snippet,status,can_send_messages,can_send_actions}]}}`（真实 Bob 返回 3 个：1 主聊天 + 2 旁聊）。
   - 旁聊历史：`GET /chat/history?limit=30&transcript_mode=messages&session_id=<sid>` → 200，`channel:"all"`（真实只读返回 4 条事件）；旁聊订阅：`POST /chat/subscribe` body `{delta_stream:true, session_id:<sid>}` → ack `session_id` 等于旁聊 id、`subscribed:true`；`/chat/stream` 在旁聊时 body 带 `session_id`。
   - 新建/重命名旁聊（**2026-12-17 P2 真实写入验证通过**）：`POST /session/start` body `{method:'/api/session/start', params:{origin:'fresh', lifecycle:'persistent'}}` → 取 `session_id`；`POST /session/rename` `{session_id,title}`；Bob 真实创建旁聊并在旁聊内发送收到回复。
   - 旁聊管理（**2026-12-18 真实写入验证通过**）：`session.pin/unpin/archive/unarchive/delete` 的 body **必须带 `method` 字段**：`{method:'/api/session/pin', session_id}`、`{method:'/api/session/unpin', session_id}`、`{method:'/api/session/archive', session_id}`、`{method:'/api/session/unarchive', session_id}`、`{method:'/api/session/delete', session_id}`；缺少时返回 400 `invalid_params: \`method\` must be \`/api/session/...\``。`session.rename` 用 `{session_id,title}` 即可（真实成功）。**`sessions.list` 不返回已归档会话**（归档后从列表消失，查询参数 `include_archived=true` 等无效）。
   - 未读：`GET /chat/unread-count` → `{ok:true,result:{seen_at_ms,thread_id,unread_count}}`（真实只读 Bob 返回 `unread_count:1`）；`chat.mark_seen`：`POST /api/chat/{thread_id}/seen`（body `{}`；`thread_id` 主会话取 `unread-count.thread_id`，旁聊用会话 id）；**2026-12-17 P2 真实调用成功**：Bob `unread_count 1→0`。
   - 站点方法表来源：已登录 `https://muse.ai/` 页面引用的 `/_next/static/...js` 中可见完整网关路由表（含 `chat.unread_count`、`chat.mark_seen`、`sessions.list`、`session.*`、`fs.raw/write/thumbnail`、`widgets.state.*` 等），只读下载分析，不修改站点状态。

## Muse Panel 内的实现

- `src/main/chat/lightweight/proto.ts`：最小 protobuf/帧编解码（无新依赖）
- `src/main/chat/lightweight/noise.ts`：Noise XX + CipherState + RV challenge 信封识别
- `src/main/chat/lightweight/gateway.ts`：凭据/唤醒重试/WebSocket/握手/多路复用/订阅/NDJSON
- `src/main/chat/lightweight/transport.ts`：实现 `ChatTransport`（历史、订阅事件映射到 `ChatEvent`、发送与投递核对、自动重连 + 历史核对、审批/工具/任务工作状态）；每条订阅流独立 UTF-8 解码器与行缓冲，各缓存有明确上限；测试可通过 `createGateway` / `identityProvider` 注入模拟网关与身份（不触真实网络）
- 配置：`rules.lightChat.channel` 现为 `none | lightweight | simulated`，默认 `lightweight`；设置里「轻量通道」三段选择。账号列菜单的「轻量聊天」即走真实轻量通道（不再打开任何账号网页）。

## 真实账号验证（Bob / `amv943pa1`，用户授权范围内）

- 历史读取：`chat.history` 返回 27–30 条事件窗口，正确映射为用户/助手消息（含此前会话里的既有历史）。
- 发送与流式接收（经 `ChatManager` + `LightweightChatTransport`，`/tmp/lightweight-real.cjs`）：
  - 消息「轻量通道流式验证：请只回复 收到」→ `chat.stream` 200，`send.verified`（用户消息 ID `1df759e2-d2eb-4ae8-9bac-193d0cc212a5`）；订阅收到 `delta.message_start` → `delta.text_append`（`收到`）→ `delta.message_done`，界面状态进入「本轮回复结束」；
  - 读回核对：用户消息唯一、回复一致；暂停后重新 bind（epoch 2）再次读回一致 → `LIGHTWEIGHT REAL PASS`。
- 本次会话在 Bob 主聊天一共留下的测试消息：web 兼容通道时期 1 条 + 轻量网关协议探测/验证 3 条（各带真实回复）。除此之外没有发送。

## 已知限制（不隐瞒）

- 逆向的是站点私有协议，无官方支持，随时可能因站点升级失效；失效时列内显示不可用原因，不会隐式退回完整网页。
- 仅实现 standard 握手路径；如云端会话下发 confidential / RV challenge 信封（需要 recovery key 证明），当前会明确报错 `GATEWAY_RV_CHALLENGE_UNSUPPORTED`，不会尝试绕过。
- 事件覆盖：文本流、工具起止、审批快照、用户/助手消息映射；`delta.presentation` / `resources` 中的图片、Markdown、文件生成物已支持真实预览与下载（走 `GET /fs/raw/`，见上）；citation/connector/option 等卡片已支持标题/副标题/链接/选项；复杂 presentation/widget 专用交互协议仍未完整复刻；主聊天 + 旁聊多会话（`session_id`）已接入（只读切换真实验证通过）；未读/已读已接入（`mark_seen` 真实写入未验证）；设备注册/推送未实现。
- `node_id` 目前为每次连接随机 UUID（未做设备注册）；会话空闲后连接关闭，再次打开遇到云端休眠时首次连接可能需要数十秒（带 wake 重试）。
- 没有做长期重连/心跳压测，也没有做真实内存对比。
