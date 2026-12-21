// 生产 LightweightChatTransport 经可注入模拟网关的回归测试（评审返工清单 P0/P1）。
// 不触真实网络/账号；所有事件均为脱敏样本。
import test from 'node:test'
import assert from 'node:assert/strict'
import { ChatManager } from '../src/main/chat/manager.ts'
import { ChatSession } from '../src/main/chat/session.ts'
import { LightweightChatTransport, CACHE_LIMITS } from '../src/main/chat/lightweight/transport.ts'
import { MockChatTransport } from '../src/main/chat/mock.ts'
import { MockGatewayHub, bytesOf, splitBytes, ndjson, httpJson } from './lightweightMockGateway.mjs'
import { createMemoryIdentityStore } from '../src/main/chat/identityStore.ts'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, ms = 1200, step = 5) {
  const end = Date.now() + ms
  let last
  for (;;) {
    try {
      last = await fn()
      if (last) return last
    } catch (e) {
      last = e
    }
    if (Date.now() > end) throw new Error('waitFor timeout: ' + String(last))
    await wait(step)
  }
}

function setup() {
  const hub = new MockGatewayHub()
  const transport = new LightweightChatTransport({
    identityProvider: (id) => hub.identity(id),
    createGateway: (id) => hub.createClient(id),
    reconnectDelayMs: 12,
    reconnectMaxDelayMs: 18,
    log: () => {}
  })
  const bindings = new Map()
  const origBind = transport.bind.bind(transport)
  transport.bind = async (id) => {
    const b = await origBind(id)
    bindings.set(id, b)
    return b
  }
  const manager = new ChatManager({
    channel: () => 'lightweight',
    createTransport: () => transport,
    onSnapshot: () => {}
  })
  return { hub, transport, manager, bindings }
}

const historyEvent = (name, messageId, text, seq, extra = {}, payload = {}) => ({
  event_name: name,
  message_id: messageId,
  display_text: text,
  seq,
  occurred_at_ms: seq,
  payload: { seq, ...payload },
  ...extra
})

// ---------- P0-1 ----------
test('#1 八路中文/Emoji/JSON 交错分块解码互不污染，单路断线重连后解码器重置', async () => {
  const { hub, transport, manager, bindings } = setup()
  const ids = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8']
  hub.setHistory('a1', [historyEvent('message.user', 'hist-1', '普通响应😀中文\n第二行', 1)])
  for (const id of ids) await manager.setVisible(id, true)
  await wait(15)

  const streams = ids.map((id, i) => {
    const records = [
      { type: 'event', event: 'message.user', payload: { message_id: `u-${i}`, display_text: `账号${i}：你好😀\n第二行"引号"`, seq: 10 + i }, seq: 1, ts_ms: 1 },
      { type: 'event', event: 'delta.message_start', payload: { message_id: `m-${i}`, reply_to_message_id: `u-${i}` }, seq: 2, ts_ms: 2 },
      { type: 'event', event: 'delta.text_append', payload: { message_id: `m-${i}`, text: `回复${i}：中文🙂与emoji🚀\n换行`, message_seq: 20 + i }, seq: 3, ts_ms: 3 },
      { type: 'event', event: 'delta.message_done', payload: { message_id: `m-${i}`, status: 'completed' }, seq: 4, ts_ms: 4 }
    ]
    const all = new Uint8Array(records.reduce((a, r) => a + ndjson(r).length, 0))
    let o = 0
    for (const r of records) {
      const b = ndjson(r)
      all.set(b, o)
      o += b.length
    }
    return splitBytes(all, [1, 2, 3, 5, 7])
  })

  // 交错推送每路的分块，期间穿插普通 JSON 响应读取
  let ordinaryChecked = false
  const maxLen = Math.max(...streams.map((s) => s.length))
  for (let k = 0; k < maxLen; k++) {
    for (let i = 0; i < ids.length; i++) {
      const chunk = streams[i][k]
      if (chunk) hub.pushRaw(ids[i], chunk)
    }
    if (k === 20 && !ordinaryChecked) {
      ordinaryChecked = true
      const hist = await transport.readHistory(bindings.get('a1'), {})
      assert.equal(hist.messages[0].text, '普通响应😀中文\n第二行')
      assert.ok(!hist.messages[0].text.includes('\uFFFD'))
    }
  }
  await wait(10)
  for (let i = 0; i < ids.length; i++) {
    const snap = manager.snapshot(ids[i])
    const user = snap.messages.find((m) => m.messageId === `u-${i}`)
    const assistant = snap.messages.find((m) => m.messageId === `m-${i}`)
    assert.equal(user?.text, `账号${i}：你好😀\n第二行"引号"`)
    assert.equal(assistant?.text, `回复${i}：中文🙂与emoji🚀\n换行`)
    assert.equal(assistant?.ended, true)
    assert.ok(!snap.messages.some((m) => m.text.includes('\uFFFD')), `账号${i} 出现替换字符`)
  }

  // 单路推入半截 UTF-8/JSON 后断线：重连后旧缓冲清空，新消息完整
  const partial = bytesOf(JSON.stringify({ type: 'event', event: 'message.user', payload: { message_id: 'stale-half', display_text: '半截中' } }) + '\n')
  // 截断在“中”的 UTF-8 字节中间
  const idx = partial.indexOf(0xe4)
  hub.pushRaw('a3', partial.slice(0, idx + 1))
  hub.disconnect('a3')
  await waitFor(() => manager.snapshot('a3').connection === 'offline')
  await waitFor(() => manager.snapshot('a3').connection === 'online')
  await waitFor(() => hub.activeSubscriptions('a3') === 1)
  hub.pushEvent('a3', 'message.user', { message_id: 'after-reconnect', display_text: '重连后中文😀', seq: 999 })
  await waitFor(() => manager.snapshot('a3').messages.some((m) => m.messageId === 'after-reconnect'))
  const snap3 = manager.snapshot('a3')
  assert.equal(snap3.messages.find((m) => m.messageId === 'after-reconnect')?.text, '重连后中文😀')
  assert.ok(!snap3.messages.some((m) => m.text.includes('\uFFFD')))
  assert.ok(!snap3.messages.some((m) => m.messageId === 'stale-half'))
  manager.dispose()
  transport.dispose()
})

// ---------- P0-2 ----------
test('#2 断线后完整历史修复半条回复；迟到的旧历史不回退新增量', async () => {
  const { hub, transport, manager } = setup()
  await manager.setVisible('bob', true)
  await waitFor(() => manager.snapshot('bob').messages.length === 0)

  hub.pushEvent('bob', 'message.user', { message_id: 'u1', display_text: '问题', seq: 1 })
  hub.pushEvent('bob', 'delta.message_start', { message_id: 'm1', reply_to_message_id: 'u1' }, { seq: 2 })
  hub.pushEvent('bob', 'delta.text_append', { message_id: 'm1', text: '半条', message_seq: 2 }, { seq: 3 })
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'm1' && m.text === '半条'))
  assert.equal(manager.snapshot('bob').messages.find((m) => m.messageId === 'm1').ended, false)

  hub.disconnect('bob')
  await waitFor(() => manager.snapshot('bob').connection === 'offline')
  hub.setHistory('bob', [
    historyEvent('message.user', 'u1', '问题', 1),
    historyEvent('message.assistant', 'm1', '半条已由服务端补全😀', 2, {}, { reply_to_message_id: 'u1', display_text_ready: true })
  ])
  await waitFor(() => {
    const m = manager.snapshot('bob').messages.find((x) => x.messageId === 'm1')
    return m && m.text === '半条已由服务端补全😀' && m.ended === true
  })
  const fixed = manager.snapshot('bob')
  assert.equal(fixed.connection, 'online')
  assert.equal(fixed.messages.filter((m) => m.messageId === 'm1').length, 1, '不能重复消息')
  assert.equal(fixed.messages.find((m) => m.messageId === 'm1').ended, true)

  // 旧历史晚于新增量到达：新增量不能被回退
  hub.pushEvent('bob', 'delta.message_start', { message_id: 'm2', reply_to_message_id: 'u2' })
  hub.pushEvent('bob', 'delta.text_append', { message_id: 'm2', text: '初', message_seq: 3 })
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'm2'))
  let releaseHistory
  const gate = new Promise((r) => (releaseHistory = r))
  hub.setHistoryHandler('bob', async () => {
    await gate
    return httpJson({
      ok: true,
      result: {
        channel: 'main',
        session_id: 'sess-main',
        transcript_revision: 2,
        chat_events: [historyEvent('message.assistant', 'm2', '初', 3, {}, { reply_to_message_id: 'u2', display_text_ready: false })]
      }
    })
  })
  const syncP = manager.sync('bob')
  await waitFor(() => hub.historyRequests.some((r) => r.accountId === 'bob' && r.init.path.includes('limit=30')))
  await wait(10)
  hub.pushEvent('bob', 'delta.text_append', { message_id: 'm2', text: '新增量', message_seq: 3 })
  await waitFor(() => manager.snapshot('bob').messages.find((m) => m.messageId === 'm2')?.text === '初新增量')
  releaseHistory()
  await syncP
  await wait(10)
  const after = manager.snapshot('bob').messages.find((m) => m.messageId === 'm2')
  assert.equal(after.text, '初新增量', '旧历史不能回退新增量')
  assert.equal(manager.snapshot('bob').messages.filter((m) => m.messageId === 'm2').length, 1)
  manager.dispose()
  transport.dispose()
})

test('#2 会话层版本合并：低版本旧历史不覆盖、不删除本地新消息', () => {
  const binding = { accountId: 'a', conversationId: 'main', epoch: 1 }
  const s = new ChatSession(binding)
  let seq = 0
  const apply = (payload) => s.apply({ ...binding, seq: ++seq, ...payload })
  apply({ event: 'history.synced', history: { messages: [], active: [], endedTurns: [] } })
  apply({ event: 'message.start', messageId: 'm1', revision: 1, at: 1, role: 'assistant', text: '半', ended: false, turnId: 'u1' })
  apply({ event: 'text.append', messageId: 'm1', revision: 2, text: '条新增', turnId: 'u1' })
  apply({ event: 'message.start', messageId: 'm2', revision: 1, at: 2, role: 'assistant', text: '本地新消息', ended: true, turnId: 'u2' })
  apply({
    event: 'history.synced',
    history: {
      messages: [{ messageId: 'm1', revision: 1, at: 1, role: 'assistant', text: '半', ended: false, turnId: 'u1' }],
      active: [],
      endedTurns: []
    }
  })
  assert.equal(s.messages.find((m) => m.messageId === 'm1').text, '半条新增')
  assert.ok(s.messages.some((m) => m.messageId === 'm2' && m.text === '本地新消息'), '旧历史不能误删本地新消息')
  assert.equal(s.sync, undefined)
})

