# Muse Panel 真实只读预检与内存基线记录

日期：2026-12-17　｜　代码基线：`d18303b`（含 `allowWake` 只读开关、模拟内存/缓存采样脚本）　｜　范围：Muse Panel（Muse Bridge 未改动）

> 本文件区分**真实验收**与**隔离模拟基线**。真实账号只读预检没有发送任何消息；模拟内存结果不能替代真实账号/真实网页的 M1 A–E 对照。

## 1. 真实账号只读预检（禁用主动唤醒）

- 授权/范围：只读核对账号登录身份与数据面连通性；不发送聊天消息；不改正式 `config.json`；使用正式 App 数据目录下的 `persist:muse-<id>` 登录分区读取 Cookie。
- 脚本：[tests/real/lightweight-readonly.cjs](../tests/real/lightweight-readonly.cjs)（需先用 rolldown 将当前源码打成 harness，再以 Electron 运行；`allowWake: false`、`connectDelaysMs: [0,600,1200]`）。
- 环境：Apple M1 Max（arm64），macOS 27.0.1，Electron 44.7.2，Node v25.6.1。

### 1.1 身份预检（`POST /api/auth/check`，只读）

| 账号 | 名称 | 状态 | viewer 身份（脱敏 SHA 前 12 位） | session binding（脱敏 SHA 前 12 位） |
|---|---|---|---|---|
| `amv93y4tp` | yezhu-研究 | 200 | `eb95eda3000f` | `4f85354bab1c` |
| `amv941dau` | Allen-自动化 | 200 | `a42e6e99698d` | `41e6fd4b7cc0` |
| `amv943pa1` | Bob-Skills | 200 | `9d8c1f849af4` | `cd276568e5c5` |
| `amvbknyek` | Admin | **401（LOGIN_REQUIRED）** | — | — |
| `amxn9bxkz` | Carol | 200 | `f83a6dab3df6` | `ce2fa0a1dda9` |
| `amxn9c04g` | David | 200 | `d6b8fc9ec5b0` | `0f77128c3453` |
| `amxn9c0z1` | Emma | 200 | `ab9ed329bf87` | `7862131fda47` |
| `amxn9c1t5` | Frank | 200 | `df873c5ef5a8` | `45f967eee4a8` |

结论：7/8 账号登录态有效且**身份互不相同**（7 个唯一 viewer 身份）；Admin 需重新登录。未读取/未记录原始 `viewer_id` 或 Cookie。

### 1.2 数据面只读连接（禁用唤醒）

- 7 个已登录账号的 `/api/session?vm_state=live` 返回 `status=assigned`、`vm_state=UNKNOWN`；`/api/hatch/token` 可取到令牌，但 `wss://<vm>.metaaimv.com/` 连接均报 `GATEWAY_WS_ERROR`（VM 处于休眠/未就绪状态）。
- 只读模式结果：在线 **0/7**、订阅 ack **0**、历史读回 **0**；`wakeRequests=0`，`wake-disabled` 记录 21 次（7 账号 × 3 次连接尝试），`/api/hatch/vm/wake` 调用 **0**，`/chat/stream` 调用 **0**，未出现预期外网络路径；无发送、无正文/凭据日志。
- 判定：**本轮只读验收未通过数据面部分**，原因是 VM 休眠且按评审要求禁用主动唤醒；没有产生唤醒副作用。要在不违反只读要求的前提下继续真实多账号在线/历史/订阅验收，需要二者之一：① 用户明确授权主动唤醒 VM（会改动云端状态）；② 用户先打开正式 App/网页让对应账号 VM 活跃后再跑只读脚本。
- Admin（`amvbknyek`）需用户在 App 内重新登录后才能参与验收。

## 2. 隔离模拟内存基线（初步，非真实账号/网页）

