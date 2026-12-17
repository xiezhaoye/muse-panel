// 轻量通道协议层单元测试：protobuf 编解码、帧分块、Noise 加密状态（不含网络）
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  cat,
  varint,
  fVarint,
  fBytes,
  fStr,
  decodeFields,
  gf,
  encodeAppRequest,
  encodeServiceRequest,
  encodeNoiseChunkFrames,
  decodeNoiseTransportFrame,
  decodeServiceResponse
} from '../src/main/chat/lightweight/proto.ts'
import { CipherState, parseRvChallenge, NoiseXX } from '../src/main/chat/lightweight/noise.ts'

test('varint 与字段解码', () => {
  assert.deepEqual([...varint(0)], [0])
  assert.deepEqual([...varint(300)], [0xac, 0x02])
  const buf = cat(fStr(1, 'GET'), fStr(2, '/chat/history?limit=30'), fBytes(4, new Uint8Array([1, 2, 3])), fVarint(5, 1))
  const fields = decodeFields(buf)
  assert.equal(new TextDecoder().decode(gf(fields, 1).data), 'GET')
  assert.equal(new TextDecoder().decode(gf(fields, 2).data), '/chat/history?limit=30')
  assert.deepEqual([...gf(fields, 4).data], [1, 2, 3])
  assert.equal(gf(fields, 5).val, 1n)
})

test('应用请求 → ServiceRequest → 分块帧并可解析回字段', () => {
  const appReq = encodeAppRequest({
    verb: 'POST',
    path: '/chat/stream',
    headers: [['x-app-id', 'hatch-web'], ['content-type', 'application/json']],
    body: new TextEncoder().encode('{"items":[]}'),
    endBody: true
  })
  const reqFields = decodeFields(appReq)
  assert.equal(new TextDecoder().decode(gf(reqFields, 1).data), 'POST')
  const headers = reqFields.filter((f) => f.num === 3).map((f) => {
    const hf = decodeFields(f.data)
    return [new TextDecoder().decode(gf(hf, 1).data), new TextDecoder().decode(gf(hf, 2).data)]
  })
  assert.deepEqual(headers, [['x-app-id', 'hatch-web'], ['content-type', 'application/json']])
  const svc = encodeServiceRequest(7, appReq)
  const frames = encodeNoiseChunkFrames(123456789n, svc)
  assert.equal(frames.length, 1)
  const decoded = decodeNoiseTransportFrame(frames[0])
  assert.equal(decoded.chunkId, '123456789')
  assert.equal(decoded.index, 0)
  assert.equal(decoded.total, 1)
  assert.deepEqual([...decoded.payload], [...svc])
  // 大载荷分块
  const big = new Uint8Array(65489 * 2 + 10).fill(7)
  const bigFrames = encodeNoiseChunkFrames(1n, big)
  assert.equal(bigFrames.length, 3)
  assert.equal(decodeNoiseTransportFrame(bigFrames[2]).total, 3)
  assert.equal(decodeNoiseTransportFrame(bigFrames[2]).payload.length, 10)
})

test('ServiceResponse 解码：HTTP 响应头/状态与 bodyChunk、reset', () => {
  const header = (k, v) => cat(fStr(1, k), fStr(2, v))
  const appResponse = cat(fVarint(1, 200), fBytes(2, header('content-type', 'application/json')), fBytes(3, new TextEncoder().encode('{"ok":true}')), fVarint(4, 1))
  const frame = cat(fVarint(1, 5), fBytes(3, appResponse))
  const serviceResponse = fBytes(1, frame)
  const dec = decodeServiceResponse(serviceResponse)
  assert.equal(dec.kind, 'response')
  assert.equal(dec.streamId, 5)
  assert.equal(dec.status, 200)
  assert.deepEqual(dec.headers, [['content-type', 'application/json']])
  assert.equal(new TextDecoder().decode(dec.inline), '{"ok":true}')
  assert.equal(dec.endBody, true)

  const bodyFrame = cat(fVarint(1, 5), fBytes(4, cat(fBytes(1, new TextEncoder().encode('line\n')), fVarint(2, 1))))
  const dec2 = decodeServiceResponse(fBytes(1, bodyFrame))
  assert.equal(dec2.kind, 'bodyChunk')
  assert.equal(new TextDecoder().decode(dec2.data), 'line\n')
  assert.equal(dec2.endBody, true)

  const resetFrame = cat(fVarint(1, 5), fBytes(5, cat(fVarint(1, 1), fStr(2, 'client timeout'))))
  const dec3 = decodeServiceResponse(fBytes(1, resetFrame))
  assert.equal(dec3.kind, 'reset')
  assert.equal(dec3.code, 1)
  assert.equal(dec3.reason, 'client timeout')
})

