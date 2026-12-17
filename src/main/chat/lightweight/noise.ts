// 与站点实现一致的 Noise_XX_25519_AESGCM_SHA256 握手与 CipherState。
// 细节从站点打包代码复现：SHA-256 哈希、HKDF 两路输出、X25519、AES-GCM(128-bit tag)、
// nonce 为 4 字节 0 + 大端 64 位计数器。

const te = new TextEncoder()

export const sha256 = async (d: Uint8Array): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest('SHA-256', d as unknown as BufferSource))

const hmac = async (k: Uint8Array, d: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', k as unknown as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), d as unknown as BufferSource))

async function hkdf2(ck: Uint8Array, ikm: Uint8Array): Promise<[Uint8Array, Uint8Array]> {
  const temp = await hmac(ck, ikm)
  const a = await hmac(temp, new Uint8Array([1]))
  const l = await hmac(temp, catBytes(a, new Uint8Array([2])))
  return [a, l]
}

const catBytes = (...arrs: Uint8Array[]): Uint8Array => {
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

interface X25519Key {
  kp: CryptoKeyPair
  pub: Uint8Array
}

async function genX25519(): Promise<X25519Key> {
  const kp = (await crypto.subtle.generateKey({ name: 'X25519' } as AlgorithmIdentifier, true, ['deriveBits'])) as CryptoKeyPair
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))
  return { kp, pub }
}

async function x25519(kp: CryptoKeyPair, peerPub: Uint8Array): Promise<Uint8Array> {
  const pub = await crypto.subtle.importKey('raw', peerPub as unknown as BufferSource, { name: 'X25519' } as AlgorithmIdentifier, false, [])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: pub } as AlgorithmIdentifier, kp.privateKey, 256))
}

export class CipherState {
  private n = 0n
  private readonly key: Promise<CryptoKey> | null

  constructor(key?: Uint8Array | null) {
    this.key = key && key.length ? crypto.subtle.importKey('raw', key as unknown as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']) : null
  }

  private iv(): Uint8Array {
    const iv = new Uint8Array(12)
    const v = new DataView(iv.buffer)
    v.setUint32(4, Number(this.n >> 32n), false)
    v.setUint32(8, Number(this.n & 0xffffffffn), false)
    return iv
  }

  async encrypt(ad: Uint8Array, pt: Uint8Array): Promise<Uint8Array> {
    if (!this.key) return pt
    const k = await this.key
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: this.iv() as unknown as BufferSource, additionalData: ad as unknown as BufferSource, tagLength: 128 }, k, pt as unknown as BufferSource))
    this.n++
    return ct
  }

  async decrypt(ad: Uint8Array, ct: Uint8Array): Promise<Uint8Array> {
    if (!this.key) return ct
    const k = await this.key
    const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: this.iv() as unknown as BufferSource, additionalData: ad as unknown as BufferSource, tagLength: 128 }, k, ct as unknown as BufferSource))
    this.n++
    return pt
  }
}

export class NoiseXX {
  private ck: Uint8Array<ArrayBufferLike> = new Uint8Array(32)
  private h: Uint8Array<ArrayBufferLike> = new Uint8Array(32)
  private cipher = new CipherState(null)
  private e: X25519Key | null = null
  private re: Uint8Array | null = null
  serverStaticPub: Uint8Array | null = null

  async init(): Promise<void> {
    const name = te.encode('Noise_XX_25519_AESGCM_SHA256')
    const pad = new Uint8Array(32)
    pad.set(name)
    this.ck = pad.slice()
    this.h = await sha256(pad)
  }

  private async mixHash(d: Uint8Array): Promise<void> {
    this.h = await sha256(catBytes(this.h, d))
  }

  private async mixKey(ikm: Uint8Array): Promise<void> {
    const [ck, key] = await hkdf2(this.ck, ikm)
    this.ck = ck
    this.cipher = new CipherState(key)
  }

  private async encryptAndHash(pt: Uint8Array): Promise<Uint8Array> {
    const ct = await this.cipher.encrypt(this.h, pt)
    await this.mixHash(ct)
    return ct
  }

  private async decryptAndHash(ct: Uint8Array): Promise<Uint8Array> {
    const pt = await this.cipher.decrypt(this.h, ct)
    await this.mixHash(ct)
    return pt
  }

  async writeMessage1(payload: Uint8Array): Promise<Uint8Array> {
    this.e = await genX25519()
    await this.mixHash(this.e.pub)
    return catBytes(this.e.pub, await this.encryptAndHash(payload))
  }

  async readMessage2(msg: Uint8Array): Promise<Uint8Array> {
    if (!this.e || msg.length < 96) throw new Error('NOISE_MSG2_TOO_SHORT')
    const re = msg.subarray(0, 32)
    await this.mixHash(re)
    this.re = re
    await this.mixKey(await x25519(this.e.kp, re))
    const sPub = await this.decryptAndHash(msg.subarray(32, 80))
    this.serverStaticPub = sPub
    await this.mixKey(await x25519(this.e.kp, sPub))
    return this.decryptAndHash(msg.subarray(80))
  }

  async writeMessage3(payload: Uint8Array): Promise<Uint8Array> {
    if (!this.re) throw new Error('NOISE_BAD_STATE')
    const f = await genX25519()
    const sCt = await this.encryptAndHash(f.pub)
    await this.mixKey(await x25519(f.kp, this.re))
    const pCt = await this.encryptAndHash(payload)
    return catBytes(sCt, pCt)
  }

  async split(): Promise<{ send: CipherState; recv: CipherState }> {
    const [k1, k2] = await hkdf2(this.ck, new Uint8Array(0))
    return { send: new CipherState(k1), recv: new CipherState(k2) }
  }
}

/** 解析网关 message2 的 payload：若为 RV challenge 信封（site 未知/损坏信封则按 standard 处理，与站点实现一致） */
export function parseRvChallenge(payload: Uint8Array): { state: 'unprovisioned' | 'provisioned'; attestationLen: number; vmProofLen: number } | null {
  try {
    // 这里仅做字段级检查，避免依赖 proto 解码器
    let pos = 0
    let attLen = 0
    let state = 0
    let nonceLen = 0
    let proofLen = 0
    const readVarint = (): bigint => {
      let n = 0n
      let shift = 0n
      for (;;) {
        if (pos >= payload.length) throw new Error('eof')
        const b = payload[pos++]
        n |= BigInt(b & 0x7f) << shift
        if (!(b & 0x80)) return n
        shift += 7n
      }
    }
    while (pos < payload.length) {
      const t = Number(readVarint())
      const num = t >>> 3
      const wire = t & 7
      if (wire === 0) {
        const v = readVarint()
        if (num === 2) state = Number(v)
      } else if (wire === 2) {
        const len = Number(readVarint())
        if (pos + len > payload.length) throw new Error('eof')
        pos += len
        if (num === 1) attLen = len
        else if (num === 3) nonceLen = len
        else if (num === 4) proofLen = len
      } else if (wire === 5) pos += 4
      else if (wire === 1) pos += 8
      else throw new Error('wire')
    }
    if (!attLen || nonceLen !== 32) return null
    if (state === 1) return { state: 'unprovisioned', attestationLen: attLen, vmProofLen: proofLen }
    if (state === 2 && proofLen === 32) return { state: 'provisioned', attestationLen: attLen, vmProofLen: proofLen }
    return null
  } catch {
    return null
  }
}
