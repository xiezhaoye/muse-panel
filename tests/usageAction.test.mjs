// Muse「使用情况」Next.js Server Action 响应解析（轻量接口路径，不再开离屏窗口）
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseUsageSubscriptionAction } from '../src/shared/usage-read.ts'

const sample = [
  '0:{"a":"$@1","q":"","i":false}',
  '1:' + JSON.stringify({
    success: true,
    subscription: {
      subscriptionType: 'FREE',
      tier: { tierId: 'hatch_free', name: 'Muse 免费版', tierCode: 'HATCH_FREE', isPaid: false, rank: 0 },
      usage: { state: 'METERED', percentUsed: 7, resetsAt: 1798232130, quotaStatus: 'SUFFICIENT' },
      statusSubtitle: '周限额重置时间：12月25日',
      usageRowLabel: '免费版',
      usageRowValueLabel: '已使用 7%',
      topupBalance: 840000000,
      topupTotal: 840000000,
      topupRowLabel: '额外的使用额度',
      topupRowValueLabel: '已使用 12%（剩余 210\u00a0亿个词元）'
    }
  })
].join('\n')

test('解析 Server Action flight：周额度/额外额度/重置日期/余额', () => {
  const parsed = parseUsageSubscriptionAction(sample)
  assert.ok(parsed)
  assert.deepEqual(parsed.structured, {
    weeklyPercent: 7,
    extraPercent: 12,
    resetText: '12月25日',
    extraText: '210亿个词元',
    extraBalance: 840000000,
    extraTotal: 840000000
  })
  assert.match(parsed.raw, /已使用 7%/)
  assert.match(parsed.raw, /剩余 210 亿个词元/)
})

test('没有 subscription 或字段缺失时返回 null，触发离屏页面兜底', () => {
  assert.equal(parseUsageSubscriptionAction(''), null)
  assert.equal(parseUsageSubscriptionAction('0:{"a":"$@1","q":"","i":false}\n1:{"title":"Meta 账户"}'), null)
  assert.equal(parseUsageSubscriptionAction('0:notjson'), null)
  const onlyEmpty = '0:{}\n1:{"subscription":{"tier":{"name":"x"}}}'
  assert.equal(parseUsageSubscriptionAction(onlyEmpty), null)
})

test('缺 percentUsed 时从文案兜底解析百分比', () => {
  const text = '0:{"subscription":{"usage":{},"usageRowValueLabel":"已使用 3%","topupRowValueLabel":"已使用 5%（剩余 10 亿个词元）","statusSubtitle":"周限额重置时间：12月24日"}}'
  const parsed = parseUsageSubscriptionAction(text)
  assert.ok(parsed)
  assert.equal(parsed.structured.weeklyPercent, 3)
  assert.equal(parsed.structured.extraPercent, 5)
  assert.equal(parsed.structured.resetText, '12月24日')
  assert.equal(parsed.structured.extraText, '10 亿个词元')
})

test('英文版响应：解析 used % / tokens left / resets on，并用 balance 兜底额外额度', () => {
  const text = '0:' + JSON.stringify({
    subscription: {
      usage: { percentUsed: 4, resetsAt: 1798232130 },
      statusSubtitle: 'Weekly limit resets on Dec 25',
      usageRowLabel: 'Free plan',
      usageRowValueLabel: '4% used',
      topupBalance: 1229093608,
      topupTotal: 1240000000,
      topupRowLabel: 'Additional tokens',
      topupRowValueLabel: '1% used (30B tokens left)'
    }
  })
  const parsed = parseUsageSubscriptionAction(text)
  assert.ok(parsed)
  assert.equal(parsed.structured.weeklyPercent, 4)
  assert.equal(parsed.structured.extraPercent, 1)
  assert.equal(parsed.structured.resetText, 'Dec 25')
  assert.equal(parsed.structured.extraText, '307亿个词元')
  assert.equal(parsed.structured.extraBalance, 1229093608)
})