// ---------- P0-3 ----------
test('#3 消息结束/整轮结束/任务完成分开判断，子任务不混入主回复', async () => {
  const { hub, transport, manager } = setup()
  await manager.setVisible('bob', true)
  await wait(10)
  hub.pushEvent('bob', 'message.user', { message_id: 'u1', display_text: '请处理', seq: 1 })
  hub.pushEvent('bob', 'delta.message_start', { message_id: 'm1', reply_to_message_id: 'u1' }, { seq: 2 })
  hub.pushEvent('bob', 'delta.text_append', { message_id: 'm1', text: '第一段', message_seq: 1 }, { seq: 3 })
  hub.pushEvent('bob', 'delta.tool_start', { message_id: 'm1', reply_to_message_id: 'u1', tool_call_id: 'tool1', name: 'search' }, { seq: 4 })
  hub.pushEvent('bob', 'delta.message_done', {
    message_id: 'm1', reply_to_message_id: 'u1', status: 'completed',
    transcript: { messages: [{ message_id: 'm1', content: '第一段' }] }
  }, { seq: 5 })
  await waitFor(() => manager.snapshot('bob').messages.find((m) => m.messageId === 'm1')?.ended === true)
  assert.notEqual(manager.snapshot('bob').turns.u1, '本轮回复结束', '工具运行中第一条气泡结束不能结束整轮')
  assert.equal(manager.snapshot('bob').turns.u1, '进行中')

  hub.pushEvent('bob', 'approvals.snapshot', { pending_approvals: [{ approval_id: 'ap1' }], turn_id: 'u1' }, { seq: 6 })
  await waitFor(() => manager.snapshot('bob').turns.u1 === '等待审批')
  assert.notEqual(manager.snapshot('bob').turns.u1, '本轮回复结束')

  hub.pushEvent('bob', 'delta.message_start', { message_id: 'sub1', role: 'subtask', reply_to_message_id: 'u1' }, { seq: 7 })
  hub.pushEvent('bob', 'delta.text_append', { message_id: 'sub1', text: '子任务正文😀', message_seq: 2 }, { seq: 8 })
  await waitFor(() => manager.snapshot('bob').subtasks.some((m) => m.messageId === 'sub1' && m.text === '子任务正文😀'))
  const withSub = manager.snapshot('bob')
  assert.ok(!withSub.messages.some((m) => m.text.includes('子任务正文')), '子任务正文不能混入主回复')
  assert.equal(withSub.messages.find((m) => m.messageId === 'm1').text, '第一段')

  hub.pushEvent('bob', 'approvals.snapshot', { pending_approvals: [] }, { seq: 9 })
  hub.pushEvent('bob', 'delta.tool_done', { message_id: 'm1', reply_to_message_id: 'u1', tool_call_id: 'tool1' }, { seq: 10 })
  hub.pushEvent('bob', 'delta.message_done', {
    message_id: 'sub1', status: 'completed',
    transcript: { messages: [{ message_id: 'sub1', content: '子任务正文😀' }] }
  }, { seq: 11 })
  await waitFor(() => manager.snapshot('bob').subtasks.find((m) => m.messageId === 'sub1')?.ended === true)
  await waitFor(() => manager.snapshot('bob').active.length === 0)
  assert.equal(manager.snapshot('bob').turns.u1, '等待后续', '缺少整轮结束证据时显示等待后续')

  hub.pushEvent('bob', 'delta.message_start', { message_id: 'm2', reply_to_message_id: 'u1' }, { seq: 12 })
  hub.pushEvent('bob', 'delta.text_append', { message_id: 'm2', text: '最终答复', message_seq: 3 }, { seq: 13 })
  hub.pushEvent('bob', 'delta.message_done', {
    message_id: 'm2', reply_to_message_id: 'u1', status: 'completed',
    transcript: { messages: [{ message_id: 'm2', content: '最终答复' }] }
  }, { seq: 14 })
  await waitFor(() => manager.snapshot('bob').turns.u1 === '本轮回复结束')
  const final = manager.snapshot('bob')
  assert.equal(final.messages.find((m) => m.messageId === 'm1').text, '第一段')
  assert.equal(final.messages.find((m) => m.messageId === 'm2').text, '最终答复')
  assert.ok(!final.messages.some((m) => m.role === 'subtask'))

  // 任务完成信号可结束整轮（仍需无在途气泡/工具/审批）
  hub.pushEvent('bob', 'delta.message_start', { message_id: 'm4', reply_to_message_id: 'u3' }, { seq: 18 })
  hub.pushEvent('bob', 'delta.text_append', { message_id: 'm4', text: '任务处理中', message_seq: 5 }, { seq: 19 })
  hub.pushEvent('bob', 'task.status', { task_id: 'task1', status: 'running', reply_to_message_id: 'u3' }, { seq: 20 })
  hub.pushEvent('bob', 'delta.message_done', {
    message_id: 'm4', reply_to_message_id: 'u3', status: 'completed',
    transcript: { messages: [{ message_id: 'm4', content: '任务处理中' }] }
  }, { seq: 21 })
  await waitFor(() => manager.snapshot('bob').messages.find((m) => m.messageId === 'm4')?.ended === true)
  assert.notEqual(manager.snapshot('bob').turns.u3, '本轮回复结束')
  hub.pushEvent('bob', 'task.status', { task_id: 'task1', status: 'completed', reply_to_message_id: 'u3' }, { seq: 22 })
  await waitFor(() => manager.snapshot('bob').turns.u3 === '本轮回复结束')

  // 中断状态：气泡结束但轮次不标「本轮回复结束」
  hub.pushEvent('bob', 'delta.message_start', { message_id: 'm3', reply_to_message_id: 'u2' }, { seq: 15 })
  hub.pushEvent('bob', 'delta.text_append', { message_id: 'm3', text: '半条', message_seq: 4 }, { seq: 16 })
  hub.pushEvent('bob', 'delta.message_done', { message_id: 'm3', reply_to_message_id: 'u2', status: 'interrupted' }, { seq: 17 })
  await waitFor(() => manager.snapshot('bob').messages.find((m) => m.messageId === 'm3')?.ended === true)
  assert.notEqual(manager.snapshot('bob').turns.u2, '本轮回复结束')

  manager.dispose()
  transport.dispose()
})

// ---------- P0-4 ----------
test('#4 登录身份/主会话核对：改登他人后旧列不能发送，旧数据不进入新身份', async () => {
  const { hub, transport, manager } = setup()
  hub.setIdentity('bob', { userId: 'owner-bob', conversationId: 'main' })
  await manager.setVisible('bob', true)
  await wait(10)
  hub.pushEvent('bob', 'message.user', { message_id: 'old-bob', display_text: 'Bob 旧消息', seq: 1 })
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'old-bob'))
  assert.equal(manager.snapshot('bob').identity, 'owner-bob')

  // Bob 分区改登 Allen
  hub.setIdentity('bob', { userId: 'owner-allen', conversationId: 'main' })
  const beforeSends = hub.streamRequests.length
  const r = await manager.send('bob', '以 Allen 身份发送')
  assert.equal(r.ok, false)
  assert.match(r.error, /IDENTITY_MISMATCH/)
  assert.equal(hub.streamRequests.length, beforeSends, '身份不符时不得向网关提交发送')
  assert.equal(r.snapshot.sends.at(-1).phase, 'failed-before-submit')

  // 重绑时身份变化：隔离旧会话数据，拒绝新身份沿用旧列
  await manager.setVisible('bob', false)
  const after = await manager.setVisible('bob', true)
  assert.equal(after.available, false)
  assert.match(after.reason, /身份|IDENTITY_MISMATCH/)
  assert.equal(after.messages.length, 0, '旧会话数据不能进入新身份')
  assert.equal(after.messages.some((m) => m.messageId === 'old-bob'), false)
  await waitFor(() => hub.activeSubscriptions('bob') === 0)

  // 无法核对身份：明确暂停，不冒充本地 accountId
  hub.setIdentity('carol', { userId: '', conversationId: 'main' })
  const carol = await manager.setVisible('carol', true)
  assert.equal(carol.available, false)
  assert.match(carol.reason, /身份|IDENTITY/)
  assert.equal(hub.activeSubscriptions('carol'), 0)

  // 主会话标识变化同样阻断
  hub.setIdentity('dave', { userId: 'owner-dave', conversationId: 'main' })
  await manager.setVisible('dave', true)
  await wait(10)
  hub.setIdentity('dave', { userId: 'owner-dave', conversationId: 'other' })
  await manager.setVisible('dave', false)
  const dave = await manager.setVisible('dave', true)
  assert.equal(dave.available, false)
  assert.match(dave.reason, /会话|CONVERSATION_CHANGED/)
  manager.dispose()
  transport.dispose()
})

