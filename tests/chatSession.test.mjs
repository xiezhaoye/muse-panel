import test from 'node:test'
import assert from 'node:assert/strict'
import { ChatSession, sendDecision } from '../src/main/chat/session.ts'
import { MockChatTransport, AccountQueue } from '../src/main/chat/mock.ts'
import { batchSnapshots } from '../src/main/chat/batch.ts'

const history = (...messages) => ({ messages, active: [], endedTurns: [] })
const row = (messageId, at, extra = {}) => ({
  messageId, at, role: 'assistant', text: '', revision: 1, ended: false, turnId: 't', ...extra
})
async function open(mock = new MockChatTransport(), id = 'a', saved) {
  const b = await mock.bind(id, 'main', saved?.epoch)
  const s = new ChatSession(b, saved)
  const stop = mock.subscribe(b, e => s.apply(e))
  const emit = (payload, seq) => mock.inject(b, payload, seq)
  const sync = async () => emit({ event: 'history.synced', history: await mock.readHistory(b, s.historyQuery()) })
  emit({ event: 'connection.changed', state: 'online' })
  if (!saved) await sync()
  return { s, b, emit, mock, sync, stop }
}

test('增量、累计快照、整段改写和重复事件只合并一次', async () => {
  const { s, emit, mock, b, sync } = await open()
  emit({ event: 'message.start', ...row('m', 1, { text: '正在' }) })
  const change = (revision, text, event = 'text.replace') => emit({ event, revision, messageId: 'm', text })
  const e = change(2, '检查', 'text.append')
  s.apply(e)
  change(2, '检查', 'text.append')
  change(3, '正在检查第二个文件')
  assert.equal(s.messages[0].text, '正在检查第二个文件')
  change(4, '改写')
  change(3, '旧文本')
  assert.equal(s.messages[0].text, '改写')
  assert.deepEqual(s.historyQuery(), { anchor: 'm' })
  mock.seed(b, history(row('m', 1, { revision: 5, text: '改写完成' })))
  await sync()
  assert.deepEqual(s.messages.map(m => m.text), ['改写完成'])
  assert.equal(s.sync, undefined)
})

test('缺包、乱序、锚点消失后重新读取最新窗口', async () => {
  const { s, emit, mock, b, sync } = await open()
  emit({ event: 'message.start', ...row('m', 1) })
  const delta = { event: 'text.append', messageId: 'm', text: '尾', revision: 3 }
  emit(delta, 5)
  emit({ ...delta, revision: 2, text: '头' }, 4)
  assert.equal(s.sync, 'overlap')
  assert.equal(s.messages[0].text, '')
  mock.seed(b, history(row('n', 2, { text: '最终' })))
  await sync()
  assert.equal(s.sync, 'full')
  await sync()
  assert.deepEqual(s.messages.map(m => m.text), ['最终'])
  emit({ ...delta, messageId: 'n' })
  assert.equal(s.sync, 'overlap')
})

test('本机 A 与外部 B 交错，子任务、工具和审批独立于主回复', async () => {
  const { s, emit, b, mock } = await open()
  const send = s.observe('A')
  await mock.send(b, send)
  const start = (...args) => emit({ event: 'message.start', ...row(...args) })
  start('A', 1, { role: 'user', sendId: send.sendId, ended: true })
  start('B', 2, { role: 'user', executionId: 'execB', ended: true })
  start('replyB', 4, { executionId: 'execB', ended: true })
  start('child', 3, { role: 'subtask', text: '独立' })
  start('replyA', 5, { parentId: 'A' })
  start('?', 6, { ended: true })
  start('viaId', 7, { userMessageId: 'A', ended: true })
  start('viaSend', 8, { sendId: send.sendId, ended: true })
  assert.deepEqual(s.view().main.map(m => m.owner), ['A','B','B','A','归属未确定','A','A'])
  assert.equal(s.view().local.length, 0)
  assert.equal(s.view().subtasks[0].text, '独立')
  const tool = { event: 'tool.changed', turnId: 't', workId: 'tool', kind: 'tool' }
  emit({ ...tool, running: true })
  emit({ event: 'message.end', messageId: 'replyA', revision: 2 })
  assert.equal(s.turnStatus('t'), '进行中')
  emit({ event: 'approval.required', turnId: 't', workId: 'p' })
  emit({ event: 'turn.end', turnId: 't' })
  assert.equal(s.turnStatus('t'), '等待审批')
  emit({ ...tool, running: false, kind: 'approval', workId: 'p' })
  emit({ ...tool, running: false })
  assert.equal(s.turnStatus('t'), '进行中')
  emit({ event: 'message.end', messageId: 'child', revision: 2 })
  assert.equal(s.turnStatus('t'), '本轮回复结束')
})

