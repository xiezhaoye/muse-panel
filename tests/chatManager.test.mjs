// 主进程轻量聊天会话管理器：模拟演练通道下的单列接入行为
// node --test tests/chatManager.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { ChatManager } from '../src/main/chat/manager.ts'
import { MockChatTransport } from '../src/main/chat/mock.ts'

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

function setup(opts = {}) {
  let channel = opts.channel ?? 'simulated'
  const pushed = []
  const manager = new ChatManager({
    channel: () => channel,
    onSnapshot: (id, snap) => pushed.push([id, snap])
  })
  return { manager, pushed, setChannel: (v) => (channel = v), setSimulate: (v) => (channel = v ? 'simulated' : 'none') }
}

test('关闭模拟通道：明确不可用并说明原因，不产生会话', async () => {
  const { manager } = setup({ channel: 'none' })
  const snap = manager.snapshot('a1')
  assert.equal(snap.available, false)
  assert.equal(snap.transport, 'none')
  assert.match(snap.reason, /当前未启用轻量聊天通道/)
  const r = await manager.send('a1', '你好')
  assert.equal(r.ok, false)
  assert.equal(r.snapshot.available, false)
  assert.equal((await manager.setVisible('a1', true)).available, false)
  manager.dispose()
})

test('订阅单账号：模拟会话带明确标记，其他账号不受影响', async () => {
  const { manager } = setup()
  const a = await manager.setVisible('a1', true)
  const b = await manager.setVisible('b1', true)
  assert.equal(a.available, true)
  assert.equal(a.simulated, true)
  assert.equal(a.transport, 'simulated')
  assert.equal(a.connection, 'online')
  assert.equal(a.messages.length, 1)
  assert.match(a.messages[0].text, /模拟演练会话/)
  assert.match(a.messages[0].text, /没有连接任何 Muse 账号/)
  assert.equal(b.messages.length, 1)
  assert.notEqual(a.messages[0].messageId, b.messages[0].messageId)
  manager.dispose()
})

test('发送后流式回复只进入本账号，未核验前不重复提交', async () => {
  const { manager } = setup()
  await manager.setVisible('a1', true)
  await manager.setVisible('b1', true)
  const r = await manager.send('a1', '第一行\n```js\nconst a = 1\n```')
  assert.equal(r.ok, true)
  const b1 = manager.snapshot('b1')
  assert.equal(b1.messages.length, 1, '别的账号不应出现这条消息')
  // 助手占位消息一出现就处于「进行中」
  assert.equal(r.snapshot.messages.length, 3)
  assert.equal(r.snapshot.messages.at(-1).ended, false)
  assert.equal(r.snapshot.sends[0].phase, 'verified')
  assert.equal(r.snapshot.local.length, 0)

  await wait(1300)
  const done = manager.snapshot('a1')
  const last = done.messages.at(-1)
  assert.equal(last.role, 'assistant')
  assert.equal(last.ended, true)
  assert.match(last.text, /模拟演练回复/)
  assert.ok(last.text.includes('```js'), '中文、换行与代码块文本原样保留')
  const turn = Object.values(done.turns).at(-1)
  assert.equal(turn, '本轮回复结束')
  assert.equal(done.sends.length, 1)
  assert.equal(done.sends[0].phase, 'verified')
  assert.equal(manager.snapshot('b1').messages.length, 1)
  manager.dispose()
})

test('流式中切走保留接收，空闲后暂停，回来后递增代次并核对历史', async () => {
  const { manager } = setup()
  const first = await manager.setVisible('a1', true)
  await manager.send('a1', '流式中的消息')
  // 有进行中的回复：切走只隐藏，不断开接收
  const hidden = await manager.setVisible('a1', false)
  assert.equal(hidden.available, true)
  await wait(1300)
  assert.match(manager.snapshot('a1').messages.at(-1).text, /模拟演练回复/)

  // 空闲后再次隐藏：暂停订阅，保留会话
  await manager.setVisible('a1', false)
  // 恢复：重新绑定递增代次，先按锚点核对历史，不重不漏
  const resumed = await manager.setVisible('a1', true)
  assert.equal(resumed.epoch, first.epoch + 1)
  assert.equal(resumed.connection, 'online')
  assert.equal(resumed.messages.length, 3)
  const ids = resumed.messages.map((m) => m.messageId)
  assert.equal(new Set(ids).size, 3)
  assert.equal(resumed.sends.length, 1)
  assert.equal(resumed.sends[0].phase, 'verified')
  manager.dispose()
})

test('空消息与超长消息被拒绝，不产生发送记录', async () => {
  const { manager } = setup()
  await manager.setVisible('a1', true)
  const empty = await manager.send('a1', '   \n  ')
  assert.equal(empty.ok, false)
  assert.equal(manager.snapshot('a1').sends.length, 0)
  const tooLong = await manager.send('a1', 'x'.repeat(8001))
  assert.equal(tooLong.ok, false)
  assert.equal(manager.snapshot('a1').sends.length, 0)
  manager.dispose()
})

test('清理：切回网页/删除账号关闭通道，关闭总开关清空全部会话', async () => {
  const { manager, setSimulate } = setup()
  await manager.setVisible('a1', true)
  await manager.setVisible('b1', true)
  manager.prune(new Set(['a1']))
  assert.equal(manager.snapshot('b1').available, false)
  assert.equal(manager.snapshot('a1').available, true)
  setSimulate(false)
  manager.prune(new Set(['a1']))
  assert.equal(manager.snapshot('a1').available, false)
  manager.dispose()
})