// ---------- P0-5 ----------
test('#5 同文消息只记候选：响应先到/订阅先到/响应丢失/ID 冲突不误认本机投递', async () => {
  const { hub, transport, manager } = setup()
  const SAME = '好的，继续'

  // 场景 A：订阅先到（另一设备同文），随后响应返回本机 ID
  await manager.setVisible('bob', true)
  await wait(10)
  let nodeBob = ''
  let resolveBob
  hub.setStreamHandler('bob', async (init) => {
    nodeBob = init.body.node_id
    return new Promise((r) => (resolveBob = r))
  })
  const sendA = manager.send('bob', SAME)
  await waitFor(() => hub.streamRequests.some((r) => r.accountId === 'bob'))
  hub.pushEvent('bob', 'message.user', { message_id: 'u-phone', display_text: SAME, node_id: 'phone-node' })
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'u-phone'))
  assert.equal(manager.snapshot('bob').sends.at(-1).phase, 'submitted', '同文但无明确关联不能确认本机投递')
  resolveBob(httpJson({ message_id: 'u-local', session_id: 'sess-main' }))
  const ra = await sendA
  assert.equal(ra.ok, true)
  assert.equal(manager.snapshot('bob').sends.at(-1).phase, 'verified')
  assert.equal(manager.snapshot('bob').sends.at(-1).messageId, 'u-local')
  hub.pushEvent('bob', 'message.user', { message_id: 'u-local', display_text: SAME, node_id: nodeBob })
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'u-local'))
  const snapA = manager.snapshot('bob')
  assert.equal(snapA.messages.find((m) => m.messageId === 'u-local').sendId, snapA.sends.at(-1).sendId)
  assert.equal(snapA.messages.find((m) => m.messageId === 'u-phone').sendId, undefined, '不能把另一设备消息标成本机投递')

  // 场景 B：订阅先到（明确 node_id 匹配），响应丢失/500 仍保持已确认
  await manager.setVisible('eve', true)
  await wait(10)
  let nodeEve = ''
  let resolveEve
  hub.setStreamHandler('eve', async (init) => {
    nodeEve = init.body.node_id
    return new Promise((r) => (resolveEve = r))
  })
  const sendB = manager.send('eve', SAME)
  await waitFor(() => hub.streamRequests.some((r) => r.accountId === 'eve'))
  hub.pushEvent('eve', 'message.user', { message_id: 'u-eve-local', display_text: SAME, node_id: nodeEve })
  await waitFor(() => manager.snapshot('eve').sends.at(-1)?.phase === 'verified')
  assert.equal(manager.snapshot('eve').sends.at(-1).messageId, 'u-eve-local')
  resolveEve(httpJson({ error: 'response-lost' }, 500))
  await sendB

  // 场景 C：响应丢失 + 另一设备同文（无明确关联）→ 保持未知，历史同文也不能确认
  await manager.setVisible('frank', true)
  await wait(10)
  let firstNode = ''
  hub.setStreamHandler('frank', async (init) => {
    if (!firstNode) firstNode = init.body.node_id
    hub.pushEvent('frank', 'message.user', { message_id: 'u-frank-phone', display_text: SAME })
    return httpJson({ error: 'lost' }, 500)
  })
  const rc = await manager.send('frank', SAME)
  assert.equal(rc.ok, false)
  assert.equal(manager.snapshot('frank').sends.at(-1).phase, 'unknown')
  hub.setHistory('frank', [historyEvent('message.user', 'u-frank-phone', SAME, 1)])
  await manager.verify('frank', manager.snapshot('frank').sends.at(-1).sendId)
  assert.equal(manager.snapshot('frank').sends.at(-1).phase, 'unknown', '正文相同不足以核对为已投递')

  // 场景 D：ID 冲突——候选来自另一设备同文，响应 ID 才是本机
  await manager.setVisible('gina', true)
  await wait(10)
  let resolveGina
  let ginaNode = ''
  hub.setStreamHandler('gina', async (init) => {
    ginaNode = init.body.node_id
    return new Promise((r) => (resolveGina = r))
  })
  const sendD = manager.send('gina', SAME)
  await waitFor(() => hub.streamRequests.some((r) => r.accountId === 'gina'))
  hub.pushEvent('gina', 'message.user', { message_id: 'u-gina-phone', display_text: SAME })
  await waitFor(() => manager.snapshot('gina').messages.some((m) => m.messageId === 'u-gina-phone'))
  resolveGina(httpJson({ message_id: 'u-gina-local', session_id: 'sess-main' }))
  await sendD
  assert.equal(manager.snapshot('gina').sends.at(-1).messageId, 'u-gina-local')
  hub.pushEvent('gina', 'message.user', { message_id: 'u-gina-local', display_text: SAME, node_id: ginaNode })
  await waitFor(() => manager.snapshot('gina').messages.some((m) => m.messageId === 'u-gina-local'))
  const snapD = manager.snapshot('gina')
  assert.equal(snapD.messages.find((m) => m.messageId === 'u-gina-local').sendId, snapD.sends.at(-1).sendId)
  assert.equal(snapD.messages.find((m) => m.messageId === 'u-gina-phone').sendId, undefined)

  // 场景 E：切组/断线后重新打开仍可核对未知项（历史带回明确 node_id）
  await manager.setVisible('hank', true)
  await wait(10)
  let hankNode = ''
  hub.setStreamHandler('hank', async (init) => {
    hankNode = init.body.node_id
    return httpJson({ channel: 'main' })
  })
  const re = await manager.send('hank', '稍后核对')
  assert.equal(re.ok, false)
  const hankSend = manager.snapshot('hank').sends.at(-1)
  assert.equal(hankSend.phase, 'unknown')
  await manager.setVisible('hank', false)
  await waitFor(() => hub.activeSubscriptions('hank') === 0)
  hub.setHistory('hank', [
    historyEvent('message.user', 'u-hank-found', '稍后核对', 1, {}, { node_id: hankNode })
  ])
  await manager.setVisible('hank', true)
  await waitFor(() => manager.snapshot('hank').sends.at(-1)?.phase === 'verified')
  assert.equal(manager.snapshot('hank').sends.at(-1).messageId, 'u-hank-found')
  manager.dispose()
  transport.dispose()
})

// ---------- P1-6 ----------
test('#6 1000 次发送与反复翻页：缓存有上限并趋稳，已确认正文/基线释放，未知项仍可核对', async () => {
  const hub = new MockGatewayHub()
  const transport = new LightweightChatTransport({
    identityProvider: (id) => hub.identity(id),
    createGateway: (id) => hub.createClient(id),
    reconnectDelayMs: 10,
    reconnectMaxDelayMs: 10,
    log: () => {}
  })
  // 1000 次均成功确认 + 订阅回显用户消息
  const b1 = await transport.bind('acc1')
  hub.setStreamHandler('acc1', async (init) => {
    hub.msgSeq++
    const id = `u${hub.msgSeq}`
    hub.pushEvent('acc1', 'message.user', { message_id: id, display_text: init.body.items[0].text, seq: hub.msgSeq })
    return httpJson({ message_id: id, session_id: 'sess-main' })
  })
  transport.subscribe(b1, () => {})
  await wait(10)
  for (let i = 0; i < 1000; i++) {
    await transport.send(b1, {
      accountId: 'acc1', conversationId: 'main', epoch: b1.epoch,
      sendId: 's' + i, localId: 'local:s' + i, text: '消息文本' + i, phase: 'observed'
    })
  }
  await wait(10)
  const st1 = transport.debugStats()
  assert.ok(st1.recs <= CACHE_LIMITS.recs, `recs=${st1.recs}`)
  assert.ok(st1.seqByMessage <= CACHE_LIMITS.seqByMessage, `seq=${st1.seqByMessage}`)
  assert.ok(st1.verified <= CACHE_LIMITS.verified, `verified=${st1.verified}`)
  assert.equal(st1.pending, 0)
  assert.equal(st1.pendingTextChars, 0, '已确认发送正文应释放')
  assert.equal(st1.pendingBaseline, 0, '已确认发送基线应释放')

  // 1000 次离线未知：只保留有界的最小未知记录，最近未知项仍可用明确关联核对
  const b2 = await transport.bind('acc2')
  transport.subscribe(b2, () => {})
  await wait(10)
  hub.setStreamHandler('acc2', async () => httpJson({ error: 'offline' }, 503))
  for (let i = 0; i < 1000; i++) {
    await transport
      .send(b2, {
        accountId: 'acc2', conversationId: 'main', epoch: b2.epoch,
        sendId: 'u-s' + i, localId: 'local:u:' + i, text: '离线消息' + i, phase: 'observed'
      })
      .catch(() => {})
  }
  await wait(10)
  const st2 = transport.debugStats()
  assert.ok(st2.unresolved <= CACHE_LIMITS.unresolved, `unresolved=${st2.unresolved}`)
  assert.ok(st2.pending <= CACHE_LIMITS.unresolved, `pending=${st2.pending}`)
  assert.equal(st2.pendingTextChars, 0, '未知项不保留正文大对象')
  assert.equal(st2.pendingBaseline, 0, '未知项不保留基线集合')
  const nodeAcc2 = hub.streamRequests.find((r) => r.accountId === 'acc2')?.nodeId
  hub.setHistory('acc2', [
    historyEvent('message.user', 'u-late', '离线消息999', 1, {}, { node_id: nodeAcc2 })
  ])
  const found = await transport.verify(b2, 'u-s999')
  assert.equal(found, 'u-late', '最近未知项仍可核对')
  assert.equal(await transport.verify(b2, 'u-s0'), undefined, '超出上限的最旧未知项已淘汰')
  transport.dispose()

  // 反复向上翻页：older 缓存达到上限后停止，不再无限增长
  const mock = new MockChatTransport()
  const bm = await mock.bind('m1')
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    messageId: 'm' + i, revision: 1, at: i, role: i % 2 ? 'assistant' : 'user', text: '消息 ' + i, ended: true
  }))
  mock.seed(bm, { messages: rows, active: [], endedTurns: [] })
  const manager = new ChatManager({ channel: () => 'simulated', createTransport: () => mock, onSnapshot: () => {} })
  await manager.setVisible('m1', true)
  for (let i = 0; i < 25; i++) await manager.loadOlder('m1')
  const snap = manager.snapshot('m1')
  assert.ok(snap.older.length <= 300, `older=${snap.older.length}`)
  assert.equal(snap.hasMoreHistory, false)
  assert.equal(snap.messages.length, 30)
  manager.dispose()
})

test('#6 会话层限制发送缓存、已确认项释放正文，未知项保留原文', () => {
  const binding = { accountId: 'a', conversationId: 'main', epoch: 1 }
  const s = new ChatSession(binding)
  let seq = 0
  const apply = (payload) => s.apply({ ...binding, seq: ++seq, ...payload })
  const sendIds = []
  for (let i = 0; i < 200; i++) {
    const send = s.observe('正文'.repeat(30) + i)
    sendIds.push(send.sendId)
    apply({ event: 'send.submitted', sendId: send.sendId })
  }
  apply({ event: 'connection.changed', state: 'offline' }) // 在途发送全部转 unknown
  const unknown = s.observe('待核对的未知正文')
  apply({ event: 'send.submitted', sendId: unknown.sendId })
  apply({ event: 'send.unknown', sendId: unknown.sendId })
  apply({ event: 'connection.changed', state: 'online' })
  const messages = Array.from({ length: 200 }, (_, i) => ({
    messageId: 'm' + i, revision: 1, at: i, role: 'user', text: 'x', ended: true, sendId: sendIds[i]
  }))
  apply({ event: 'history.synced', history: { messages, active: [], endedTurns: [] } })
  assert.ok(s.sends.length <= 121, `sends=${s.sends.length}`)
  const confirmed = s.sends.filter((x) => x.phase === 'verified')
  assert.ok(confirmed.every((x) => x.text === ''), '已确认发送正文应释放')
  const unknownRow = s.sends.find((x) => x.phase === 'unknown')
  assert.ok(unknownRow, '未确认发送仍保留')
  assert.equal(unknownRow.text, '待核对的未知正文')
})

