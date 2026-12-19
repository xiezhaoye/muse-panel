// 旧配置升级与轻量聊天开关：npm run typecheck 之外用 node --test 直接验证归一化纯函数
import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig } from '../src/shared/config-normalize.ts'
import { DEFAULT_LIGHT_CHAT, effectiveViewMode } from '../src/shared/chat.ts'
import { nextResetDateISO, resetLabel } from '../src/shared/types.ts'

const legacy = {
  version: 1,
  homeUrl: 'https://muse.ai/',
  window: { width: 1400, height: 900, activeTabId: 'g2', sidebarCollapsed: true, sidebarWidth: 200 },
  tabs: [
    { id: 'g1', name: '组一', color: '#123456', accountIds: ['a2', 'a1'] },
    { id: 'g2', name: '组二', accountIds: ['a3'] }
  ],
  accounts: {
    a1: {
      id: 'a1',
      name: '号一',
      remark: '备注保留',
      sleeping: true,
      usage: { weeklyPercent: 42, extraText: '12 亿个词元', raw: 'raw-keep', updatedAt: 1700000000000 },
      manualUsage: '88%',
      resetDate: '2026-12-20',
      resetTime: '09:30'
    },
    a2: { id: 'a2', name: '号二', remark: '固定页', pinned: true, usage: {}, manualUsage: '' },
    a3: { id: 'a3', name: '号三', usage: {}, manualUsage: '', viewMode: 'bogus' }
  },
  rules: {
    chat: { input: 'textarea.x', sendButton: 'button.y' },
    usage: { intervalMin: 30 },
    perf: { memoryMode: 2, warmPoolSize: 3, pauseLoopingVideos: false }
  }
}

test('旧配置升级：原有字段、账号顺序、分组、固定、休眠与额度全部保留', () => {
  const c = normalizeConfig(structuredClone(legacy))
  assert.equal(c.homeUrl, 'https://muse.ai/')
  assert.deepEqual(c.window, legacy.window)
  assert.deepEqual(c.tabs.map((t) => [t.id, t.name, t.accountIds]), [
    ['g1', '组一', ['a2', 'a1']],
    ['g2', '组二', ['a3']]
  ])
  assert.equal(c.tabs[0].color, '#123456')
  assert.ok(c.tabs[1].color, '缺少颜色的组会补分配颜色')
  const a1 = c.accounts.a1
  assert.equal(a1.remark, '备注保留')
  assert.equal(a1.sleeping, true)
  assert.equal(a1.manualUsage, '88%')
  assert.equal(a1.resetDate, '2026-12-20')
  assert.equal(a1.resetTime, '09:30')
  assert.equal(a1.usage.weeklyPercent, 42)
  assert.equal(a1.usage.extraText, '12 亿个词元')
  assert.equal(a1.usage.raw, 'raw-keep')
  assert.equal(a1.usage.updatedAt, 1700000000000)
  assert.equal(c.accounts.a2.pinned, true)
  // 旧配置的其它规则保持；现有迁移（30 → 60 分钟）照旧
  assert.equal(c.rules.chat.input, 'textarea.x')
  assert.equal(c.rules.chat.sendButton, 'button.y')
  assert.equal(c.rules.usage.intervalMin, 60)
  assert.equal(c.rules.perf.memoryMode, 2)
  assert.equal(c.rules.perf.warmPoolSize, 3)
  assert.equal(c.rules.perf.pauseLoopingVideos, false)
  // 展示方式：缺省/非法回退 chat，显式 web 保留
  assert.equal(a1.viewMode, 'chat')
  assert.equal(c.accounts.a2.viewMode, 'chat')
  assert.equal(c.accounts.a3.viewMode, 'chat', '非法 viewMode 统一回退 chat')
  assert.deepEqual(c.rules.lightChat, DEFAULT_LIGHT_CHAT)
  assert.equal(c.rules.lightChat.channel, 'lightweight')
  assert.equal(c.rules.lightChat.enabled, true)
})

