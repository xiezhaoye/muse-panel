# Muse Panel 轻量聊天 P1/P2 与真实账号验证记录

> **后续变更（2026-12-17）**：按用户决定「先放弃完整网页的模式，全部用轻量通道来完成」，本文第 1–3 节的「网页兼容通道（后台隐藏完整网页）」已从代码与界面中移除（`src/main/chat/webpage.ts`、`tests/webpage.cjs` 删除；`rules.lightChat.channel` 只保留 `none` / `simulated`）。下文的 Bob 真实收发结果保留为历史证据，不再对应任何可用通道。
>
> **再后续（2026-12-17）**：用户指示逆向私有网关协议，已完成并接入为「真实轻量」通道，详见 [轻量通道逆向记录](./MusePanel轻量通道逆向记录.md)。下面的可行性边界记录保留当时状态。
>
> 关于真实轻量通道的可行性边界：Muse 网页聊天的实际数据面是私有的 Noise 网关（`GET /api/session` 给出 `wss://<vm>.metaaivm.com/`；`POST /api/hatch/noise-notary-token` 需同源头并返回 ed25519 `notaryToken`；握手为 Noise_XX_25519_AESGCM_SHA256，之后是 protobuf 帧、zstd 压缩、streamId 复用与订阅事件，且带 VM 信任校验/凭据解析）。没有发现平台公开或明确允许的独立 HTTP/SSE 聊天接口。未移植该私有协议：风险高、非官方支持、且需要更多真实账号授权测试。因此目前轻量通道只有模拟演练实现，等有平台允许的接口或用户明确指示再做真实通道。

日期：2026-12-17　｜　范围：Muse Panel（Muse Bridge 未改动）　｜　真实账号：Bob（`amv943pa1`，用户授权 1 次真实发送）

## 1. 试验通道配置（已更新）

当前：`rules.lightChat = { enabled: boolean, channel: 'none' | 'simulated' }`（`webpage` 已移除；旧值与 `simulate` 布尔在归一化时迁移，`webpage` 落到默认 `simulated` 或按配置显式关闭）。以下原始记录保留当时的 `webpage` 说明。

- `none`：列内明确显示未启用原因 +「打开完整网页 / 重试」。
- `simulated`（默认）：本机模拟演练，不联网、不开窗、不发真实消息；列内横幅「模拟演练通道 · 非真实账号数据」。
- ~~`webpage`：网页兼容通道~~（已移除）：真实账号但在隐藏 BrowserWindow 加载 `https://muse.ai/`，DOM 观察消息；列内横幅「网页兼容通道 · 后台加载该账号完整网页（非轻量）」。用户随后决定放弃完整网页模式，不再保留该实现。
- 旧开发版的 `simulate: boolean` 在归一化时迁移：`false → none`、`true → simulated`，归一化后不再保留 `simulate`。
- 手动休眠优先于模式；整组切换（组右键「本组切到轻量聊天 / 本组打开完整网页」）会跳过有草稿/上传/生成中/待审批/未确认发送的账号并逐条说明原因。

## 2. 网页兼容通道实现（`src/main/chat/webpage.ts`）

- 就绪判定：输入框存在 + 站点状态面板出现「已连接/Connected」（水合与云端会话预热完成）+ 消息节点稳定约 1 秒；未就绪/未登录会拒绝提交并给出原因。
- 消息提取：`[data-message-item="true"]`，读取 `data-message-id` / `data-message-role` / `data-message-turn-id` / `data-message-has-presentation`；用户消息优先 `data-message-search-surrogate`，否则取气泡内 `<p>`（排除 sr-only 的「你：」前缀）；助手消息取气泡 `innerText`。
- 流式：250ms 轮询 DOM；新消息 → `message.start`；文本变化 → `text.replace`（带递增 `revision`，`ChatSession` 做前缀比对与整段替换）；停止按钮或 `[aria-busy="true"]` → `tool.changed`；空闲且最新助手消息稳定 1.2s → `message.end` + `turn.end`。
- 发送：用原生 setter + `InputEvent('input', { inputType: 'insertText' })` 填入文本框，等待「发送」按钮可用后点击一次；不在未就绪/有草稿/生成中时提交；提交后在 15s 内等页面出现文本匹配的新用户消息（首尾片段容错）来认领 `sendId`，认领即 `send.verified`；25s 仍未看到则 `send.unknown`，**绝不自动重发**。
- 资源：不可见且空闲（没有未认领发送）时立即销毁后台网页；再次显示时重新 `bind`（代次递增）并按锚点核对历史。

## 3. 真实账号验证结果（Bob / `amv943pa1`）

授权范围：用户明确授权「用 bob 的账户做一次真实的发送和接收，完成流水对话的验证」。未导出/保存任何 cookie 或页面快照；验证用隔离运行，仅使用 Bob 自己的 Panel 登录分区。

发送内容（单次，中文 + 换行 + 代码块）：

~~~~text
你好，这是 Muse Panel 单次收发验证（仅此一次）。
请逐行复述下面的代码块，再用中文解释每一行，不要执行代码。
```js
const greeting = "你好";
console.log(greeting);
```
~~~~

核对结果（实际已落库）：