- 脚本：[tests/memory-sim.cjs](../tests/memory-sim.cjs)　命令示例：`SCENARIO=S4 SETTLE_MS=4000 DURATION_MS=6000 node_modules/.bin/electron tests/memory-sim.cjs`
- 条件：隔离 `MUSE_PANEL_USER_DATA`，窗口 2202×1266，`lightChat.channel=simulated`，`memoryMode=2`，`warmPoolSize=-1`；无真实账号、无真实 Muse 网页（`S4MIX` 中 1 个为最小 mock 页面，仅用于观察 WebView 进程成本，不代表真实网页）。
- 口径：整棵进程树用 `footprint -j` 求和（主指标，物理内存占用）与 `ps` RSS 求和（含共享内存重复计算，仅参考）；每秒采样。每组 3 次，稳定值取 settle 4 秒后 6 秒采样；表中为 3 次运行的中位数，峰值为 3 次中最大值。

| 场景 | 说明 | 启动峰值 Footprint | 稳定 Footprint 中位数 | 稳定 Footprint 峰值 | 稳定 RSS 中位数 | 空闲 CPU 中位数 | WebView/聊天列 |
|---|---|---:|---:|---:|---:|---:|---:|
| S0 | 无账号（仅空面板） | 219.2 MiB | 191.3 MiB | 193.1 MiB | 471.0 MiB | 0.1% | 0 / 0 |
| S4 | 4 列轻量模拟聊天 | 291.6 MiB | 211.8 MiB | 266.3 MiB | 495.1 MiB | 0.9% | 0 / 4 |
| S8 | 8 账号 2 组、每 1 秒切组 | 343.2 MiB | 305.8 MiB | 344.3 MiB | 516.8 MiB | 2.7% | 0 / 4 |
| S4MIX | 3 列轻量模拟 + 1 个最小 mock 网页 | 321.6 MiB | 239.8 MiB | 302.8 MiB | 599.8 MiB | 0.1% | 1 / 3 |

- 60 秒 S8 连续切组冒烟（非 30 分钟/2 小时长测）：启动峰值 352.6 MiB，稳定 Footprint 中位数 311.7 MiB、末次 299.1 MiB，稳定 RSS 中位数 525.0 MiB，空闲 CPU 中位数 3.2%（每秒切组），WebView 0、聊天列 4；未观察到随切组持续增长。
- 结论：轻量聊天列不创建账号 WebView；4/8 列模拟聊天内存显著低于真实网页基线量级。**但这不是 M1 真实 A–E 对照**：缺少真实账号在线与真实 Muse 网页 A 组，也没有 30 分钟/2 小时长测，因此不能据此宣称「B 相对 A 降低 ≥30%」或给出正式验收结论。

## 3. 离线缓存 1000 次发送内存采样

- 脚本：[tests/memory-cache.mjs](../tests/memory-cache.mjs)（`node tests/memory-cache.mjs`，模拟网关，不发真实消息）
- 结果：1000 次已验证发送 + 1000 次未知发送后，Node `heapUsed` 峰值 13.3 MiB、末次 11.4 MiB，RSS 56.9 MiB；末次 `recs=200`、`seqByMessage=200`（上限 500）、`verified=200`、`unresolved=200`、`pending=0`、`pendingTextChars=0`、`pendingBaseline=0`。达到上限后条目数趋稳，已确认正文与基线已释放，最近未知项仍可按显式关联核对（见 `tests/lightweightTransport.test.mjs` #6）。

## 4. 需用户决定 / 下一步

1. **真实多账号在线/历史/订阅验收**：需用户明确是否授权主动唤醒沉睡 VM，或先在 App 中激活对应账号；Admin 需重新登录。授权范围内仍只做只读，不发送真实消息。
2. **真实 M1 A–E 内存对照**：在 VM 活跃且用户同意使用真实账号时按 §6 做每组 ≥3 次、30 分钟观察，再另做 2 小时长测；需记录物理内存、RSS、CPU、网页数、连接数与切换延迟。
3. **真实发送**：仍需逐条向用户确认目标、内容和次数；本轮未发送任何真实消息。