test('展示方式：默认 chat、显式 web 生效、休眠仍不连接', () => {
  assert.equal(effectiveViewMode({ viewMode: 'chat' }, { enabled: true }), 'chat')
  assert.equal(effectiveViewMode({ viewMode: 'web' }, { enabled: true }), 'web', '每列可切到 Web 网页')
  assert.equal(effectiveViewMode({}, { enabled: true }), 'chat', '缺省 viewMode 是轻量聊天')
  assert.equal(effectiveViewMode({ viewMode: 'web', sleeping: true }, { enabled: true }), 'web', '休眠账号不连接')
  assert.equal(effectiveViewMode({ viewMode: 'chat', sleeping: true }, { enabled: true }), 'web', '休眠账号不连接')

  const off = normalizeConfig({ ...structuredClone(legacy), rules: { ...legacy.rules, lightChat: { enabled: false } } })
  assert.equal(off.rules.lightChat.enabled, true, '旧配置关闭也迁移为始终启用轻量')
  assert.equal(off.rules.lightChat.channel, DEFAULT_LIGHT_CHAT.channel)
  assert.equal(off.accounts.a1.viewMode, 'chat')
  assert.equal(off.accounts.a2.pinned, true)
  // 原账号与配置没有被清掉
  assert.deepEqual(Object.keys(off.accounts), ['a1', 'a2', 'a3'])
})

test('重新归一化后 Web 账号保持 web，固定标记保留', () => {
  const raw = structuredClone(legacy)
  raw.accounts.a2.viewMode = 'web'
  const c = normalizeConfig(raw)
  assert.equal(c.accounts.a2.viewMode, 'web')
  const again = normalizeConfig(structuredClone(c))
  assert.equal(again.accounts.a2.viewMode, 'web')
  assert.equal(again.accounts.a2.pinned, true)
})

test('试验通道取值校验与旧 simulate 字段迁移', () => {
  const mk = (lightChat) => normalizeConfig({ rules: { lightChat } })
  assert.equal(mk({ simulate: false }).rules.lightChat.channel, 'none')
  assert.equal(mk({ simulate: true }).rules.lightChat.channel, 'simulated')
  // 已移除的 webpage（后台完整网页）不再被接受，回到默认
  assert.equal(mk({ channel: 'webpage', enabled: true }).rules.lightChat.channel, 'lightweight')
  assert.equal(mk({ channel: 'bogus' }).rules.lightChat.channel, 'lightweight')
  assert.equal(mk({ channel: 'lightweight' }).rules.lightChat.channel, 'lightweight')
  // 归一化后不再保留旧 simulate 字段
  const c = mk({ simulate: false, enabled: true })
  assert.equal('simulate' in c.rules.lightChat, false)
  assert.equal(c.rules.lightChat.enabled, true)
})


test('重置日期显示滚动后的实际日期（菜单用）', () => {
  const now = new Date(2026, 11, 19, 21, 0, 0).getTime()
  assert.equal(nextResetDateISO('2026-12-18', '13:07', now), '2026-12-25')
  assert.equal(nextResetDateISO('2026-12-02', '13:53', now), '2026-12-23')
  assert.equal(nextResetDateISO('2026-12-20', '05:42', now), '2026-12-20')
  assert.equal(nextResetDateISO(undefined, '05:42', now), null)
})

test('重置日期文案：明天统一显示「明天 HH:mm 重置」', () => {
  const now = new Date(2026, 11, 17, 22, 0, 0).getTime()
  assert.equal(resetLabel('12月18日', '01:53', '2026-12-18', now), '明天 01:53 重置')
  assert.equal(resetLabel('12月18日', '9:05', '2026-12-18', now), '明天 09:05 重置')
  assert.equal(resetLabel('12月17日', '23:30', '2026-12-17', now), '今天 23:30 重置')
  assert.equal(resetLabel('12月18日', undefined, '2026-12-18', now), '明天 00:00 重置')
})