| 项 | 结果 |
|---|---|
| 真实发送次数 | 1 次（此前两次尝试均在「页面未就绪/未连接」阶段被应用丢弃，历史核对确认 0 命中，未产生消息） |
| 用户消息 | 唯一 1 条，`messageId = c5f3da92-e248-42ff-9d91-1a9f97aaea68`，文本与发送内容一致（去掉气泡内 sr-only「你：」后） |
| 助手回复 | 紧随其后的 1 条助手消息 `assistant-msg-01a2819e-e05d-7509-a0c4-27b7232b2439`，`ended = true`，202 字；逐行复述了代码块并用中文解释两行（结尾「…运行后会打印"你好"。」）；`sha256` 前 16 位 `f301c2779eddff01` |
| 读回核对 | 重连并 `sync` 后命中唯一；关闭后台网页重新加载（`epoch: 2`）再次同步：用户消息仍唯一、回复哈希一致 |
| 列内状态（验证运行中） | `transport = web-compat`，发送后 `submitted`，回复进入会话（`text.replace` 至 202 字、`ended`），页面出现停止按钮后归空闲 |
| 未能覆盖 | 这次真实运行的**逐段流式时间线**没有逐帧记录下来（修复解析问题期间回复在 15 秒等待窗口内已完成）；流式增量、断线/未知、重载核对由 `tests/webpage.cjs`（假页面端到端）、`tests/chatSession.test.mjs`、`tests/chatManager.test.mjs` 覆盖。若需要真实逐帧流水记录，可再授权 1 次发送。 |

修复记录（真实站点与假页面不同）：SSR 阶段就已有输入框与消息节点，但此时点击会被丢弃或回滚 → 增加「已连接」与稳定期就绪判定；纯 `Event('input')` 不足以让 composer 接受发送 → 改用 `InputEvent(insertText)`；新版用户气泡带 sr-only「你：」前缀且无隐藏原文节点 → 提取改为气泡正文 `<p>`。

## 4. P1/P2 追加内容

| 项 | 说明 |
|---|---|
| 向上按需加载 | `chat:older`：每次一页 30 条，去重并入 `older`；无更多不再请求；整窗核对后丢弃旧页；列表向上翻页保持位置 |
| 分组提醒 | 组名旁：等待审批点、未读新消息数、进行中标记（仅依据已有快照，通知不含正文） |
| 整组批量切换 | 组右键菜单：切到轻量聊天 / 打开完整网页，带保护账号跳过清单与原因 |
| 状态总览（P2） | 侧栏「状态总览」：按分组列出每个账号的方式（休眠 / 完整网页 / 轻量聊天·模拟演练 / 轻量聊天·网页兼容）、聊天状态（在线、待核对、轮次状态、等待审批、投递未知、未读、错误）或网页状态（登录、生成中、草稿、上传、最新动态）、额度与更新时间；可「切到该列」 |
| 跨组搜索（P2） | 侧栏「跨组搜索」：主进程 `ChatManager.search` 搜索所有已连接列的实时窗口与向上翻页缓存，返回账号、角色、时间与高亮片段；点击结果跳到该账号所在分组。只查内存，不为搜索加载网页 |
| 附件/卡片提示（P2 第一版） | 消息带 `data-message-has-presentation` 时显示「含附件或卡片 · 在完整网页查看」，不在轻量列渲染附件 |

## 5. 测试命令与结果（本机 M1，最终复跑）

```bash
npm run typecheck                                                   # 通过
npm run build                                                       # 通过
node --test tests/pagePolicy.test.mjs tests/chatSession.test.mjs \
  tests/chatConfig.test.mjs tests/chatManager.test.mjs              # 33/33 通过
node_modules/.bin/electron tests/pages.cjs                          # PASS（原网页调度无回归）
node_modules/.bin/electron tests/chat.cjs                           # PASS（模拟通道：单列/混排/切组/整组切换/开关）
node_modules/.bin/electron tests/chat8.cjs                          # PASS（8 账号 2 组切组 20 次，0 账号 webview）
node_modules/.bin/electron tests/webpage.cjs                        # PASS（网页兼容通道：假页面流式/核对/释放/重载）
node_modules/.bin/electron tests/p2.cjs                             # PASS（状态总览、跨组搜索、跳转）
```

真实账号核对（只读，不发送）：通过 `WebpageChatTransport` + `ChatManager` 连接 Bob，确认上述用户消息唯一、回复一致、重载后仍一致。

## 6. 已知限制（不隐瞒）

- 网页兼容通道**不是轻量通道**：列可见期间常驻一个后台账号网页（隐藏 BrowserWindow，独立渲染进程），空闲/隐藏时销毁。没有做真实内存 A/B 对比；不能据此宣称达到 30% 内存下降目标。独立轻量通道仍无验证证据。
- 网页兼容依赖站点 DOM（`data-message-item` 等属性、状态面板「已连接」、「发送/停止」按钮、composer 结构）；站点改版会失效，届时列内显示未就绪原因并保留「打开完整网页」。
- 代码块等富文本在网页 `innerText` 里按渲染后的文本读出（例如代码围栏会变成语言标签和缩进文本），不等同于原始 Markdown；回复结束靠「停止按钮消失 + 1.2 秒稳定」启发式判定，`message.end` 仅表示本轮回复结束。
- 跨组搜索只覆盖当前主进程内存里已连接的会话窗口与翻页缓存，不持久化、不搜完整历史；状态总览的聊天状态也只反映各列最近一次快照。
- 系统级通知、真正附件渲染、虚拟滚动未做。
- 真实验证只在 Bob 一个账号做过 1 次；其他 7 个账号的轻量/网页兼容行为未做真实发送测试（模拟与假页面测试覆盖多账号）。
