// 渲染层快照仓库：旧历史省略时沿用上次值；流式正文变化不改摘要（不触发 App 顶层重渲染）
import test from 'node:test'
import assert from 'node:assert/strict'
import { chatStore } from '../src/renderer/src/chatStore.ts'

function snap(partial = {}) {
  return {
    accountId: 'a0',
    available: true,
    transport: 'simulated',
    simulated: true,
    conversationId: 'main',
    epoch: 1,
    identity: 'id1',
    connection: 'online',
    messages: [
      { messageId: 'u1', revision: 1, at: 1, role: 'user', text: '问题', ended: true },
      { messageId: 'm1', revision: 1, at: 2, role: 'assistant', text: '旧回复', ended: false, turnId: 't1' }
    ],
    subtasks: [],
    older: [{ messageId: 'old1', revision: 1, at: 0, role: 'assistant', text: '旧历史', ended: true }],
    olderIncluded: true,
    hasMoreHistory: true,
    local: [],
    active: [],
    sends: [],
    turns: {},
    publishedAt: 1,
    ...partial
  }
}

test('旧历史省略时沿用缓存，流式正文变化不影响摘要，新增消息/结束状态才更新摘要', () => {
  chatStore.clear()
  let summaryCalls = 0
  const off = chatStore.subscribeSummary(() => summaryCalls++)
  const s1 = chatStore.seed('a0', snap())
  assert.deepEqual(s1.older.map((m) => m.messageId), ['old1'])
  assert.equal(summaryCalls, 1)
  // live 快照省略 older（olderIncluded:false）→ 沿用旧历史
  chatStore.seed('a0', snap({ messages: [
    { messageId: 'u1', revision: 1, at: 1, role: 'user', text: '问题', ended: true },
    { messageId: 'm1', revision: 2, at: 2, role: 'assistant', text: '流式新增文本', ended: false, turnId: 't1' }
  ], older: [], olderIncluded: false, publishedAt: 2 }))
  const s2 = chatStore.getSnapshot('a0')
  assert.deepEqual(s2.older.map((m) => m.messageId), ['old1'])
  assert.equal(summaryCalls, 1, '正文变化不应触发摘要/App 重渲染')
  // 新消息 ID 改变摘要
  chatStore.seed('a0', snap({ messages: [
    { messageId: 'u1', revision: 1, at: 1, role: 'user', text: '问题', ended: true },
    { messageId: 'm1', revision: 2, at: 2, role: 'assistant', text: '流式新增文本', ended: true, turnId: 't1' },
    { messageId: 'u2', revision: 1, at: 3, role: 'user', text: '下一问', ended: true }
  ], older: [], olderIncluded: false, publishedAt: 3 }))
  assert.equal(summaryCalls, 2)
  assert.ok(chatStore.getSummarySnapshot().a0.messages.some((m) => m.messageId === 'u2'))
  // 账号独立订阅只收到本账号更新
  const got = []
  const offAcc = chatStore.subscribeAccount('a0', (s) => got.push(s.publishedAt))
  chatStore.seed('other', snap({ accountId: 'other', publishedAt: 10 }))
  chatStore.seed('a0', snap({ messages: [], older: [], olderIncluded: false, publishedAt: 4 }))
  assert.deepEqual(got, [4])
  offAcc(); off()
  chatStore.clear()
})
