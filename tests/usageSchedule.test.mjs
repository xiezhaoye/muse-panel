// 自动刷新额度调度：只刷新当前组可见且过期账号；最小化/隐藏时暂停；切组不冷加载其他组
import test from 'node:test'
import assert from 'node:assert/strict'
import { selectStaleAutoRefreshIds } from '../src/renderer/src/usageSchedule.ts'

const cfg = {
  version: 1,
  homeUrl: 'https://muse.ai/',
  window: { width: 1400, height: 900, activeTabId: 't1' },
  tabs: [
    { id: 't1', name: 'T1', accountIds: ['a0', 'a1', 'sleep'] },
    { id: 't2', name: 'T2', accountIds: ['a2'] }
  ],
  accounts: {
    a0: { id: 'a0', name: 'A0', remark: '', usage: { weeklyPercent: 1, extraPercent: null, resetText: null, extraText: null, raw: null, updatedAt: 1000 }, manualUsage: '' },
    a1: { id: 'a1', name: 'A1', remark: '', viewMode: 'chat', usage: { weeklyPercent: 1, extraPercent: null, resetText: null, extraText: null, raw: null, updatedAt: 9000 }, manualUsage: '' },
    a2: { id: 'a2', name: 'A2', remark: '', viewMode: 'chat', usage: { weeklyPercent: 1, extraPercent: null, resetText: null, extraText: null, raw: null, updatedAt: 1000 }, manualUsage: '' },
    sleep: { id: 'sleep', name: 'S', remark: '', viewMode: 'chat', sleeping: true, usage: { weeklyPercent: 1, extraPercent: null, resetText: null, extraText: null, raw: null, updatedAt: 1000 }, manualUsage: '' }
  },
  rules: { lightChat: { enabled: true, channel: 'simulated' } }
}
const base = {
  cfg,
  visibleIds: new Set(['a0', 'a1']),
  hiddenSince: null,
  documentHidden: false,
  now: 5000,
  olderThanMs: 3000,
  liveReady: () => false
}

test('自动额度刷新只选当前组可见且过期的账号', () => {
  assert.deepEqual(selectStaleAutoRefreshIds(base), ['a0'])
  // 数据足够新 → 跳过
  assert.deepEqual(selectStaleAutoRefreshIds({ ...base, now: 3500 }), [])
  // 可见但休眠 / 非当前组 → 永不自动刷新
  assert.deepEqual(selectStaleAutoRefreshIds({ ...base, visibleIds: new Set(['sleep', 'a2']), now: 999999 }), [])
  // 页面隐藏或窗口最小化 → 全部暂停
  assert.deepEqual(selectStaleAutoRefreshIds({ ...base, documentHidden: true }), [])
  assert.deepEqual(selectStaleAutoRefreshIds({ ...base, hiddenSince: Date.now() }), [])
})
