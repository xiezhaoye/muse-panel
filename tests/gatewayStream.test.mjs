// 网关流式通道定时器回归：订阅流超时只限制等待响应头，响应头到达后长连接不能被总超时掐断
import test from 'node:test'
import assert from 'node:assert/strict'
import { GatewayClient } from '../src/main/chat/lightweight/gateway.ts'
import { cat, fBytes, fStr, fVarint } from '../src/main/chat/lightweight/proto.ts'

const enc = new TextEncoder()

// 构造一个未加密的 NoiseTransportFrame 包住的 ServiceResponse（测试中注入接受任何字节的假 recvCipher）
function wrapNoiseTransportFrame(serviceResponse) {
  return cat(fVarint(1, 1n), fVarint(2, 0), fVarint(3, 1), fBytes(4, serviceResponse))
}
function responseFrame(streamId, status, headers = [], inline = '', endBody = false) {
  const headerFields = headers.map(([k, v]) => cat(fStr(1, k), fStr(2, v)))
  const appResp = cat(
    fVarint(1, status),
    ...headerFields.map((h) => fBytes(2, h)),
    fBytes(3, enc.encode(inline)),
    fVarint(4, endBody ? 1 : 0)
  )
  const frame = cat(fVarint(1, streamId), fBytes(3, appResp))
  return wrapNoiseTransportFrame(fBytes(1, frame))
}
function bodyChunkFrame(streamId, text, endBody = false) {
  const chunk = cat(fBytes(1, enc.encode(text)), fVarint(2, endBody ? 1 : 0))
  const frame = cat(fVarint(1, streamId), fBytes(4, chunk))
  return wrapNoiseTransportFrame(fBytes(1, frame))
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

test('GatewayClient 流式订阅：收到响应头后清除 head 超时定时器，长连接持续接收 bodyChunk', async () => {
  const client = new GatewayClient({ fetchJson: async () => ({ status: 200, json: {} }) })
  client.closed = false
  client.recvCipher = { decrypt: async (_n, raw) => raw }
  const chunks = []
  let settled = false
  let headResolved = false
  const ch = client.makeChannel(11, true, (d) => chunks.push(new TextDecoder().decode(d)), 30)
  ch.resolveHead = ((orig) => (h) => {
    headResolved = true
    orig(h)
  })(ch.resolveHead)
  ch.done.then(
    () => (settled = true),
    () => (settled = true)
  )
  await client.pushRaw(responseFrame(11, 200, [['content-type', 'application/x-ndjson']]))
  await client.recvChain
  assert.equal(headResolved, true)
  assert.equal(ch.timer, null, '响应头到达后必须清除流定时器')
  assert.equal(ch.finished, false)
  await wait(70)
  assert.equal(settled, false, '长连接不应在超时后自行结束')
  assert.equal(ch.finished, false)
  assert.equal(client.channels.has(11), true)
  await client.pushRaw(bodyChunkFrame(11, '{"type":"event","event":"message.user"}\n'))
  await client.recvChain
  assert.deepEqual(chunks, ['{"type":"event","event":"message.user"}\n'])
  await client.pushRaw(bodyChunkFrame(11, '', true))
  await client.recvChain
  assert.equal(settled, true, 'endBody 才正常结束流')
  assert.equal(client.channels.has(11), false)
})

test('GatewayClient 流式订阅：响应头一直不返回时仍按超时失败', async () => {
  const client = new GatewayClient({ fetchJson: async () => ({ status: 200, json: {} }) })
  client.closed = false
  client.recvCipher = { decrypt: async (_n, raw) => raw }
  const ch = client.makeChannel(12, true, () => {}, 25)
  let rejected = false
  ch.done.catch(() => (rejected = true))
  await wait(60)
  assert.equal(ch.finished, true)
  assert.equal(rejected, true)
  assert.equal(client.channels.has(12), false)
})