// ---------- P1-7 ----------
test('#7 后台完成后回收连接；重连历史失败清理旧连接；反复切组/断线/关窗资源可回落', async () => {
  const { hub, transport, manager } = setup()
  // 后台任务完成后回收
  await manager.setVisible('bob', true)
  await wait(10)
  hub.pushEvent('bob', 'delta.message_start', { message_id: 'm1', reply_to_message_id: 'u1' })
  hub.pushEvent('bob', 'delta.text_append', { message_id: 'm1', text: '后台流式' })
  hub.pushEvent('bob', 'delta.tool_start', { message_id: 'm1', reply_to_message_id: 'u1', tool_call_id: 't1', name: 'run' })
  await waitFor(() => manager.snapshot('bob').active.length === 1)
  const hidden = await manager.setVisible('bob', false)
  assert.equal(hidden.available, true)
  assert.equal(hub.activeSubscriptions('bob'), 1, '进行中任务保留接收状态')
  hub.pushEvent('bob', 'delta.message_done', {
    message_id: 'm1', reply_to_message_id: 'u1', status: 'completed',
    transcript: { messages: [{ message_id: 'm1', content: '后台流式' }] }
  })
  await waitFor(() => manager.snapshot('bob').messages.find((m) => m.messageId === 'm1')?.ended === true)
  assert.equal(hub.activeSubscriptions('bob'), 1, '工具仍在运行时不释放')
  hub.pushEvent('bob', 'delta.tool_done', { message_id: 'm1', reply_to_message_id: 'u1', tool_call_id: 't1' })
  await waitFor(() => hub.activeSubscriptions('bob') === 0)
  await waitFor(() => hub.activeClients('bob') === 0)
  assert.equal(transport.debugStats().clients, 0)
  assert.equal(manager.snapshot('bob').messages.find((m) => m.messageId === 'm1').ended, true)

  // 重连：连接成功但历史读取失败 -> 旧连接清理，重试后单账号只有一个订阅
  await manager.setVisible('bob2', true)
  await wait(10)
  let failHistory = false
  hub.setHistoryHandler('bob2', async () => {
    if (failHistory) {
      failHistory = false
      return httpJson({ ok: false }, 500)
    }
    return httpJson({ ok: true, result: { channel: 'main', session_id: 'sess-main', transcript_revision: 1, chat_events: [] } })
  })
  failHistory = true
  hub.disconnect('bob2')
  await waitFor(() => manager.snapshot('bob2').connection === 'online' && hub.activeSubscriptions('bob2') === 1)
  await wait(20)
  assert.equal(hub.activeSubscriptions('bob2'), 1, '重试成功后只有一个有效订阅')
  assert.equal(hub.activeClients('bob2'), 1)
  hub.pushEvent('bob2', 'message.user', { message_id: 'b2-u', display_text: '恢复后消息', seq: 1 })
  await waitFor(() => manager.snapshot('bob2').messages.some((m) => m.messageId === 'b2-u' && m.text === '恢复后消息'))

  // 反复切组/断线 20 次 + 关窗 suspendAll：连接/订阅/缓存可回落
  await manager.setVisible('cyc', true)
  await wait(10)
  for (let i = 0; i < 20; i++) {
    await manager.setVisible('cyc', true)
    if (i % 3 === 0) hub.disconnect('cyc')
    await manager.setVisible('cyc', false)
    await wait(i % 3 === 0 ? 20 : 2)
    assert.ok(hub.activeSubscriptions('cyc') <= 1, `第 ${i} 轮订阅数异常`)
  }
  await manager.setVisible('cyc', true)
  await waitFor(() => hub.activeSubscriptions('cyc') === 1)
  manager.suspendAll() // 模拟 macOS 主窗口关闭后进程仍驻留
  await wait(5)
  assert.equal(hub.activeSubscriptions(), 0, '关窗后全部订阅释放')
  assert.equal(hub.activeClients(), 0, '关窗后全部连接释放')
  const ds = transport.debugStats()
  assert.equal(ds.clients, 0)
  assert.equal(ds.listeners, 0)
  assert.equal(ds.timers, 0)
  // 窗口重新打开后按需恢复，旧连接迟到事件不进入新会话
  const resumed = await manager.setVisible('cyc', true)
  await waitFor(() => manager.snapshot('cyc').connection === 'online')
  assert.equal(hub.activeSubscriptions('cyc'), 1)
  hub.pushEvent('cyc', 'message.user', { message_id: 'cyc-after', display_text: '重开消息', seq: 99 })
  await waitFor(() => manager.snapshot('cyc').messages.some((m) => m.messageId === 'cyc-after'))
  assert.equal(hub.activeSubscriptions('cyc'), 1, '恢复后仍只有一个订阅')
  assert.ok(resumed.available)
  manager.dispose()
  transport.dispose()
  await wait(10)
  assert.equal(hub.activeSubscriptions(), 0)
  assert.equal(hub.activeClients(), 0)
})

test('只读模式 allowWake=false 连接失败不请求唤醒 VM', async () => {
  const { GatewayClient } = await import('../src/main/chat/lightweight/gateway.ts')
  const calls = []
  const logs = []
  const client = new GatewayClient({
    allowWake: false,
    connectDelaysMs: [0, 1, 1],
    fetchJson: async (path) => {
      calls.push(path)
      return { status: 200, json: {} }
    },
    log: (kind) => logs.push(kind)
  })
  await assert.rejects(() => client.connect(), /GATEWAY_NO_VM|GATEWAY_UNREACHABLE/)
  assert.ok(!calls.some((p) => p.includes('/api/hatch/vm/wake')), '只读模式不得调用唤醒接口')
  assert.ok(logs.includes('wake-disabled'))
  assert.equal(client.wakeRequests, 0)
})

