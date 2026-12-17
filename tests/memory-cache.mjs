// 离线 1000 次发送 + 1000 次未知发送的缓存/Memory 采样（模拟网关；不触真实网络）
import { LightweightChatTransport } from '../src/main/chat/lightweight/transport.ts'
import { MockGatewayHub, httpJson } from './lightweightMockGateway.mjs'

const hub = new MockGatewayHub()
const transport = new LightweightChatTransport({
  identityProvider: (id) => hub.identity(id),
  createGateway: (id) => hub.createClient(id),
  log: () => {}
})
const samples = []
const sample = (label) => {
  const m = process.memoryUsage()
  samples.push({ label, heapUsedMiB: +(m.heapUsed / 1048576).toFixed(1), rssMiB: +(m.rss / 1048576).toFixed(1), ...transport.debugStats() })
}

const b1 = await transport.bind('acc1')
transport.subscribe(b1, () => {})
hub.setStreamHandler('acc1', async (init) => {
  hub.msgSeq++
  const id = `u${hub.msgSeq}`
  hub.pushEvent('acc1', 'message.user', { message_id: id, display_text: init.body.items[0].text, seq: hub.msgSeq })
  return httpJson({ message_id: id, session_id: 'sess-main' })
})
sample('start')
for (let i = 0; i < 1000; i++) {
  await transport.send(b1, {
    accountId: 'acc1', conversationId: 'main', epoch: b1.epoch,
    sendId: 's' + i, localId: 'local:s' + i, text: '已验证消息文本'.repeat(10) + i, phase: 'observed'
  })
  if ((i + 1) % 100 === 0) sample('verified-' + (i + 1))
}
const b2 = await transport.bind('acc2')
transport.subscribe(b2, () => {})
hub.setStreamHandler('acc2', async () => httpJson({ error: 'offline' }, 503))
for (let i = 0; i < 1000; i++) {
  await transport.send(b2, {
    accountId: 'acc2', conversationId: 'main', epoch: b2.epoch,
    sendId: 'u-s' + i, localId: 'local:u:' + i, text: '未确认消息文本'.repeat(10) + i, phase: 'observed'
  }).catch(() => {})
  if ((i + 1) % 100 === 0) sample('unknown-' + (i + 1))
}
const finals = samples.slice(-1)[0]
console.log('CACHERESULT ' + JSON.stringify({
  samples,
  final: finals,
  peakHeapMiB: Math.max(...samples.map((s) => s.heapUsedMiB)),
  peakRssMiB: Math.max(...samples.map((s) => s.rssMiB)),
  stableHeapMiB: finals.heapUsedMiB
}))
transport.dispose()