for (const failure of ['before', 'disconnect', 'timeout']) {
  test('单次提交与投递核对 ' + failure, async () => {
    const { s, mock, b } = await open()
    mock.failure = failure
    const send = s.observe('中文\n```ts\n1\n```')
    assert.equal(await mock.send(b, send), send.sendId)
    await assert.rejects(mock.send(b, send), /INVALID_SEND/)
    assert.equal(mock.submissions, failure === 'before' ? 0 : 1)
    const phase = s.sends[0].phase
    if (failure === 'before') {
      assert.equal(phase, 'failed-before-submit')
      assert.equal(s.sends[0].text, send.text)
      return
    }
    assert.equal(phase, 'unknown')
    assert.deepEqual(sendDecision(phase).actions, ['核对历史','打开网页'])
    assert.match(sendDecision(phase).resendWarning, /重复/)
    const next = await open(mock, 'a', s.checkpoint())
    await next.sync()
    assert.equal(next.s.sends[0].phase, 'unknown')
    mock.seed(next.b, history(row('u', 0, { role: 'user', sendId: send.sendId, text: send.text })))
    assert.equal(await mock.verify(next.b, send.sendId), 'u')
    await next.sync()
    assert.equal(next.s.sends[0].phase, 'verified')
    assert.equal(next.s.view().local.length, 0)
    assert.equal(mock.submissions, 1)
  })
}

test('半条输出后重建进程，旧代事件无效，历史补全且不补发', async () => {
  const { s, mock, b, emit } = await open()
  const send = s.observe('A')
  await mock.send(b, send)
  const e = emit({ event: 'message.start', ...row('m', 1, { text: '半条' }) })
  const saved = JSON.parse(JSON.stringify(s.checkpoint()))
  const next = await open(new MockChatTransport(), 'a', saved)
  assert.equal(next.s.sends[0].phase, 'unknown')
  next.s.apply({ ...e, seq: 20, text: '旧' })
  assert.equal(next.s.seq, 1)
  assert.equal(next.s.messages[0].text, '半条')
  const final = history(row('u', 0, { role: 'user', sendId: send.sendId }),
    row('m', 1, { text: '半条补全', revision: 2, ended: true }))
  next.mock.seed(next.b, final)
  await next.sync()
  assert.deepEqual(next.s.messages, final.messages)
  assert.equal(next.mock.submissions, 0)
})

test('四账号独立、取消订阅、切换会话和旧事件过滤', async () => {
  const mock = new MockChatTransport()
  const clients = await Promise.all(['a','b','c','d'].map(id => open(mock, id)))
  await Promise.all(clients.map(({ b, s }) => mock.send(b, s.observe(b.accountId))))
  assert.equal(mock.submissions, 4)
  for (const { b, emit } of clients) emit({ event: 'message.start', ...row('same', 1, { text: b.accountId }) })
  assert.deepEqual(clients.map(c => c.s.messages[0].text), ['a','b','c','d'])
  const { s, stop, emit, b } = clients[0]
  stop()
  const late = emit({ event: 'stream.interrupted', code: 'STALE' })
  assert.equal(s.error, undefined)
  s.rebind({ accountId: 'b', conversationId: 'new' })
  s.apply({ ...late, epoch: s.binding.epoch, seq: 1 })
  s.apply({ ...late, accountId: 'b', epoch: s.binding.epoch, seq: 1 })
  assert.equal(s.seq, 0)
  assert.deepEqual([s.messages, s.sends], [[], []])
  await mock.bind('a', 'new')
  await assert.rejects(mock.readHistory(b, {}), /STALE_BINDING/)
})

test('账号队列互斥，失败释放，不阻塞其他账号', async () => {
  const q = new AccountQueue()
  const gate = Promise.withResolvers()
  const order = []
  const one = q.run('a', async () => { order.push(1); await gate.promise; throw Error('FAIL') })
  const two = q.run('a', async () => order.push(2))
  await q.run('b', async () => order.push(3))
  assert.deepEqual(order, [1,3])
  gate.resolve()
  await assert.rejects(one)
  await two
  assert.deepEqual(order, [1,3,2])
})

test('最近 30 条，向前翻页不污染当前窗口', async () => {
  const { mock, b, sync, s } = await open()
  mock.seed(b, history(...Array.from({length: 65}, (_, i) => row(String(i), i))))
  await sync()
  assert.equal(s.messages.length, 30)
  const page = await mock.readHistory(b, { before: s.messages[0].messageId })
  assert.equal(page.messages.length, 30)
  assert.equal(page.messages.at(-1).at, 34)
  assert.equal(s.messages[0].at, 35)
})

