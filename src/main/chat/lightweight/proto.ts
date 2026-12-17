// 逆向得到的 Muse 私有网关协议：protobuf 编解码（手写最小实现，不引入依赖）。
// 帧结构：NoiseTransportFrame（分块）→ ServiceRequest/Response → ServiceFrame →
// ApplicationRequest/Response（HTTP over Noise）。

const te = new TextEncoder()
/** 一次性解码：不共享可变 TextDecoder 状态，避免流式解码污染普通字段/响应。 */
export const decodeUtf8 = (b: Uint8Array): string => new TextDecoder().decode(b)

export const cat = (...arrs: Uint8Array[]): Uint8Array => {
  let n = 0
  for (const a of arrs) n += a.length
  const out = new Uint8Array(n)
  let o = 0
  for (const a of arrs) {
    out.set(a, o)
    o += a.length
  }
  return out
}

export function varint(n: number | bigint): Uint8Array {
  let v = BigInt(n)
  if (v < 0n) throw new Error('negative varint')
  const out: number[] = []
  while (v > 0x7fn) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
  return new Uint8Array(out)
}
const tag = (num: number, wire: number): Uint8Array => varint((num << 3) | wire)
export const fVarint = (num: number, v: number | bigint): Uint8Array => cat(tag(num, 0), varint(v))
export const fBytes = (num: number, b: Uint8Array): Uint8Array => cat(tag(num, 2), varint(b.length), b)
export const fStr = (num: number, s: string): Uint8Array => fBytes(num, te.encode(s))

export function readVarint(buf: Uint8Array, pos: { i: number }): bigint {
  let n = 0n
  let shift = 0n
  for (;;) {
    if (pos.i >= buf.length) throw new Error('EOF in varint')
    const b = buf[pos.i++]
    n |= BigInt(b & 0x7f) << shift
    if (!(b & 0x80)) return n
    shift += 7n
    if (shift > 70n) throw new Error('varint too long')
  }
}

export interface PbField {
  num: number
  wire: number
  val?: bigint
  data?: Uint8Array
}

export function decodeFields(buf: Uint8Array): PbField[] {
  const out: PbField[] = []
  const pos = { i: 0 }
  while (pos.i < buf.length) {
    const t = Number(readVarint(buf, pos))
    const num = t >>> 3
    const wire = t & 7
    if (wire === 0) out.push({ num, wire, val: readVarint(buf, pos) })
    else if (wire === 2) {
      const len = Number(readVarint(buf, pos))
      if (pos.i + len > buf.length) throw new Error('EOF in bytes field')
      out.push({ num, wire, data: buf.subarray(pos.i, pos.i + len) })
      pos.i += len
    } else if (wire === 5) {
      out.push({ num, wire, data: buf.subarray(pos.i, pos.i + 4) })
      pos.i += 4
    } else if (wire === 1) {
      out.push({ num, wire, data: buf.subarray(pos.i, pos.i + 8) })
      pos.i += 8
    } else throw new Error(`bad wire type ${wire}`)
  }
  return out
}
export const gf = (fields: PbField[], num: number): PbField | undefined => fields.find((f) => f.num === num)

