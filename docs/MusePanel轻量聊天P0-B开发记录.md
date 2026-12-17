# Muse Panel 轻量聊天 P0-B 开发记录

日期：2026-12-17　｜　范围：仅 Muse Panel（P0-A 通信抽象 + 模拟状态机 → P0-B 单列轻量聊天接入）　｜　**Muse Bridge 未改动**

## 已完成

| 项 | 位置 | 说明 |
|---|---|---|
| 共享类型与开关判定 | `src/shared/chat.ts` | 事件/快照类型、`effectiveViewMode`（休眠 > 总开关 > `viewMode`） |
| 配置归一化（可单测） | `src/shared/config-normalize.ts` | 旧配置升级保留全部原字段；新增 `account.viewMode`（仅接受 `chat`）与 `rules.lightChat` |
| 账号展示方式 | `src/shared/types.ts`、`src/main/config.ts` | `viewMode` 缺省为网页；`lightChat = { enabled, channel }`，`channel` 为 `none / simulated / webpage`（默认 `simulated`；旧的 `simulate` 布尔值在归一化时迁移），旧配置行为不变 |
| 模拟演练通道 | `src/main/chat/simulated.ts` | 纯本机内存假会话：不联网、不开窗、不碰凭据；流式文本、工具进度、历史窗口、账号隔离 |
| 网页兼容通道（后续追加） | `src/main/chat/webpage.ts` | 真实账号但非轻量：后台隐藏窗口加载该账号完整 Muse 网页，DOM 观察消息与流式变化；详见 [验证记录](./MusePanel轻量聊天P1P2与真实账号验证记录.md) |
| 主进程会话管理器 | `src/main/chat/manager.ts` | `accountId` 串行队列、epoch 代次、历史核对、有进行中工作保留接收/空闲暂停、`unknown` 拒绝自动或隐式重发、清理与日志脱敏 |
| 受限 IPC | `src/main/index.ts`、`src/preload/panel.ts` | 仅 5 个操作（snapshot/subscribe/send/sync/verify）+ 快照推送；校验发送者窗口与账号存在 |
| 调度衔接 | `src/renderer/src/usePages.ts`、`AccountColumn.tsx` | 轻量聊天列不进网页挂载调度；「固定页面」只对网页生效；切回网页若页面有草稿/上传/生成中先探测并确认 |
| 聊天列界面 | `src/renderer/src/components/ChatColumn.tsx`、`chatDraft.ts`、`styles.css` | 列内聊天、流式与终态、本地发送状态与动作、待审批/工具提示、独立子任务区、草稿按账号保留、上翻不跟随并计数新消息、模拟演练横幅 |
| 设置开关 | `SettingsDialog.tsx` | 「轻量聊天（试验，P0）」开关与「试验通道」三段（关闭 / 模拟演练 / 网页兼容）；关闭总开关后所有账号回到完整网页，配置与登录分区不动 |
| 测试 | `tests/chatConfig.test.mjs`、`tests/chatManager.test.mjs`、`tests/chat.cjs`、`tests/chat8.cjs`、`tests/webpage.cjs`、`tests/p2.cjs`、`tests/chatSession.test.mjs`（+1） | 见下 |
| P1 向上翻页 | `manager.loadOlder` + `chat:older` | 每次一页 30 条，去重并入 `older`，不改实时窗口；无更多后不再请求；整窗核对后丢弃旧页 |
| P1 批量视图切换 | `App.switchGroupView`、组右键菜单 | 「本组切到轻量聊天 / 本组打开完整网页」；有草稿、上传中、生成中、待审批、未确认发送的账号默认跳过，并在确认框中逐条说明原因 |
| P1 分组提醒 | `App.chatAlerts`、`TabBar` | 组名旁显示等待审批点、未读新消息数、进行中标记；只依据已有快照，通知不含正文 |
| P1 已读锚点 | `ChatColumn.onSeen` → `App.chatSeen` | 可见时记录最新消息 ID，切走期间若仍有进行中接收，回来的新回复计为未读 |

## 交互