test('向上按需加载更早历史：分页去重，实时窗口不受影响，无更多时不再翻页', async () => {
  const mock = new MockChatTransport()
  const b = await mock.bind('a1')
  const rows = Array.from({ length: 70 }, (_, i) => ({
    messageId: 'm' + i,
    revision: 1,
    at: i,
    role: i % 2 ? 'assistant' : 'user',
    text: 'msg ' + i,
    ended: true
  }))
  mock.seed(b, { messages: rows, active: [], endedTurns: [] })
  const manager = new ChatManager({
    channel: () => 'simulated',
    createTransport: () => mock,
    onSnapshot: () => {}
  })
  const first = await manager.setVisible('a1', true)
  assert.equal(first.messages.length, 30)
  assert.equal(first.messages[0].messageId, 'm40')
  assert.equal(first.older.length, 0)
  assert.equal(first.hasMoreHistory, true)

  const p1 = await manager.loadOlder('a1')
  assert.equal(p1.older.length, 30)
  assert.equal(p1.older[0].messageId, 'm10')
  assert.equal(p1.older.at(-1).messageId, 'm39')
  assert.equal(p1.messages[0].messageId, 'm40')
  assert.deepEqual(p1.older.map((m) => m.messageId), p1.older.map((m) => m.messageId).filter((v, i, a) => a.indexOf(v) === i))

  const p2 = await manager.loadOlder('a1')
  assert.equal(p2.older.length, 40)
  assert.equal(p2.older[0].messageId, 'm0')
  assert.equal(p2.hasMoreHistory, false)
  const p3 = await manager.loadOlder('a1')
  assert.equal(p3.older.length, 40)
  assert.equal(p3.messages.length, 30, '向上加载不改变实时窗口')
  manager.dispose()
})

test('轻量通道关闭时不再提供完整网页兜底：明确不可用且不产生发送', async () => {
  const manager = new ChatManager({ channel: () => 'none', onSnapshot: () => {} })
  const snap = manager.snapshot('a1')
  assert.equal(snap.available, false)
  assert.equal(snap.transport, 'none')
  assert.match(snap.reason, /当前未启用轻量聊天通道/)
  const r = await manager.send('a1', '你好')
  assert.equal(r.ok, false)
  assert.equal(r.snapshot.available, false)
  manager.dispose()
})

test('跨账号搜索：命中实时窗口与更早分页，按时间倒序返回片段', async () => {
  const mock = new MockChatTransport()
  const b = await mock.bind('a1')
  const rows = [
    { messageId: 'm1', revision: 1, at: 1, role: 'user', text: '很早以前提到过青铜独角兽', ended: true },
    { messageId: 'm2', revision: 1, at: 2, role: 'assistant', text: '普通回复', ended: true }
  ]
  for (let i = 3; i <= 40; i++) {
    rows.push({ messageId: 'm' + i, revision: 1, at: i, role: i % 2 ? 'user' : 'assistant', text: '填充消息 ' + i, ended: true })
  }
  mock.seed(b, { messages: rows, active: [], endedTurns: [] })
  const manager = new ChatManager({ channel: () => 'simulated', createTransport: () => mock, onSnapshot: () => {} })
  const first = await manager.setVisible('a1', true)
  assert.equal(first.messages.length, 30)
  assert.equal(manager.search('青铜独角兽').length, 0, '还在翻页缓存之外')
  await manager.loadOlder('a1')
  const hits = manager.search('青铜独角兽')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].accountId, 'a1')
  assert.equal(hits[0].messageId, 'm1')
  assert.equal(hits[0].role, 'user')
  assert.match(hits[0].snippet, /青铜独角兽/)
  assert.equal(manager.search('   ').length, 0)
  assert.equal(manager.search('不存在的词').length, 0)
  manager.dispose()
})

test('真实轻量通道：未注入通道实现时明确不可用；注入后走 lightweight 标记', async () => {
  const noneHost = new ChatManager({ channel: () => 'lightweight', onSnapshot: () => {} })
  assert.equal(noneHost.snapshot('a1').available, false)
  assert.match(noneHost.snapshot('a1').reason, /轻量通道尚未连接或尚不可用/)
  noneHost.dispose()

  const mock = new MockChatTransport()
  const b = await mock.bind('a1')
  mock.seed(b, { messages: [{ messageId: 'm1', revision: 1, at: 1, role: 'user', text: '真实通道快照标记', ended: true }], active: [], endedTurns: [] })
  const host = new ChatManager({ channel: () => 'lightweight', createTransport: () => mock, onSnapshot: () => {} })
  const s = await host.setVisible('a1', true)
  assert.equal(s.available, true)
  assert.equal(s.transport, 'lightweight')
  assert.equal(s.simulated, false)
  host.dispose()
})

test('模拟通道停止生成：取消后不再追加后续片段，状态收敛', async () => {
  const { manager } = setup()
  await manager.setVisible('a1', true)
  await manager.send('a1', '停止生成测试')
  await wait(350)
  const before = manager.snapshot('a1')
  assert.ok(before.messages.some((m) => m.role === 'assistant' && !m.ended), '模拟回复应在进行中')
  const r = await manager.cancel('a1')
  assert.equal(r.ok, true)
  assert.equal(r.snapshot.messages.at(-1).ended, true)
  assert.ok(!r.snapshot.messages.at(-1).text.includes('这条回复只存在于本机模拟通道'), '取消后不应继续输出最终片段')
  await wait(1200)
  const after = manager.snapshot('a1')
  assert.equal(after.messages.at(-1).ended, true)
  assert.ok(!after.messages.at(-1).text.includes('这条回复只存在于本机模拟通道'))
  assert.equal(await manager.cancel('a1').then((x) => x.ok), false)
  manager.dispose()
})