// ---------- P1: 停止生成 / 心跳 / 设备标识持久化 / 附件元数据 ----------
test('P1 停止生成、心跳与设备标识持久化', async () => {
  const os = await import('node:os')
  const fs = await import('node:fs')
  const path = await import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-lw-p1-'))
  const store = path.join(dir, 'devices.json')
  const hub = new MockGatewayHub()
  const makeTransport = () =>
    new LightweightChatTransport({
      identityProvider: (id) => hub.identity(id),
      createGateway: (id) => hub.createClient(id),
      heartbeatMs: 25,
      deviceStorePath: store,
      log: () => {}
    })
  const t1 = makeTransport()
  const b1 = await t1.bind('acc1')
  t1.subscribe(b1, () => {})
  await wait(80)
  assert.ok(hub.pingRequests >= 1, '连接期间应发送心跳 /api/ping')
  const cancelled = await t1.cancel(b1)
  assert.equal(cancelled, true)
  assert.equal(hub.cancelRequests?.length, 1)
  assert.equal(hub.cancelRequests[0].body && Object.keys(hub.cancelRequests[0].body).length, 0)
  t1.dispose()
  assert.equal(t1.debugStats().timers, 0, 'dispose 后不应残留心跳/重连定时器')

  // 设备标识持久化：同一账号跨 transport 复用，不同账号不同
  const t2 = makeTransport()
  const b2 = await t2.bind('acc1')
  assert.equal(b2.accountId, 'acc1')
  await t2.send(b2, {
    accountId: 'acc1', conversationId: 'main', epoch: b2.epoch,
    sendId: 'dev-s1', localId: 'local:dev-s1', text: '设备标识测试', phase: 'observed'
  })
  const firstNode = hub.streamRequests.at(-1).nodeId
  assert.ok(firstNode)
  t2.dispose()
  const t3 = makeTransport()
  const b3 = await t3.bind('acc1')
  await t3.send(b3, {
    accountId: 'acc1', conversationId: 'main', epoch: b3.epoch,
    sendId: 'dev-s2', localId: 'local:dev-s2', text: '设备标识测试2', phase: 'observed'
  })
  const secondNode = hub.streamRequests.at(-1).nodeId
  assert.equal(secondNode, firstNode, '同一账号 node_id 应持久复用')
  const bOther = await t3.bind('acc2')
  await t3.send(bOther, {
    accountId: 'acc2', conversationId: 'main', epoch: bOther.epoch,
    sendId: 'dev-s3', localId: 'local:dev-s3', text: '设备标识测试3', phase: 'observed'
  })
  assert.notEqual(hub.streamRequests.at(-1).nodeId, firstNode, '不同账号 node_id 应隔离')
  t3.dispose()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('P1 附件/卡片元数据：presentation 事件与历史 resources/presentations 提取', async () => {
  const { hub, transport, manager } = setup()
  await manager.setVisible('bob', true)
  await wait(10)
  hub.pushEvent('bob', 'delta.message_start', { message_id: 'm1', reply_to_message_id: 'u1' })
  hub.pushEvent('bob', 'delta.text_append', { message_id: 'm1', text: '看这张图和文件' }, { seq: 2 })
  hub.pushEvent('bob', 'delta.presentation', {
    message_id: 'm1',
    kind: 'image',
    data: { type: 'image', title: '架构图.png', mime_type: 'image/png', size_bytes: 2048, url: 'https://cdn.example.com/a.png' }
  })
  await waitFor(() => {
    const m = manager.snapshot('bob').messages.find((x) => x.messageId === 'm1')
    return m?.attachments?.length === 1
  })
  const m1 = manager.snapshot('bob').messages.find((x) => x.messageId === 'm1')
  assert.equal(m1.hasAttachment, true)
  assert.deepEqual(m1.attachments[0], { kind: 'image', title: '架构图.png', mime: 'image/png', sizeBytes: 2048, host: 'cdn.example.com' })
  assert.equal(m1.text, '看这张图和文件')

  // 历史记录中的 resources / presentations
  hub.setHistory('bob', [
    historyEvent('message.user', 'u2', '带附件消息', 1, {}, {
      resources: [{ kind: 'file', name: '报告.pdf', mime_type: 'application/pdf', size: 4096, url: 'https://files.example.com/r.pdf' }],
      presentations: [{ type: 'card', title: '结果卡片' }]
    }),
    historyEvent('message.assistant', 'm1', '看这张图和文件', 2, {}, { reply_to_message_id: 'u1' })
  ])
  await manager.sync('bob')
  const u2 = manager.snapshot('bob').messages.find((x) => x.messageId === 'u2')
  assert.ok(u2)
  assert.equal(u2.hasAttachment, true)
  assert.equal(u2.attachments.length, 2)
  assert.equal(u2.attachments[0].kind, 'file')
  assert.equal(u2.attachments[0].title, '报告.pdf')
  assert.equal(u2.attachments[1].kind, 'card')
  assert.equal(u2.attachments[1].title, '结果卡片')
  manager.dispose()
  transport.dispose()
})

test('P1 发送附件：/chat/stream items 携带 text/image/file，成功后清空待发附件', async () => {
  const { hub, transport, manager } = setup()
  await manager.setVisible('bob', true)
  await wait(10)
  const a1 = await manager.addAttachment('bob', { name: '图.png', mime: 'image/png', size: 5, dataBase64: 'aGVsbG8=' })
  assert.equal(a1.ok, true)
  const a2 = await manager.addAttachment('bob', { name: '文档.pdf', mime: 'application/pdf', size: 6, dataBase64: 'd29ybGQ=' })
  assert.equal(a2.ok, true)
  assert.equal(manager.snapshot('bob').pendingAttachments.length, 2)
  const r = await manager.send('bob', '看附件')
  assert.equal(r.ok, true)
  const body = hub.streamRequests.at(-1).body
  assert.equal(body.items.length, 3)
  assert.deepEqual(body.items[0], { type: 'text', text: '看附件' })
  assert.deepEqual(body.items[1], { type: 'image', mime_type: 'image/png', data_base64: 'aGVsbG8=', filename: '图.png' })
  assert.deepEqual(body.items[2], { type: 'file', mime_type: 'application/pdf', data_base64: 'd29ybGQ=', filename: '文档.pdf' })
  assert.equal(manager.snapshot('bob').pendingAttachments.length, 0, '发送成功后应清空待发附件')
  manager.dispose()
  transport.dispose()
})

test('P1 Markdown 卡片元数据与交互选项提取', async () => {
  const { hub, transport, manager } = setup()
  await manager.setVisible('bob', true)
  await wait(10)
  hub.pushEvent('bob', 'delta.message_start', { message_id: 'm-md', reply_to_message_id: 'u1' })
  hub.pushEvent('bob', 'delta.text_append', { message_id: 'm-md', text: '文档和选项' }, { seq: 2 })
  hub.pushEvent('bob', 'delta.presentation', {
    message_id: 'm-md', kind: 'markdown',
    data: { type: 'markdown', title: '说明.md', content: '# 标题\n正文内容' }
  })
  hub.pushEvent('bob', 'delta.presentation', {
    message_id: 'm-md', kind: 'card',
    data: { type: 'card', title: '请选择方案', options: [{ label: '方案 A', description: '较快' }, { label: '方案 B' }] }
  })
  await waitFor(() => (manager.snapshot('bob').messages.find((m) => m.messageId === 'm-md')?.attachments?.length ?? 0) === 2)
  const atts = manager.snapshot('bob').messages.find((m) => m.messageId === 'm-md').attachments
  assert.equal(atts[0].kind, 'markdown')
  assert.equal(atts[0].title, '说明.md')
  assert.equal(atts[0].text, '# 标题\n正文内容')
  assert.equal(atts[1].kind, 'card')
  assert.equal(atts[1].title, '请选择方案')
  assert.deepEqual(atts[1].options, [{ label: '方案 A', description: '较快' }, { label: '方案 B' }])
  manager.dispose()
  transport.dispose()
})

test('P1 加载更早消息：before_seq 返回不含游标本身也不报 MISSING_CURSOR', async () => {
  const { hub, transport, manager } = setup()
  const ev = (i) => historyEvent(i % 2 ? 'message.assistant' : 'message.user', 'm' + i, '消息 ' + i, i)
  hub.setHistoryHandler('bob', async (init) => {
    const m = /before_seq=(\d+)/.exec(init.path ?? '')
    const before = m ? Number(m[1]) : 1000
    const start = Math.max(1, before - 30)
    const events = []
    for (let i = start; i < before; i++) events.push(ev(i))
    return httpJson({ ok: true, result: { channel: 'main', session_id: 'sess-main', transcript_revision: 1, chat_events: events } })
  })
  await manager.setVisible('bob', true)
  await waitFor(() => manager.snapshot('bob').messages.length === 30)
  const firstId = manager.snapshot('bob').messages[0].messageId
  await manager.loadOlder('bob')
  const snap = manager.snapshot('bob')
  assert.equal(snap.older.length, 30, '应加载更早一页而不是报错')
  assert.equal(snap.older.at(-1).messageId, 'm969', '较早一页应紧邻当前窗口之前')
  assert.equal(snap.messages[0].messageId, firstId)
  assert.ok(!snap.error, '不应提示加载报错')
  manager.dispose()
  transport.dispose()
})

test('生成物文件：真实 presentation file 结构提取资源引用并通过 /fs/raw 只读取回', async () => {
  const { hub, transport, manager } = setup()
  const rel = 'workspace/proactivity/2026-12-17-hook-delay-fleet-draft-v2.md'
  const content = '# 首检延迟聚合\n\n正文内容\n'
  hub.setResourceFile(rel, content, 'text/markdown')
  await manager.setVisible('bob', true)
  await wait(10)
  hub.pushEvent('bob', 'delta.message_start', { message_id: 'm-file', reply_to_message_id: 'u1' })
  hub.pushEvent('bob', 'delta.text_append', { message_id: 'm-file', text: '生成了草稿' }, { seq: 2 })
  hub.pushEvent('bob', 'delta.presentation', {
    message_id: 'm-file',
    data: {
      fallback_text: '已生成文件',
      file: {
        byte_len: Buffer.byteLength(content),
        height: 579,
        label: '首检延迟聚合对照',
        mime: 'text/markdown',
        missing: false,
        path: `sandbox://${rel}`,
        variants: { original: `https://e3a1decc-2713-4555-8654-71745d57b564.metaaivm.com/media/raw/${rel}` },
        width: 900
      }
    }
  })
  await waitFor(() => (manager.snapshot('bob').messages.find((m) => m.messageId === 'm-file')?.attachments?.length ?? 0) === 1)
  const att = manager.snapshot('bob').messages.find((m) => m.messageId === 'm-file').attachments[0]
  assert.equal(att.kind, 'markdown')
  assert.equal(att.title, '首检延迟聚合对照')
  assert.equal(att.mime, 'text/markdown')
  assert.equal(att.sizeBytes, Buffer.byteLength(content))
  assert.match(att.resourceId, /^res_[0-9a-f]{16}$/)
  assert.equal(att.host, 'e3a1decc-2713-4555-8654-71745d57b564.metaaivm.com')
  assert.equal(att.text, undefined, '真实 presentation 不带正文文本，需要按 resourceId 读取预览')
  // 只读取回
  const r = await manager.readResource('bob', att.resourceId)
  assert.equal(new TextDecoder().decode(r.bytes), content)
  assert.equal(r.mime, 'text/markdown')
  assert.equal(r.name, '首检延迟聚合对照.md')
  assert.equal(hub.resourceRequests.at(-1).rel, rel)
  // 该请求未触发任何发送
  assert.equal(hub.streamRequests.length, 0)
  manager.dispose()
  transport.dispose()
})

test('生成物图片：image 预览读取、maxBytes 上限、缺失文件与 404', async () => {
  const { hub, transport, manager } = setup()
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
  hub.setResourceFile('workspace/gen/pic.png', png, 'image/png')
  await manager.setVisible('bob', true)
  await wait(10)
  hub.pushEvent('bob', 'delta.message_start', { message_id: 'm-img', reply_to_message_id: 'u1' })
  hub.pushEvent('bob', 'delta.presentation', {
    message_id: 'm-img',
    kind: 'image',
    data: { file: { label: '生成图.png', mime: 'image/png', path: 'sandbox://workspace/gen/pic.png', byte_len: png.length } }
  })
  hub.pushEvent('bob', 'delta.message_start', { message_id: 'm-miss', reply_to_message_id: 'u1' })
  hub.pushEvent('bob', 'delta.presentation', {
    message_id: 'm-miss',
    kind: 'file',
    data: { file: { label: '旧文件.pdf', mime: 'application/pdf', path: 'sandbox://workspace/old/gone.pdf', missing: true } }
  })
  hub.pushEvent('bob', 'delta.message_start', { message_id: 'm-404', reply_to_message_id: 'u1' })
  hub.pushEvent('bob', 'delta.presentation', {
    message_id: 'm-404',
    kind: 'file',
    data: { file: { label: '不存在.pdf', mime: 'application/pdf', path: 'sandbox://workspace/old/missing.pdf' } }
  })
  await waitFor(() => (manager.snapshot('bob').messages.find((m) => m.messageId === 'm-img')?.attachments?.length ?? 0) === 1)
  await waitFor(() => (manager.snapshot('bob').messages.find((m) => m.messageId === 'm-miss')?.attachments?.length ?? 0) === 1)
  await waitFor(() => (manager.snapshot('bob').messages.find((m) => m.messageId === 'm-404')?.attachments?.length ?? 0) === 1)
  const img = manager.snapshot('bob').messages.find((m) => m.messageId === 'm-img').attachments[0]
  assert.equal(img.kind, 'image')
  assert.match(img.resourceId, /^res_/)
  const got = await manager.readResource('bob', img.resourceId)
  assert.deepEqual([...got.bytes], [...png])
  assert.equal(got.mime, 'image/png')
  await assert.rejects(() => manager.readResource('bob', img.resourceId, { maxBytes: 4 }), /RESOURCE_TOO_LARGE/)
  const miss = manager.snapshot('bob').messages.find((m) => m.messageId === 'm-miss').attachments[0]
  assert.equal(miss.missing, true)
  assert.equal(miss.resourceId, undefined)
  const gone = manager.snapshot('bob').messages.find((m) => m.messageId === 'm-404').attachments[0]
  assert.ok(gone.resourceId)
  await assert.rejects(() => manager.readResource('bob', gone.resourceId), /RESOURCE_HTTP_404/)
  await assert.rejects(() => manager.readResource('bob', 'res_0000000000000000'), /RESOURCE_NOT_FOUND/)
  manager.dispose()
  transport.dispose()
})

test('生成物路径安全：只允许 workspace 子树，拒绝越界/不可信域且不发出读取请求', async () => {
  const { hub, transport, manager } = setup()
  await manager.setVisible('bob', true)
  await wait(10)
  const cases = [
    'sandbox://workspace/../etc/passwd',
    '/fs/raw/etc/passwd',
    '/home/hatch/secret.txt',
    'https://evil.example.com/media/raw/workspace/x.png',
    'workspace/%2e%2e/%2e%2e/etc/passwd'
  ]
  for (let i = 0; i < cases.length; i++) {
    hub.pushEvent('bob', 'delta.message_start', { message_id: `m-bad-${i}`, reply_to_message_id: 'u1' })
    hub.pushEvent('bob', 'delta.presentation', {
      message_id: `m-bad-${i}`,
      kind: 'image',
      data: { file: { label: `bad${i}.png`, mime: 'image/png', path: cases[i] } }
    })
  }
  await waitFor(() => (manager.snapshot('bob').messages.find((m) => m.messageId === 'm-bad-4')?.attachments?.length ?? 0) === 1)
  for (let i = 0; i < cases.length; i++) {
    const att = manager.snapshot('bob').messages.find((m) => m.messageId === `m-bad-${i}`).attachments[0]
    assert.equal(att.resourceId, undefined, `越界路径不应生成资源引用: ${cases[i]}`)
  }
  assert.equal(hub.resourceRequests.length, 0)
  manager.dispose()
  transport.dispose()
})

test('历史 delta.presentation：同步时也提取附件并注册资源引用', async () => {
  const { hub, transport, manager } = setup()
  hub.setResourceFile('workspace/proactivity/hist.md', '历史文件', 'text/markdown')
  hub.setHistory('bob', [
    historyEvent('message.user', 'u-h', '生成个文件', 1),
    historyEvent('message.assistant', 'm-h', '好了', 2, {}, { reply_to_message_id: 'u-h' }),
    {
      event_name: 'delta.presentation',
      message_id: 'm-h',
      seq: 3,
      occurred_at_ms: 3,
      payload: {
        seq: 3,
        message_id: 'm-h',
        data: { file: { label: '历史文件', mime: 'text/markdown', path: 'sandbox://workspace/proactivity/hist.md', byte_len: 12 } }
      }
    }
  ])
  await manager.setVisible('bob', true)
  await waitFor(() => (manager.snapshot('bob').messages.find((m) => m.messageId === 'm-h')?.attachments?.length ?? 0) === 1)
  const att = manager.snapshot('bob').messages.find((m) => m.messageId === 'm-h').attachments[0]
  assert.equal(att.kind, 'markdown')
  assert.equal(att.title, '历史文件')
  assert.ok(att.resourceId)
  const r = await manager.readResource('bob', att.resourceId)
  assert.equal(new TextDecoder().decode(r.bytes), '历史文件')
  manager.dispose()
  transport.dispose()
})

test('大附件：超过 8MB 走 /fs/write 分块上传并以 file_ref 发送（不内联 base64）', async () => {
  const { hub, transport, manager } = setup()
  await manager.setVisible('bob', true)
  await wait(10)
  const raw = Buffer.alloc(600 * 1024 + 123, 0x61)
  const added = await manager.addAttachment('bob', {
    name: '大文件 报告.pdf',
    mime: 'application/pdf',
    size: 9 * 1024 * 1024,
    dataBase64: raw.toString('base64')
  })
  assert.equal(added.ok, true)
  const r = await manager.send('bob', '看大附件')
  assert.equal(r.ok, true)
  const chunkCount = Math.ceil(raw.length / (256 * 1024))
  assert.equal(hub.fsWriteRequests.length, chunkCount)
  const writes = hub.fsWriteRequests
  assert.equal(writes[0].body.overwrite, true)
  assert.equal(writes[0].body.append, false)
  assert.equal(writes[0].body.create_parent, true)
  assert.equal(writes[1].body.overwrite, false)
  assert.equal(writes[1].body.append, true)
  const writePath = writes[0].body.path
  assert.match(writePath, /^\/workspace\/user\/files\//)
  const stored = hub.uploadedFiles.get(writePath)
  assert.deepEqual([...stored], [...raw])
  const streamBody = hub.streamRequests.at(-1).body
  assert.deepEqual(streamBody.items[0], { type: 'text', text: '看大附件' })
  assert.equal(streamBody.items[1].type, 'file_ref')
  assert.equal(streamBody.items[1].mime_type, 'application/pdf')
  assert.equal(streamBody.items[1].filename, '大文件 报告.pdf')
  assert.ok(!String(streamBody.items[1].path).startsWith('/'), 'file_ref path 应为 workspace 相对路径')
  assert.equal(streamBody.items[1].data_base64, undefined)
  manager.dispose()
  transport.dispose()
})

test('主进程文件附件：小文件按 filePath 内联读取，>8MB 文件按块从磁盘读取上传（不整文件 base64 拷贝）', async () => {
  const { hub, transport, manager } = setup()
  await manager.setVisible('bob', true)
  await wait(10)
  const dir = mkdtempSync(join(tmpdir(), 'muse-att-'))
  try {
    const smallPath = join(dir, 'small.txt')
    writeFileSync(smallPath, 'hello file')
    const small = await manager.addAttachment('bob', { name: 'small.txt', mime: 'text/plain', size: 0, filePath: smallPath })
    assert.equal(small.ok, true)
    const s1 = await manager.send('bob', '小文件')
    assert.equal(s1.ok, true)
    const item = hub.streamRequests.at(-1).body.items[1]
    assert.equal(item.type, 'file')
    assert.equal(item.data_base64, Buffer.from('hello file').toString('base64'))
    assert.equal(item.filename, 'small.txt')

    const bigPath = join(dir, 'big.bin')
    const size = 8 * 1024 * 1024 + 200 * 1024
    writeFileSync(bigPath, Buffer.alloc(size, 0x62))
    const added = await manager.addAttachment('bob', { name: 'big.bin', mime: 'application/octet-stream', size: 0, filePath: bigPath })
    assert.equal(added.ok, true)
    const beforeWrites = hub.fsWriteRequests.length
    const s2 = await manager.send('bob', '大文件')
    assert.equal(s2.ok, true)
    const writes = hub.fsWriteRequests.slice(beforeWrites)
    assert.equal(writes.length, Math.ceil(size / (256 * 1024)))
    assert.equal(hub.streamRequests.at(-1).body.items[1].type, 'file_ref')
    const stored = hub.uploadedFiles.get(writes[0].body.path)
    assert.equal(stored.length, size)
    assert.equal(stored[0], 0x62)
    assert.equal(stored[stored.length - 1], 0x62)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    manager.dispose()
    transport.dispose()
  }
})

test('大附件上传失败：标记 failed-before-submit，不调用 /chat/stream', async () => {
  const { hub, transport, manager } = setup()
  await manager.setVisible('bob', true)
  await wait(10)
  hub.fsWriteHandler = async () => httpJson({ error: 'boom' }, 500)
  const raw = Buffer.alloc(300 * 1024, 1)
  const added = await manager.addAttachment('bob', {
    name: '失败.pdf',
    mime: 'application/pdf',
    size: 9 * 1024 * 1024,
    dataBase64: raw.toString('base64')
  })
  assert.equal(added.ok, true)
  const r = await manager.send('bob', '这条不发送')
  assert.equal(r.ok, false)
  assert.match(r.error || '', /ATTACHMENT_UPLOAD_FAILED|发送失败/)
  assert.equal(hub.streamRequests.length, 0, '上传失败不应提交 chat/stream')
  const s = manager.snapshot('bob').sends.at(-1)
  assert.equal(s.phase, 'failed-before-submit')
  manager.dispose()
  transport.dispose()
})

test('附件限制：单个 25MB / 总计 50MB / 最多 5 个', async () => {
  const { transport, manager } = setup()
  await manager.setVisible('bob', true)
  await wait(10)
  const tooBig = await manager.addAttachment('bob', {
    name: 'x.bin',
    mime: 'application/octet-stream',
    size: 26 * 1024 * 1024,
    dataBase64: 'aGVsbG8='
  })
  assert.equal(tooBig.ok, false)
  assert.match(tooBig.error || '', /25MB/)
  for (let i = 0; i < 2; i++) {
    const ok = await manager.addAttachment('bob', {
      name: `p${i}.bin`,
      mime: 'application/octet-stream',
      size: 20 * 1024 * 1024,
      dataBase64: 'aGVsbG8='
    })
    assert.equal(ok.ok, true)
  }
  const overTotal = await manager.addAttachment('bob', {
    name: 'p2.bin',
    mime: 'application/octet-stream',
    size: 20 * 1024 * 1024,
    dataBase64: 'aGVsbG8='
  })
  assert.equal(overTotal.ok, false)
  assert.match(overTotal.error || '', /50MB/)
  manager.dispose()
  transport.dispose()
})

test('首次身份绑定确认：未确认前禁止发送，确认后写入基线并允许发送', async () => {
  const hub = new MockGatewayHub()
  hub.setIdentityDisplayName('bob', 'Bob 显示名')
  const identityStore = createMemoryIdentityStore()
  const transport = new LightweightChatTransport({
    identityProvider: (id) => hub.identity(id),
    createGateway: (id) => hub.createClient(id),
    reconnectDelayMs: 12,
    reconnectMaxDelayMs: 18,
    log: () => {}
  })
  const manager = new ChatManager({
    channel: () => 'lightweight',
    createTransport: () => transport,
    onSnapshot: () => {},
    identityStore,
    requireIdentityConfirm: true
  })
  await manager.setVisible('bob', true)
  await waitFor(() => manager.snapshot('bob').available && manager.snapshot('bob').connection === 'online')
  let snap = manager.snapshot('bob')
  assert.equal(snap.identityStatus, 'pending')
  // 显示名异步补齐，不阻塞连接与历史
  await waitFor(() => manager.snapshot('bob').identityPending?.displayName === 'Bob 显示名')
  snap = manager.snapshot('bob')
  assert.deepEqual(snap.identityPending, { userId: 'owner-bob', conversationId: 'main', displayName: 'Bob 显示名' })
  assert.equal(identityStore.get('bob'), null)
  const denied = await manager.send('bob', '确认前发送')
  assert.equal(denied.ok, false)
  assert.match(denied.error || '', /确认.*身份/)
  assert.equal(hub.streamRequests.length, 0, '未确认身份不应调用 chat/stream')
  const confirmed = await manager.confirmIdentity('bob')
  assert.equal(confirmed.identityStatus, 'confirmed')
  assert.equal(confirmed.identityPending, undefined)
  assert.equal(identityStore.get('bob')?.userId, 'owner-bob')
  assert.equal(identityStore.get('bob')?.conversationId, 'main')
  assert.equal(identityStore.get('bob')?.displayName, 'Bob 显示名')
  const sent = await manager.send('bob', '确认后发送')
  assert.equal(sent.ok, true)
  assert.equal(hub.streamRequests.length, 1)
  manager.dispose()
  transport.dispose()
})

test('身份变化与已确认基线不一致：阻塞、隔离旧数据，确认新身份后恢复', async () => {
  const hub = new MockGatewayHub()
  hub.setHistory('bob', [historyEvent('message.user', 'old-u1', '旧身份消息', 1)])
  const identityStore = createMemoryIdentityStore({ bob: { userId: 'owner-bob', conversationId: 'main' } })
  const transport = new LightweightChatTransport({
    identityProvider: (id) => hub.identity(id),
    createGateway: (id) => hub.createClient(id),
    reconnectDelayMs: 12,
    reconnectMaxDelayMs: 18,
    log: () => {}
  })
  const manager = new ChatManager({
    channel: () => 'lightweight',
    createTransport: () => transport,
    onSnapshot: () => {},
    identityStore,
    requireIdentityConfirm: true
  })
  await manager.setVisible('bob', true)
  await waitFor(() => manager.snapshot('bob').available && manager.snapshot('bob').messages.length === 1)
  assert.equal(manager.snapshot('bob').identityStatus, 'confirmed')
  // 暂停后分区改登他人，再恢复连接
  await manager.setVisible('bob', false)
  await wait(20)
  hub.setIdentity('bob', { userId: 'owner-other', conversationId: 'main' })
  hub.setHistory('bob', [historyEvent('message.user', 'new-u1', '新身份消息', 1)])
  await manager.setVisible('bob', true)
  await waitFor(() => manager.snapshot('bob').identityStatus === 'mismatch')
  const blocked = manager.snapshot('bob')
  assert.equal(blocked.available, false)
  assert.match(blocked.reason || blocked.error || '', /IDENTITY_MISMATCH/)
  assert.equal(blocked.messages.length, 0, '旧身份消息不应带入新身份')
  assert.deepEqual(blocked.identityPending, { userId: 'owner-other', conversationId: 'main' })
  const sent = await manager.send('bob', '改登后发送')
  assert.equal(sent.ok, false)
  assert.equal(hub.streamRequests.length, 0)
  const confirmed = await manager.confirmIdentity('bob')
  assert.equal(confirmed.identityStatus, 'confirmed')
  assert.equal(confirmed.available, true)
  assert.equal(confirmed.identity, 'owner-other')
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'new-u1'))
  const after = manager.snapshot('bob')
  assert.ok(!after.messages.some((m) => m.messageId === 'old-u1'), '旧身份消息不应出现在新会话')
  assert.equal(identityStore.get('bob')?.userId, 'owner-other')
  manager.dispose()
  transport.dispose()
})

test('切到 Web/休眠只暂停：保留身份基线与缓存，重新可见无需重新确认身份', async () => {
  const hub = new MockGatewayHub()
  hub.setIdentity('bob', { userId: 'owner-bob', conversationId: 'main' })
  hub.setHistory('bob', [historyEvent('message.user', 'u-keep', '缓存消息', 1)])
  const identityStore = createMemoryIdentityStore({ bob: { userId: 'owner-bob', conversationId: 'main' } })
  const transport = new LightweightChatTransport({
    identityProvider: (id) => hub.identity(id),
    createGateway: (id) => hub.createClient(id),
    reconnectDelayMs: 12,
    reconnectMaxDelayMs: 18,
    log: () => {}
  })
  const manager = new ChatManager({
    channel: () => 'lightweight',
    createTransport: () => transport,
    onSnapshot: () => {},
    identityStore,
    requireIdentityConfirm: true
  })
  await manager.setVisible('bob', true)
  await waitFor(() => manager.snapshot('bob').available && manager.snapshot('bob').messages.length === 1)
  assert.equal(manager.snapshot('bob').identityStatus, 'confirmed')
  // 暂停（切 Web / 休眠）不清身份基线、不丢缓存快照
  const paused = await manager.setVisible('bob', false)
  await wait(20)
  assert.equal(paused.available, true, '暂停保留缓存会话供恢复显示')
  assert.equal(identityStore.get('bob')?.userId, 'owner-bob', '暂停不得清除已确认身份基线')
  // 只有 remove（删除账号）才清身份基线
  const resumed = await manager.setVisible('bob', true)
  await waitFor(() => manager.snapshot('bob').connection === 'online' && manager.snapshot('bob').messages.length === 1)
  assert.equal(resumed.identityStatus, 'confirmed', '恢复后仍为已确认身份，不应重新提示首次确认')
  manager.remove('bob')
  assert.equal(identityStore.get('bob'), null, '删除账号才清除身份基线')
  manager.dispose()
  transport.dispose()
})

test('从 Web 切回轻量：旧锚点不在最新窗口时自动补读整窗，不停留在暂停前旧记录', async () => {
  const { hub, transport, manager } = setup()
  const oldEv = historyEvent('message.user', 'u-old', '暂停前旧消息', 1)
  const fresh = Array.from({ length: 35 }, (_, i) =>
    historyEvent('message.user', `u-new-${i + 1}`, `重置后新消息${i + 1}`, 100 + i)
  )
  let phase = 'old'
  hub.setHistoryHandler('bob', async (init) => {
    const u = new URL('http://mock' + init.path)
    const limit = Number(u.searchParams.get('limit') ?? '30') || 30
    const events = phase === 'old' ? [oldEv] : fresh
    return httpJson({
      ok: true,
      result: { channel: 'main', session_id: 'sess-main', transcript_revision: 1, chat_events: events.slice(-limit) }
    })
  })
  await manager.setVisible('bob', true)
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'u-old'))
  // 切到 Web：轻量会话暂停但保留缓存 checkpoint
  await manager.setVisible('bob', false)
  await wait(20)
  // 期间聊天被重置/超过最新一页，旧锚点不在最新 30 条内
  phase = 'fresh'
  const before = hub.historyRequests.length
  await manager.setVisible('bob', true)
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'u-new-35'))
  const snap = manager.snapshot('bob')
  assert.equal(snap.available, true)
  assert.equal(snap.syncing, false)
  assert.ok(!snap.messages.some((m) => m.messageId === 'u-old'), '旧缓存记录应被整窗替换')
  assert.equal(snap.messages.length, 30)
  assert.equal(snap.messages.at(-1).messageId, 'u-new-35')
  assert.ok(hub.historyRequests.length - before >= 2, '旧锚点失效后应自动发起无锚点整窗读取')
  manager.dispose()
  transport.dispose()
})