test('Noise CipherState：AES-GCM 加解密与 nonce 递增', async () => {
  const key = crypto.getRandomValues(new Uint8Array(32))
  const a = new CipherState(key)
  const b = new CipherState(key)
  const c1 = await a.encrypt(new Uint8Array(0), new TextEncoder().encode('hello noise'))
  const p1 = await b.decrypt(new Uint8Array(0), c1)
  assert.equal(new TextDecoder().decode(p1), 'hello noise')
  const c2 = await a.encrypt(new Uint8Array(0), new TextEncoder().encode('第二帧'))
  const p2 = await b.decrypt(new Uint8Array(0), c2)
  assert.equal(new TextDecoder().decode(p2), '第二帧')
  // 错误 AD 必须失败（认证标签校验）
  const c3 = await a.encrypt(new Uint8Array(0), new TextEncoder().encode('x'))
  await assert.rejects(() => b.decrypt(new Uint8Array([1]), c3))
})

test('NoiseXX 握手状态机：消息长度与阶段约束', async () => {
  const hs = new NoiseXX()
  await hs.init()
  const payload1 = fBytes(1, crypto.getRandomValues(new Uint8Array(32)))
  const m1 = await hs.writeMessage1(payload1)
  assert.equal(m1.length, 32 + payload1.length)
  await assert.rejects(() => hs.readMessage2(new Uint8Array(50)), /NOISE_MSG2_TOO_SHORT/)
})

test('RV challenge 信封解析：普通 attestation 返回 null，合法信封返回 state', () => {
  // 普通 attestation 字节（非信封结构）
  const plain = crypto.getRandomValues(new Uint8Array(70))
  assert.equal(parseRvChallenge(plain), null)
  const env = cat(fBytes(1, new Uint8Array(64)), fVarint(2, 2), fBytes(3, new Uint8Array(32)), fBytes(4, new Uint8Array(32)))
  assert.deepEqual(parseRvChallenge(env), { state: 'provisioned', attestationLen: 64, vmProofLen: 32 })
  const fresh = cat(fBytes(1, new Uint8Array(64)), fVarint(2, 1), fBytes(3, new Uint8Array(32)))
  assert.deepEqual(parseRvChallenge(fresh), { state: 'unprovisioned', attestationLen: 64, vmProofLen: 0 })
})

test('普通响应/字段解码不受流式 UTF-8 解码状态影响', async () => {
  const stream = new TextDecoder()
  const you = new TextEncoder().encode('你')
  assert.equal(stream.decode(you.slice(0, 2), { stream: true }), '')
  // 此时共享的旧 TextDecoder 会带半截状态；普通解码头字段必须独立正确
  const header = (k, v) => cat(fStr(1, k), fStr(2, v))
  const appResponse = cat(
    fVarint(1, 200),
    fBytes(2, header('x-信息', '中文😀')),
    fBytes(3, new TextEncoder().encode('{"text":"普通响应😀"}')),
    fVarint(4, 1)
  )
  const frame = cat(fVarint(1, 5), fBytes(3, appResponse))
  const dec = decodeServiceResponse(fBytes(1, frame))
  assert.equal(dec.kind, 'response')
  assert.deepEqual(dec.headers, [['x-信息', '中文😀']])
  assert.equal(new TextDecoder().decode(dec.inline), '{"text":"普通响应😀"}')
  assert.equal(stream.decode(you.slice(2), { stream: true }), '你')
})