- 列头 ⚙ 菜单：「轻量聊天（模拟演练）」（网页模式下）/「打开完整网页」（聊天模式下），另有原有「工作 / 休眠 / 固定页面」。
- 休眠优先于模式：休眠中的账号无论 `viewMode` 都不加载网页也不连接聊天。
- 轻量聊天列不创建 `persist:muse-*` webview；切走时只暂停空闲订阅，有发送/回复进行中保留接收。
- 试验通道选「关闭」而账号仍选「轻量聊天」时，列内明确显示未启用原因 +「打开完整网页 / 重试」，不伪造内容；选「网页兼容」时列内固定显示「网页兼容通道 · 后台加载该账号完整网页（非轻量）」。

## 验证命令与结果（本机 M1，已复跑）

```bash
npm run typecheck                                                 # 通过
npm run build                                                     # 通过
node --test tests/pagePolicy.test.mjs tests/chatSession.test.mjs \
  tests/chatConfig.test.mjs tests/chatManager.test.mjs            # 29/29 通过
node_modules/.bin/electron tests/pages.cjs                        # PASS（原网页测试无回归）
node_modules/.bin/electron tests/chat.cjs                         # PASS（新增端到端，见下）
node_modules/.bin/electron tests/chat8.cjs                        # PASS（八账号两组装，切组 20 次零账号网页）
node_modules/.bin/electron tests/webpage.cjs                      # PASS（网页兼容通道：假页面端到端，流式增量/核对/释放）
node_modules/.bin/electron tests/p2.cjs                           # PASS（状态总览、跨组搜索、跳转分组）
```

`tests/chat.cjs` 使用隔离的 `MUSE_PANEL_USER_DATA` 与假 https 响应，覆盖：
1. 三个 `viewMode: chat` 账号不产生 webview，只有一个网页模式账号加载页面；聊天列带「模拟演练」横幅。
2. 只往 a0 发送含中文、换行与代码块的消息：流式回复只出现在 a0，其他聊天列不串号，终态显示「本轮回复结束」。
3. 切到空组再切回：草稿按账号保留、不串号，聊天记录仍在。
4. 列菜单切 a3 到完整网页生成 webview，再切回轻量聊天后卸载并恢复聊天列。
5. 设置关闭轻量聊天总开关：全部账号回到完整网页（4 个 webview）；重新开启后回到 3 聊天列 + 1 网页。
6. 试验通道选「关闭」：列内显示未启用原因与打开网页入口，不显示伪造消息；切回「模拟演练」后可再次连接。
7. 组右键「本组打开完整网页」：有草稿的 a1 被跳过并在确认框说明原因，其余切网页；再「本组切到轻量聊天」全部切回聊天列，最终 0 个 webview。

`tests/chat8.cjs`：8 个账号分两组全部轻量聊天，并发发送含中文消息，连续切组 20 次（含流式接收中），全程 0 个账号 webview、无残留进程，消息只进对应账号列。

## 已知限制 / 未完成

- **真实轻量通信仍未验证**：没有证据表明 Muse 提供无需账号网页的官方收发通道；真实发送 0 次，待用户单独授权后按《能力矩阵》里的清单实测。
- 模拟回复只是本地占位文本，不是真实模型输出，不得用于真实性验收。
- 模拟通道下的四列/八账号与 20 次切组已由端到端测试覆盖；**真实账号网页对照与真实轻量通道的资源/内存 A/B 尚未做**（需要用户授权真实账号与可用通道，且不得覆盖正式 App 或数据）。
- 未做：系统级后台通知（只做了组内提醒，避免默认展示正文）、附件预览、跨组搜索、状态总览、虚拟滚动（当前每列有界 30 条 + 向上分页）、真实额度轻量来源（沿用现有网页/离屏读取）。
- 消息正文不落盘，重启界面后聊天记录依赖通道重新同步；模拟通道的历史只在主进程内存中。
- 草稿只在渲染层内存（重启或重载界面清空），与 P0 约定一致；发送未核验前的输入副本保存在主进程 send 记录中。

## 回退

- 设置里关闭「轻量聊天（试验）」→ 所有账号按原网页逻辑加载，账号、登录分区、分组与其余配置不变。
- 或在 `config.json` 删掉 `rules.lightChat`、各账号的 `viewMode` 后重启，`normalizeConfig` 会回到默认值；无需卸载或清理分区。