test('身份核对容错：临时 5xx/429 重试后恢复；持续临时错误归 IDENTITY_UNAVAILABLE；200 缺 viewer 重试后归 IDENTITY_UNKNOWN', async () => {
  const make = (responses) => {
    let calls = 0
    const transport = new LightweightChatTransport({
      fetchFactory: () => async (path) => {
        if (path === '/api/auth/check') {
          const r = responses[Math.min(calls++, responses.length - 1)]
          return r
        }
        throw new Error('UNEXPECTED_PATH:' + path)
      },
      createGateway: () => ({
        onClose: null,
        async connect() { throw new Error('STOP_AFTER_IDENTITY') },
        close() {}
      }),
      log: () => {}
    })
    return { transport, calls: () => calls }
  }
  // 503 一次后恢复：身份通过，继续走到网关（被测试桩停止）
  const t1 = make([{ status: 503, json: null }, { status: 200, json: { viewer_id: 'owner-bob' } }])
  await assert.rejects(() => t1.transport.bind('bob'), /STOP_AFTER_IDENTITY/)
  assert.equal(t1.calls(), 2)
  // 持续 429：重试 3 次后归为可重试的 IDENTITY_UNAVAILABLE，不归 IDENTITY_UNKNOWN
  const t2 = make(Array.from({ length: 3 }, () => ({ status: 429, json: null })))
  await assert.rejects(() => t2.transport.bind('bob'), /IDENTITY_UNAVAILABLE/)
  assert.equal(t2.calls(), 3)
  // 200 但没有 viewer_id：重试 3 次后才是 IDENTITY_UNKNOWN
  const t3 = make(Array.from({ length: 3 }, () => ({ status: 200, json: { ok: true, outcome: 'UNKNOWN' } })))
  await assert.rejects(() => t3.transport.bind('bob'), /IDENTITY_UNKNOWN/)
  assert.equal(t3.calls(), 3)
  // 200 缺 viewer 一次后恢复
  const t4 = make([{ status: 200, json: { ok: true } }, { status: 200, json: { viewer_id: 'owner-ok' } }])
  await assert.rejects(() => t4.transport.bind('bob'), /STOP_AFTER_IDENTITY/)
  assert.equal(t4.calls(), 2)
})