test('60ms 批量刷新，慢消费者保留结束和错误', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = Promise.withResolvers()
  const seen = []
  const batch = batchSnapshots(async value => { seen.push(value); await gate.promise }, assert.fail)
  const push = (event, value) => batch.push({ event }, value)
  push('text.append', 'a')
  push('text.replace', 'ab')
  t.mock.timers.tick(59)
  assert.deepEqual(seen, [])
  t.mock.timers.tick(1)
  assert.deepEqual(seen, ['ab'])
  push('text.append', 'abc')
  push('message.end', 'abc!')
  push('turn.end', 'end')
  push('stream.interrupted', 'error')
  gate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(seen, ['ab','abc!','end','error'])
  batch.close()
})

test('60ms 批量刷新惰性构建：文本流合并只构建一次，终态立即构建', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const seen = []
  let builds = 0
  const batch = batchSnapshots(
    async (value) => { seen.push(value) },
    assert.fail,
    () => { builds++ }
  )
  const lazy = (text) => () => text
  batch.push({ event: 'text.append' }, lazy('a'))
  batch.push({ event: 'text.replace' }, lazy('ab'))
  batch.push({ event: 'text.append' }, lazy('abc'))
  assert.equal(builds, 0, '合并窗口内不应构建快照')
  t.mock.timers.tick(60)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(seen, ['abc'])
  assert.equal(builds, 1, '三个文本事件只构建一次快照')
  batch.push({ event: 'message.end' }, lazy('done'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(seen, ['abc', 'done'])
  batch.close()
})

test('提交事件丢失且历史存在冲突回执时保持未知', async () => {
  const { s, emit, b, mock, sync } = await open()
  const { sendId } = s.observe('待核对')
  emit({ event: 'connection.changed', state: 'offline' }, s.seq + 2)
  assert.equal(s.sends[0].phase, 'unknown')
  mock.seed(b, history(...['u1','u2'].map((id, i) => row(id, i, { role: 'user', sendId }))))
  await sync()
  assert.equal(await mock.verify(b, sendId), undefined)
  assert.equal(s.sends[0].phase, 'unknown')
})

test('稳定回执先于气泡到达，只合并对应 ID，过期通知不能撤销核验', async () => {
  const { s, emit, b, mock } = await open()
  const local = s.observe('A')
  await mock.send(b, local)
  emit({ event: 'send.verified', sendId: local.sendId, messageId: 'confirmed' })
  assert.equal(s.view().local[0].text, 'A')
  emit({ event: 'send.unknown', sendId: local.sendId })
  emit({ event: 'message.start', ...row('confirmed', 0, { role: 'user', text: 'A' }) })
  assert.equal(s.sends[0].phase, 'verified')
  assert.deepEqual(s.view().local, [])
  assert.equal(s.view().main.length, 1)
})

test('断流保留接收部分，同目标重绑递增代次，序号重置', async () => {
  const { s, emit, b } = await open()
  emit({ event: 'message.start', ...row('m', 0, { text: '部分' }) })
  const late = emit({ event: 'stream.interrupted', code: 'NETWORK' })
  assert.equal(s.error, 'NETWORK')
  assert.equal(s.turnStatus('t'), '待核对')
  s.rebind()
  s.apply(late)
  assert.equal(s.binding.epoch, b.epoch + 1)
  assert.equal(s.seq, 0)
  assert.equal(s.messages[0].text, '部分')
  assert.equal(s.error, undefined)
  assert.equal(s.historyQuery().anchor, 'm')
})

test('重绑前创建的发送请求不能在新连接提交', async () => {
  const { s, b, mock } = await open()
  const draft = s.observe('旧请求')
  const pendingBind = mock.bind(b.accountId)
  const queued = mock.send(b, draft)
  const next = await pendingBind
  await assert.rejects(queued, /STALE_BINDING/)
  await assert.rejects(mock.send(next, draft), /INVALID_SEND/)
  assert.equal(mock.submissions, 0)
})

test('仅点击前失败可手动重发（新 sendId），未知投递拒绝重发', async () => {
  const { s, mock, b } = await open()
  mock.failure = 'before'
  const first = s.observe('重发测试')
  await mock.send(b, first)
  assert.equal(s.sends[0].phase, 'failed-before-submit')
  const second = s.retry(first.sendId)
  assert.notEqual(second.sendId, first.sendId)
  assert.equal(second.text, '重发测试')
  assert.equal(s.sends.length, 1)
  mock.failure = 'disconnect'
  await mock.send(b, second)
  assert.equal(s.sends[0].phase, 'unknown')
  assert.throws(() => s.retry(second.sendId), /NOT_RETRYABLE/)
  assert.throws(() => s.retry('not-exist'), /NOT_RETRYABLE/)
})