// ---------- 应用层 ----------
export interface AppRequestInit {
  verb: string
  path: string
  headers?: Array<[string, string]>
  body?: Uint8Array | null
  endBody?: boolean
}
export function encodeAppRequest(r: AppRequestInit): Uint8Array {
  const parts: Uint8Array[] = [fStr(1, r.verb), fStr(2, r.path)]
  for (const [k, v] of r.headers ?? []) parts.push(fBytes(3, cat(fStr(1, k), fStr(2, v))))
  if (r.body && r.body.length) parts.push(fBytes(4, r.body))
  if (r.endBody !== false) parts.push(fVarint(5, 1))
  return cat(...parts)
}
export function encodeServiceRequest(streamId: number, appReq: Uint8Array): Uint8Array {
  // ServiceFrame { stream_id = 1, request = 2 }
  const frame = cat(fVarint(1, streamId), fBytes(2, appReq))
  // ServiceRequest { service = 1 (0=daemon 省略), payload = 2 }
  return cat(fBytes(2, frame))
}
export function encodeServiceReset(streamId: number, code = 1, reason = ''): Uint8Array {
  const reset = cat(fVarint(1, code), reason ? fStr(2, reason) : new Uint8Array(0))
  const frame = cat(fVarint(1, streamId), fBytes(5, reset))
  return cat(fBytes(2, frame))
}
const CHUNK = 65489
export function encodeNoiseChunkFrames(chunkId: bigint, payload: Uint8Array): Uint8Array[] {
  const total = Math.max(1, Math.ceil(payload.length / CHUNK))
  const out: Uint8Array[] = []
  for (let i = 0; i < total; i++) {
    const part = payload.subarray(i * CHUNK, Math.min((i + 1) * CHUNK, payload.length))
    // NoiseTransportFrame { chunk_id=1, chunk_index=2, total_chunks=3, payload=4 }
    out.push(cat(fVarint(1, chunkId), fVarint(2, i), fVarint(3, total), fBytes(4, part)))
  }
  return out
}

export interface DecodedNoiseFrame {
  chunkId: string
  index: number
  total: number
  payload: Uint8Array
  /** 单帧 payload 长度（不跨块时就是整个 payload） */
  raw: Uint8Array
}
export function decodeNoiseTransportFrame(buf: Uint8Array): DecodedNoiseFrame {
  const f = decodeFields(buf)
  const chunkId = (gf(f, 1)?.val ?? 0n).toString()
  const index = Number(gf(f, 2)?.val ?? 0)
  const total = Number(gf(f, 3)?.val ?? 1)
  const payload = gf(f, 4)?.data ?? new Uint8Array(0)
  return { chunkId, index, total, payload, raw: buf }
}

export type DecodedServiceFrame =
  | { kind: 'response'; streamId: number; status: number; headers: Array<[string, string]>; inline: Uint8Array; endBody: boolean }
  | { kind: 'bodyChunk'; streamId: number; data: Uint8Array; endBody: boolean }
  | { kind: 'reset'; streamId: number; code: number; reason: string }

/** 解码 ServiceResponse{payload:ServiceFrame} 的 payload（NoiseFrameDecoder 重组后的字节） */
export function decodeServiceResponse(buf: Uint8Array): DecodedServiceFrame | null {
  const sf = decodeFields(buf)
  const frameBytes = gf(sf, 1)?.data
  if (!frameBytes) return null
  const ff = decodeFields(frameBytes)
  const streamId = Number(gf(ff, 1)?.val ?? 0)
  const resp = gf(ff, 3)
  if (resp) {
    const rf = decodeFields(resp.data ?? new Uint8Array(0))
    const status = Number(gf(rf, 1)?.val ?? 0)
    const headers: Array<[string, string]> = rf
      .filter((x) => x.num === 2 && x.data)
      .map((x) => {
        const hf = decodeFields(x.data!)
        return [decodeUtf8(gf(hf, 1)?.data ?? new Uint8Array(0)), decodeUtf8(gf(hf, 2)?.data ?? new Uint8Array(0))]
      })
    const inline = gf(rf, 3)?.data ?? new Uint8Array(0)
    const endBody = !!gf(rf, 4)?.val
    return { kind: 'response', streamId, status, headers, inline, endBody }
  }
  const body = gf(ff, 4)
  if (body) {
    const bf = decodeFields(body.data ?? new Uint8Array(0))
    return { kind: 'bodyChunk', streamId, data: gf(bf, 1)?.data ?? new Uint8Array(0), endBody: !!gf(bf, 2)?.val }
  }
  const reset = gf(ff, 5)
  if (reset) {
    const r = decodeFields(reset.data ?? new Uint8Array(0))
    return { kind: 'reset', streamId, code: Number(gf(r, 1)?.val ?? 0), reason: decodeUtf8(gf(r, 2)?.data ?? new Uint8Array(0)) }
  }
  return null
}