test('协议风险：RV challenge 明确报错且不反复重试', async () => {
  let connects = 0
  const transport = new LightweightChatTransport({
    identityProvider: () => ({ userId: 'owner-bob', conversationId: 'main' }),
    createGateway: () => ({
      onClose: null,
      async connect() {
        connects++
        throw new Error('GATEWAY_RV_CHALLENGE_UNSUPPORTED:required')
      },
      close() {},
      async http() {
        throw new Error('GATEWAY_NOT_CONNECTED')
      },
      async openStream() {
        throw new Error('GATEWAY_NOT_CONNECTED')
      }
    }),
    reconnectDelayMs: 10,
    reconnectMaxDelayMs: 15,
    log: () => {}
  })
  const manager = new ChatManager({ channel: () => 'lightweight', createTransport: () => transport, onSnapshot: () => {} })
  await manager.setVisible('bob', true)
  await waitFor(() => /恢复挑战/.test(manager.snapshot('bob').reason || manager.snapshot('bob').error || ''))
  const snap = manager.snapshot('bob')
  assert.match(snap.reason || '', /恢复挑战/)
  assert.equal(connects, 1)
  manager.dispose()
  transport.dispose()
})

test('未读统计已删除：不请求 chat.unread_count，markSeen 仍调用 chat.mark_seen', async () => {
  const { hub, transport, manager } = setup()
  hub.setUnread('bob', 2, 'thread-bob-123')
  await manager.setVisible('bob', true)
  await waitFor(() => manager.snapshot('bob').available)
  assert.equal(hub.unreadRequests.length, 0, '不再轮询未读')
  const snap = manager.snapshot('bob')
  assert.equal('serverUnread' in snap, false, '快照不再带未读字段')
  await manager.markSeen('bob')
  assert.equal(hub.seenRequests.length, 1)
  assert.equal(hub.seenRequests[0].threadId, 'thread-bob-123')
  assert.equal(hub.seenRequests[0].accountId, 'bob')
  assert.deepEqual(hub.seenRequests[0].body, {})
  // 确保未触发任何发送
  assert.equal(hub.streamRequests.length, 0)
  manager.dispose()
  transport.dispose()
})

test('多会话/旁聊：列表、切换、按 session_id 读写、发送带 session_id、新建旁聊、进行中阻止切换', async () => {
  const { hub, transport, manager } = setup()
  hub.setHistory('bob', [historyEvent('message.user', 'main-u1', '主聊天消息', 1)])
  hub.addSideSession('bob', { sessionId: 'side-1', title: '旁聊一号', unreadCount: 2 })
  hub.setSessionHistory('bob', 'side-1', [historyEvent('message.user', 'side-u1', '旁聊消息', 1)])
  await manager.setVisible('bob', true)
  await waitFor(() => manager.snapshot('bob').available && manager.snapshot('bob').messages.some((m) => m.messageId === 'main-u1'))

  // 会话列表
  const listed = await manager.listSessions('bob')
  assert.ok(listed.sessions?.length === 2)
  assert.equal(listed.sessions[0].isPrimary, true)
  assert.equal(listed.sessions[0].sessionId, 'sess-main')
  assert.equal(listed.sessions[1].sessionId, 'side-1')
  assert.equal(listed.sessions[1].title, '旁聊一号')
  assert.equal(listed.sessions[1].unreadCount, 2)

  // 切换到旁聊：历史按 session_id 读取，订阅携带 session_id
  const sw = await manager.switchSession('bob', 'side-1')
  assert.equal(sw.ok, true)
  assert.equal(sw.snapshot.conversationId, 'side-1')
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'side-u1'))
  const sideSnap = manager.snapshot('bob')
  assert.ok(!sideSnap.messages.some((m) => m.messageId === 'main-u1'))
  assert.ok(hub.historyRequests.some((r) => r.sessionId === 'side-1'))
  assert.ok(hub.subscribeRequests.some((r) => r.body?.session_id === 'side-1'))

  // 旁聊内发送：/chat/stream 携带 session_id
  const sent = await manager.send('bob', '旁聊里的回复')
  assert.equal(sent.ok, true)
  assert.equal(hub.streamRequests.at(-1).body.session_id, 'side-1')

  // 切回主聊天：不带 session_id
  const back = await manager.switchSession('bob', 'main')
  assert.equal(back.ok, true)
  assert.equal(back.snapshot.conversationId, 'main')
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'main-u1'))
  assert.ok(!manager.snapshot('bob').messages.some((m) => m.messageId === 'side-u1'))
  const lastMainHist = [...hub.historyRequests].reverse().find((r) => !r.sessionId)
  assert.ok(lastMainHist)

  // 新建旁聊：session.start 协议 + rename + 自动切换
  const created = await manager.createSession('bob', '新旁聊')
  assert.equal(created.ok, true)
  assert.equal(hub.sessionStartRequests.length, 1)
  assert.deepEqual(hub.sessionStartRequests[0].body, {
    method: '/api/session/start',
    params: { origin: 'fresh', lifecycle: 'persistent' }
  })
  assert.equal(hub.sessionRenameRequests.at(-1).body.title, '新旁聊')
  assert.equal(created.snapshot.conversationId, 'side-new-1')
  assert.ok(created.snapshot.sessions?.some((x) => x.sessionId === 'side-new-1' && x.title === '新旁聊'))

  // 进行中（流式回复未结束）阻止切换
  hub.pushSessionEvent('bob', 'side-new-1', 'delta.message_start', { message_id: 'm-stream', reply_to_message_id: 'u-x' })
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'm-stream' && !m.ended))
  const blocked = await manager.switchSession('bob', 'main')
  assert.equal(blocked.ok, false)
  assert.match(blocked.error || '', /进行中/)
  assert.equal(blocked.snapshot.conversationId, 'side-new-1')
  hub.pushSessionEvent('bob', 'side-new-1', 'delta.message_done', { message_id: 'm-stream', status: 'completed' })
  await waitFor(() => manager.snapshot('bob').messages.find((m) => m.messageId === 'm-stream')?.ended === true)
  const okSwitch = await manager.switchSession('bob', 'main')
  assert.equal(okSwitch.ok, true)
  manager.dispose()
  transport.dispose()
})

test('多会话与已确认身份基线：切到旁聊不触发身份不一致', async () => {
  const hub = new MockGatewayHub()
  hub.addSideSession('bob', { sessionId: 'side-1', title: '旁聊' })
  hub.setSessionHistory('bob', 'side-1', [historyEvent('message.user', 'side-u1', '旁聊消息', 1)])
  const identityStore = createMemoryIdentityStore({ bob: { userId: 'owner-bob', conversationId: 'main' } })
  const transport = new LightweightChatTransport({
    identityProvider: (id) => hub.identity(id),
    createGateway: (id) => hub.createClient(id),
    reconnectDelayMs: 12,
    reconnectMaxDelayMs: 18,
    log: () => {}
  })
  const manager = new ChatManager({
    channel: () => 'lightweight',
    createTransport: () => transport,
    onSnapshot: () => {},
    identityStore,
    requireIdentityConfirm: true
  })
  await manager.setVisible('bob', true)
  await waitFor(() => manager.snapshot('bob').available && manager.snapshot('bob').connection === 'online')
  assert.equal(manager.snapshot('bob').identityStatus, 'confirmed')
  const sw = await manager.switchSession('bob', 'side-1')
  assert.equal(sw.ok, true)
  assert.equal(sw.snapshot.identityStatus, 'confirmed')
  assert.equal(sw.snapshot.available, true)
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'side-u1'))
  manager.dispose()
  transport.dispose()
})

test('旁聊管理：重命名/置顶/归档/删除；当前旁聊删除切回主聊天；主聊天受保护', async () => {
  const { hub, transport, manager } = setup()
  hub.addSideSession('bob', { sessionId: 'side-1', title: '旁聊一号' })
  await wait(2)
  hub.addSideSession('bob', { sessionId: 'side-2', title: '旁聊二号', unreadCount: 1 })
  hub.setSessionHistory('bob', 'side-1', [historyEvent('message.user', 's1-u1', '旁聊一消息', 1)])
  hub.setSessionHistory('bob', 'side-2', [historyEvent('message.user', 's2-u1', '旁聊二消息', 1)])
  await manager.setVisible('bob', true)
  await waitFor(() => manager.snapshot('bob').available)
  await manager.listSessions('bob')

  // 重命名
  const renamed = await manager.sessionAction('bob', 'rename', 'side-1', '新旁聊名')
  assert.equal(renamed.ok, true)
  assert.equal(renamed.snapshot.sessions.find((x) => x.sessionId === 'side-1')?.title, '新旁聊名')
  assert.deepEqual(hub.sessionActionRequests.at(-1), {
    accountId: 'bob',
    path: '/session/rename',
    body: { session_id: 'side-1', title: '新旁聊名' }
  })
  assert.equal((await manager.sessionAction('bob', 'rename', 'side-1', '   ')).ok, false)

  // 置顶排序（主聊天 → 置顶 → 其他）
  const pinned = await manager.sessionAction('bob', 'pin', 'side-1')
  assert.equal(pinned.ok, true)
  assert.equal(pinned.snapshot.sessions.find((x) => x.sessionId === 'side-1')?.pinned, true)
  assert.equal(pinned.snapshot.sessions[0].isPrimary, true)
  assert.equal(pinned.snapshot.sessions[1].sessionId, 'side-1', '置顶会话应排在主聊天之后')
  assert.deepEqual(hub.sessionActionRequests.at(-1).body, { method: '/api/session/pin', session_id: 'side-1' })
  const unpinned = await manager.sessionAction('bob', 'unpin', 'side-1')
  assert.equal(unpinned.snapshot.sessions.find((x) => x.sessionId === 'side-1')?.pinned, undefined)

  // 归档 / 取消归档
  const archived = await manager.sessionAction('bob', 'archive', 'side-2')
  assert.equal(archived.ok, true)
  assert.equal(archived.snapshot.sessions.find((x) => x.sessionId === 'side-2')?.archived, true)
  const unarchived = await manager.sessionAction('bob', 'unarchive', 'side-2')
  assert.equal(unarchived.snapshot.sessions.find((x) => x.sessionId === 'side-2')?.archived, undefined)

  // 主聊天保护
  const delMain = await manager.sessionAction('bob', 'delete', 'sess-main')
  assert.equal(delMain.ok, false)
  assert.match(delMain.error || '', /主聊天/)
  assert.equal((await manager.sessionAction('bob', 'archive', 'sess-main')).ok, false)
  assert.equal((await manager.sessionAction('bob', 'rename', 'sess-main', 'x')).ok, false)
  assert.equal((await manager.sessionAction('bob', 'unknown' , 'side-1')).ok, false)

  // 删除当前旁聊：先切回主聊天再删除
  const sw = await manager.switchSession('bob', 'side-1')
  assert.equal(sw.ok, true)
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 's1-u1'))
  const delCurrent = await manager.sessionAction('bob', 'delete', 'side-1')
  assert.equal(delCurrent.ok, true)
  assert.equal(delCurrent.snapshot.conversationId, 'main')
  assert.ok(!delCurrent.snapshot.sessions.some((x) => x.sessionId === 'side-1'))
  assert.equal(hub.sessionActionRequests.at(-1).path, '/session/delete')
  assert.deepEqual(hub.sessionActionRequests.at(-1).body, { method: '/api/session/delete', session_id: 'side-1' })

  // 删除非当前旁聊
  const del2 = await manager.sessionAction('bob', 'delete', 'side-2')
  assert.equal(del2.ok, true)
  assert.ok(!del2.snapshot.sessions.some((x) => x.sessionId === 'side-2'))
  manager.dispose()
  transport.dispose()
})

test('连接失败与重试：GATEWAY_WS_ERROR 给出可读提示，retry 强制重连恢复在线与历史', async () => {
  const hub = new MockGatewayHub()
  hub.failConnects(1, 'GATEWAY_WS_ERROR')
  hub.setHistory('bob', [historyEvent('message.user', 'retry-u1', '重连后的历史', 1)])
  const transport = new LightweightChatTransport({
    identityProvider: (id) => hub.identity(id),
    createGateway: (id) => hub.createClient(id),
    reconnectDelayMs: 12,
    reconnectMaxDelayMs: 18,
    log: () => {}
  })
  const manager = new ChatManager({ channel: () => 'lightweight', createTransport: () => transport, onSnapshot: () => {} })
  await manager.setVisible('bob', true)
  let snap = manager.snapshot('bob')
  assert.equal(snap.available, false)
  assert.match(snap.reason || '', /GATEWAY_WS_ERROR/)
  assert.match(snap.reason || '', /加载/)
  // 旧实现 sync 在无会话时直接返回快照（点击加载无变化）；新 retry 强制重新绑定
  assert.equal((await manager.sync('bob')).available, false)
  const retried = await manager.retry('bob')
  assert.equal(retried.available, true)
  assert.equal(retried.connection, 'online')
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'retry-u1'))
  manager.dispose()
  transport.dispose()
})

test('生成物读取按账号串行：并发读取多个 /fs/raw 不同时发起，避免网关连接被断开', async () => {
  const { hub, transport, manager } = setup()
  const files = ['a', 'b', 'c'].map((x) => ({ rel: `workspace/test/${x}.md`, text: `# ${x}\n内容${x}` }))
  for (const f of files) hub.setResourceFile(f.rel, f.text, 'text/markdown')
  hub.setHistory('bob', [
    historyEvent('message.user', 'u-serial', '给我文件', 1),
    historyEvent('message.assistant', 'm-serial', '好了', 2, {}, {
      presentations: files.map((f) => ({
        kind: 'file',
        path: `sandbox://${f.rel}`,
        mime_type: 'text/markdown',
        label: f.rel.split('/').pop(),
        byte_len: f.text.length
      }))
    })
  ])
  let active = 0
  let maxActive = 0
  hub.setHttpHandler('bob', async (init) => {
    if (String(init.path ?? '').startsWith('/fs/raw/')) {
      active++
      maxActive = Math.max(maxActive, active)
      await wait(40)
      active--
    }
    return undefined
  })
  await manager.setVisible('bob', true)
  await waitFor(() => (manager.snapshot('bob').messages.find((m) => m.messageId === 'm-serial')?.attachments?.length ?? 0) === 3)
  const ids = manager.snapshot('bob').messages.find((m) => m.messageId === 'm-serial').attachments.map((a) => a.resourceId)
  assert.equal(ids.every(Boolean), true)
  const results = await Promise.all(ids.map((rid) => manager.readResource('bob', rid, { maxBytes: 1024 * 1024 })))
  assert.equal(results.length, 3)
  assert.equal(maxActive, 1, '同一账号的 /fs/raw 读取应串行（并发会触发对端断开连接）')
  assert.deepEqual(results.map((r) => new TextDecoder().decode(r.bytes)).sort(), files.map((f) => f.text).sort())
  manager.dispose()
  transport.dispose()
})

test('订阅流服务端结束（底层 WS 未断）后自动重连并同步历史补齐', async () => {
  const { hub, transport, manager } = setup()
  await manager.setVisible('bob', true)
  await waitFor(() => hub.activeSubscriptions('bob') === 1)
  const beforeSubs = hub.subscribeRequests.length
  const beforeMessages = manager.snapshot('bob').messages.length
  hub.setHistory('bob', [
    historyEvent('message.user', 'u-after-sub-end', '订阅结束后继续提问', 1),
    historyEvent('message.assistant', 'm-after-sub-end', '重连后历史补齐回复', 2, {}, { reply_to_message_id: 'u-after-sub-end' })
  ])
  const client = [...hub.clients.get('bob')][0]
  client.endSubscription()
  await waitFor(() => hub.subscribeRequests.length >= beforeSubs + 1)
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'm-after-sub-end'))
  const snap = manager.snapshot('bob')
  assert.ok(snap.messages.length >= beforeMessages + 2)
  assert.equal(snap.messages.find((m) => m.messageId === 'u-after-sub-end')?.text, '订阅结束后继续提问')
  assert.equal(snap.messages.find((m) => m.messageId === 'm-after-sub-end')?.text, '重连后历史补齐回复')
  assert.equal(snap.connection, 'online')
  // 重连后新订阅仍可继续接收实时事件
  hub.pushEvent('bob', 'message.user', { message_id: 'u-live-2', display_text: '重连后实时消息', seq: 3 })
  await waitFor(() => manager.snapshot('bob').messages.some((m) => m.messageId === 'u-live-2'))
  manager.dispose()
  transport.dispose()
})
