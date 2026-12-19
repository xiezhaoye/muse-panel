// Muse 私有网关客户端：Noise_XX 握手 + protobuf 帧 + HTTP-over-Noise（RPC 路由）。
// 仅供本机已登录账号使用；不导出凭据。
import { NoiseXX, CipherState, parseRvChallenge } from './noise.ts'
import {
  cat,
  decodeFields,
  decodeNoiseTransportFrame,
  decodeServiceResponse,
  encodeAppRequest,
  encodeNoiseChunkFrames,
  encodeServiceRequest,
  encodeServiceReset,
  fBytes,
  gf
} from './proto.ts'

export type GatewayFetch = (
  path: string,
  init?: { method?: string; body?: unknown; signal?: AbortSignal }
) => Promise<{ status: number; json: unknown }>

export interface GatewayOptions {
  fetchJson: GatewayFetch
  log?: (kind: string, extra?: Record<string, unknown>) => void
  /** 允许在连接失败时请求唤醒云端 VM（默认 true）。只读检查应设为 false，避免产生副作用。 */
  allowWake?: boolean
  /** 覆盖连接重试间隔（测试/只读快速失败用；默认 [0,1500,3000,5000,8000]） */
  connectDelaysMs?: number[]
}

export interface HttpRequestInit {
  verb: 'GET' | 'POST' | 'DELETE' | 'PUT' | string
  path: string
  body?: unknown
  headers?: Array<[string, string]>
  timeoutMs?: number
  /** 响应体字节上限（超过即断开并报 GATEWAY_RESPONSE_TOO_LARGE，避免大文件占满内存） */
  maxBytes?: number
}

export interface HttpResult {
  status: number
  headers: Array<[string, string]>
  text: string
  /** 原始响应字节（二进制响应如图片/文件；模拟网关可不提供） */
  bytes?: Uint8Array
  json(): unknown
}

interface Channel {
  streamId: number
  status: number
  headers: Array<[string, string]>
  headResolved: boolean
  resolveHead: (h: { status: number; headers: Array<[string, string]> }) => void
  rejectHead: (e: Error) => void
  resolveDone: (r: HttpResult) => void
  rejectDone: (e: Error) => void
  parts: Uint8Array[]
  totalBytes: number
  maxBytes?: number
  onData?: (d: Uint8Array) => void
  finished: boolean
  streaming: boolean
  timer: ReturnType<typeof setTimeout> | null
}

const DEFAULT_HEADERS = (hasBody: boolean): Array<[string, string]> => [
  ['x-app-id', 'hatch-web'],
  ['x-request-id', crypto.randomUUID()],
  ['accept-language', 'zh-CN'],
  ...(hasBody ? ([['content-type', 'application/json']] as Array<[string, string]>) : [])
]

export class GatewayClient {
  wakeRequests = 0
  private ws: WebSocket | null = null
  private sendCipher: CipherState | null = null
  private recvCipher: CipherState | null = null
  private streamSeq = 0
  private channels = new Map<number, Channel>()
  private assemblies = new Map<string, { total: number; parts: Array<Uint8Array | undefined>; count: number }>()
  private recvChain: Promise<void> = Promise.resolve()
  // Noise 发送串行化：AES-GCM nonce 按发送顺序递增，多个 HTTP-over-Noise 请求并发时必须排队加密/发送
  private sendChain: Promise<void> = Promise.resolve()
  private closed = false
  private closeNotified = false
  onClose: (() => void) | null = null

  private opts: GatewayOptions

  constructor(opts: GatewayOptions) {
    this.opts = opts
  }

  private log(kind: string, extra?: Record<string, unknown>): void {
    this.opts.log?.(kind, extra)
  }

  async connect(): Promise<void> {
    const delays = this.opts.connectDelaysMs ?? [0, 1500, 3000, 5000, 8000]
    const allowWake = this.opts.allowWake !== false
    let lastErr: unknown = null
    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, delays[attempt]))
      try {
        const sessRes = await this.opts.fetchJson('/api/session?vm_state=live', { method: 'GET' })
        const sess = (sessRes.json ?? {}) as Record<string, unknown>
        const endpoint = typeof sess.endpoint_url === 'string' ? sess.endpoint_url : ''
        const vmName = typeof sess.vm_name === 'string' ? sess.vm_name : ''
        const vmId = typeof sess.vm_id === 'string' ? sess.vm_id : ''
        if (!endpoint || !(vmName || vmId)) throw new Error('GATEWAY_NO_VM')
        const tokRes = await this.opts.fetchJson('/api/hatch/token', {
          method: 'POST',
          body: { vmAddress: endpoint, vmName: vmName || vmId }
        })
        const tok = (tokRes.json ?? {}) as Record<string, unknown>
        if (typeof tok.token !== 'string' || !tok.token) throw new Error('GATEWAY_NO_TOKEN')
        const qs = new URLSearchParams({
          vm_id: vmName || vmId,
          auth_token: tok.token,
          app_id: 'hatch-web',
          app_version: '2',
          request_id: crypto.randomUUID()
        })
        if (typeof tok.notary_token === 'string' && tok.notary_token.trim()) qs.set('notary_token', tok.notary_token.trim())
        await this.openWebSocket(`wss://hatch.metaaivm.com/v1/noise?${qs.toString()}`)
        return
      } catch (err) {
        lastErr = err
        const msg = String(err instanceof Error ? err.message : err)
        this.log('connect-failed', { attempt, err: msg.slice(0, 80) })
        // RV challenge（confidential VM 回退恢复) 不重试
        if (msg.startsWith('GATEWAY_RV_CHALLENGE_UNSUPPORTED')) throw err
        // 首次失败后请求唤醒云端会话（冷启动可能需几十秒，后续重试等待）
        if (!allowWake) {
          this.log('wake-disabled', { attempt })
        } else {
          // 每次重试前都重新请求唤醒（部分网络/边缘节点首次唤醒请求可能未生效）
          try {
            const sessRes = await this.opts.fetchJson('/api/session?vm_state=live', { method: 'GET' })
            const sess = (sessRes.json ?? {}) as Record<string, unknown>
            const vmId = typeof sess.vm_id === 'string' ? sess.vm_id : ''
            if (vmId) {
              this.wakeRequests++
              await this.opts.fetchJson('/api/hatch/vm/wake', {
                method: 'POST',
                body: {
                  vm_id: vmId,
                  retry_count: attempt,
                  connect_attempt_id: crypto.randomUUID(),
                  wake_trigger: 'connect'
                }
              })
              this.log('wake-requested', { attempt })
            }
          } catch {}
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('GATEWAY_UNREACHABLE')
  }

  private async openWebSocket(url: string): Promise<void> {
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    this.closed = false
    const early: Uint8Array[] = []
    let waiter: ((v: Uint8Array | null) => void) | null = null
    let isOpen = false
    let failOpen: ((e: Error) => void) | null = null
    const next = (ms: number): Promise<Uint8Array | null> =>
      new Promise((resolve) => {
        if (early.length) return resolve(early.shift()!)
        const timer = setTimeout(() => {
          if (waiter === done) waiter = null
          resolve(null)
        }, ms)
        const done = (v: Uint8Array | null): void => {
          clearTimeout(timer)
          if (waiter === done) waiter = null
          resolve(v)
        }
        waiter = done
      })
    ws.onmessage = (e) => {
      const u = new Uint8Array(e.data as ArrayBuffer)
      if (!isOpen) {
        if (waiter) waiter(u)
        else early.push(u)
        return
      }
      this.pushRaw(u)
    }
    ws.onclose = (ev) => {
      this.log('ws-close', { code: (ev as CloseEvent).code, reason: String((ev as CloseEvent).reason ?? '').slice(0, 80), isOpen })
      if (!isOpen) {
        if (failOpen) failOpen(new Error('GATEWAY_WS_CLOSED'))
      }
      this.handleClose()
    }
    ws.onerror = (ev) => {
      this.log('ws-error', { isOpen, msg: String((ev as ErrorEvent).message ?? (ev as { error?: string }).error ?? 'error').slice(0, 120) })
      if (!isOpen) {
        if (failOpen) failOpen(new Error('GATEWAY_WS_ERROR'))
      }
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('GATEWAY_WS_OPEN_TIMEOUT')), 10_000)
      failOpen = (e) => {
        clearTimeout(timer)
        reject(e)
      }
      ws.onopen = () => {
        clearTimeout(timer)
        failOpen = null
        resolve()
      }
    })
    try {
      // Noise XX（standard 路径）
      const hs = new NoiseXX()
      await hs.init()
      const payload1 = cat(fBytes(1, crypto.getRandomValues(new Uint8Array(32))))
      const m1 = await hs.writeMessage1(payload1)
      ws.send(m1)
      const m2 = await next(10_000)
      if (!m2) throw new Error('GATEWAY_HANDSHAKE_TIMEOUT')
      const payload2 = await hs.readMessage2(m2)
      const challenge = parseRvChallenge(payload2)
      if (challenge) throw new Error(`GATEWAY_RV_CHALLENGE_UNSUPPORTED:${challenge.state}`)
      const m3 = await hs.writeMessage3(new Uint8Array(0))
      ws.send(m3)
      const keys = await hs.split()
      this.sendCipher = keys.send
      this.recvCipher = keys.recv
      isOpen = true
      // 握手期间可能已有早到帧
      for (const e of early.splice(0)) this.pushRaw(e)
      this.log('connected')
    } catch (err) {
      // 握手/打开失败时释放底层 WebSocket，避免旧连接残留
      try {
        ws.onmessage = null
        ws.onclose = null
        ws.onerror = null
        ws.close()
      } catch {}
      if (this.ws === ws) this.ws = null
      throw err
    }
  }

  private pushRaw(raw: Uint8Array): void {
    this.recvChain = this.recvChain
      .then(async () => {
        if (this.closed || !this.recvCipher) return
        const pt = await this.recvCipher.decrypt(new Uint8Array(0), raw)
        const frame = decodeNoiseTransportFrame(pt)
        let whole: Uint8Array | null = frame.payload
        if (frame.total > 1) {
          let asm = this.assemblies.get(frame.chunkId)
          if (!asm) {
            asm = { total: frame.total, parts: new Array(frame.total), count: 0 }
            this.assemblies.set(frame.chunkId, asm)
          }
          if (!asm.parts[frame.index]) asm.count++
          asm.parts[frame.index] = frame.payload
          if (asm.count < asm.total) return
          this.assemblies.delete(frame.chunkId)
          whole = cat(...asm.parts.filter((x): x is Uint8Array => !!x))
        }
        const decoded = decodeServiceResponse(whole)
        if (!decoded) return
        const ch = this.channels.get(decoded.streamId)
        if (!ch) return
        if (decoded.kind === 'response') {
          if (!ch.headResolved) {
            ch.status = decoded.status
            ch.headers = decoded.headers
            ch.headResolved = true
            // 订阅流等长期流：超时只用于等待响应头，收到头后必须清除定时器，不能把长连接当成超时请求失败
            if (ch.streaming && ch.timer) {
              clearTimeout(ch.timer)
              ch.timer = null
            }
            ch.resolveHead({ status: decoded.status, headers: decoded.headers })
          }
          if (decoded.inline.length) this.deliver(ch, decoded.inline)
          // 订阅流的响应头 end_body 不代表流结束（后续还有 bodyChunk 记录）
          if (decoded.endBody && !ch.streaming) this.finish(ch)
        } else if (decoded.kind === 'bodyChunk') {
          if (decoded.data.length) this.deliver(ch, decoded.data)
          if (decoded.endBody) this.finish(ch)
        } else if (decoded.kind === 'reset') {
          const err = Object.assign(new Error(`GATEWAY_RESET ${decoded.code} ${decoded.reason}`), { resetCode: decoded.code })
          this.failChannel(ch, err)
        }
      })
      .catch((err) => {
        this.log('decrypt-error', { err: String(err instanceof Error ? err.message : err).slice(0, 120) })
        this.handleClose()
      })
  }

  private deliver(ch: Channel, data: Uint8Array): void {
    if (ch.finished) return
    ch.totalBytes += data.length
    if (ch.maxBytes != null && ch.totalBytes > ch.maxBytes) {
      this.failChannel(ch, new Error('GATEWAY_RESPONSE_TOO_LARGE'))
      return
    }
    ch.parts.push(data)
    try {
      ch.onData?.(data)
    } catch (e) {
      this.log('ondata-error', { err: String(e).slice(0, 120) })
    }
  }

  private finish(ch: Channel): void {
    if (ch.finished) return
    ch.finished = true
    if (ch.timer) {
      clearTimeout(ch.timer)
      ch.timer = null
    }
    this.channels.delete(ch.streamId)
    const bytes = cat(...ch.parts)
    let decoded: string | null = null
    const res: HttpResult = {
      status: ch.status,
      headers: ch.headers,
      bytes,
      get text() {
        if (decoded === null) decoded = new TextDecoder().decode(bytes)
        return decoded
      },
      json() {
        return JSON.parse(this.text)
      }
    }
    ch.resolveDone(res)
  }

  private failChannel(ch: Channel, err: Error): void {
    if (ch.finished) return
    ch.finished = true
    if (ch.timer) {
      clearTimeout(ch.timer)
      ch.timer = null
    }
    this.channels.delete(ch.streamId)
    if (!ch.headResolved) ch.rejectHead(err)
    ch.rejectDone(err)
  }

  private handleClose(): void {
    if (this.closed) return
    this.closed = true
    this.ws = null
    const err = new Error('GATEWAY_CLOSED')
    for (const ch of [...this.channels.values()]) this.failChannel(ch, err)
    this.assemblies.clear()
    if (!this.closeNotified) {
      this.closeNotified = true
      this.onClose?.()
    }
  }

  private enqueueSend(task: () => Promise<void>): Promise<void> {
    const run = this.sendChain.then(task, task)
    this.sendChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private sendPayload(streamId: number, appReq: Uint8Array): Promise<void> {
    return this.enqueueSend(async () => {
      if (!this.ws || this.closed || !this.sendCipher) throw new Error('GATEWAY_NOT_CONNECTED')
      const svc = encodeServiceRequest(streamId, appReq)
      const chunkId = BigInt(crypto.getRandomValues(new Uint32Array(2))[0]) * 4294967296n + BigInt(crypto.getRandomValues(new Uint32Array(1))[0]) + 1n
      const frames = encodeNoiseChunkFrames(chunkId, svc)
      for (const f of frames) {
        const enc = await this.sendCipher.encrypt(new Uint8Array(0), f)
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('GATEWAY_CLOSED')
        this.ws.send(enc)
      }
    })
  }

  private makeChannel(
    streamId: number,
    streaming: boolean,
    onData?: (d: Uint8Array) => void,
    timeoutMs = 30_000,
    maxBytes?: number
  ): Channel {
    let resolveHead!: (h: { status: number; headers: Array<[string, string]> }) => void
    let rejectHead!: (e: Error) => void
    let resolveDone!: (r: HttpResult) => void
    let rejectDone!: (e: Error) => void
    const head = new Promise<{ status: number; headers: Array<[string, string]> }>((res, rej) => {
      resolveHead = res
      rejectHead = rej
    })
    const done = new Promise<HttpResult>((res, rej) => {
      resolveDone = res
      rejectDone = rej
    })
    // 防止未等待的 promise 引起 unhandledRejection
    head.catch(() => {})
    done.catch(() => {})
    let ch!: Channel
    ch = {
      streamId,
      status: 0,
      headers: [],
      headResolved: false,
      resolveHead,
      rejectHead,
      resolveDone,
      rejectDone,
      parts: [],
      totalBytes: 0,
      maxBytes,
      onData,
      finished: false,
      streaming,
      timer: setTimeout(() => {
        this.failChannel(ch, new Error(streaming ? 'GATEWAY_STREAM_HEAD_TIMEOUT' : 'GATEWAY_REQUEST_TIMEOUT'))
      }, timeoutMs)
    }
    this.channels.set(streamId, ch)
    return Object.assign(ch, { head, done }) as Channel & { head: Promise<{ status: number; headers: Array<[string, string]> }>; done: Promise<HttpResult> }
  }

  async http(init: HttpRequestInit): Promise<HttpResult> {
    if (!this.ws || this.closed) throw new Error('GATEWAY_NOT_CONNECTED')
    const streamId = ++this.streamSeq
    const hasBody = init.body !== undefined && init.body !== null
    const bodyBytes = hasBody ? new TextEncoder().encode(JSON.stringify(init.body)) : null
    const headers = [...DEFAULT_HEADERS(hasBody), ...(init.headers ?? [])]
    const ch = this.makeChannel(streamId, false, undefined, init.timeoutMs ?? 60_000, init.maxBytes) as Channel & { done: Promise<HttpResult> }
    const appReq = encodeAppRequest({ verb: init.verb, path: init.path, headers, body: bodyBytes, endBody: true })
    try {
      await this.sendPayload(streamId, appReq)
    } catch (e) {
      this.failChannel(ch, e instanceof Error ? e : new Error(String(e)))
    }
    return ch.done
  }

  /** 打开流式订阅（如 chat.subscribe）：返回 head（HTTP 响应头，通常 200）、cancel 与流结束/失败通知 done */
  async openStream(
    init: HttpRequestInit,
    onData: (d: Uint8Array) => void
  ): Promise<{ streamId: number; status: number; cancel: () => void; done: Promise<HttpResult> }> {
    if (!this.ws || this.closed) throw new Error('GATEWAY_NOT_CONNECTED')
    const streamId = ++this.streamSeq
    const hasBody = init.body !== undefined && init.body !== null
    const bodyBytes = hasBody ? new TextEncoder().encode(JSON.stringify(init.body)) : null
    const headers = [...DEFAULT_HEADERS(hasBody), ...(init.headers ?? [])]
    const ch = this.makeChannel(streamId, true, onData, init.timeoutMs ?? 30_000) as Channel & {
      head: Promise<{ status: number; headers: Array<[string, string]> }>
      done: Promise<HttpResult>
    }
    const appReq = encodeAppRequest({ verb: init.verb, path: init.path, headers, body: bodyBytes, endBody: true })
    try {
      await this.sendPayload(streamId, appReq)
    } catch (e) {
      this.failChannel(ch, e instanceof Error ? e : new Error(String(e)))
    }
    const head = await ch.head
    return { streamId, status: head.status, cancel: () => this.cancelStream(streamId), done: ch.done }
  }

  cancelStream(streamId: number): void {
    const ch = this.channels.get(streamId)
    if (ch) this.failChannel(ch, new Error('GATEWAY_CANCELLED'))
    void this.sendServicePayload(encodeServiceReset(streamId))
  }

  private async sendServicePayload(svc: Uint8Array): Promise<void> {
    try {
      await this.enqueueSend(async () => {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.sendCipher) return
        const chunkId =
          BigInt(crypto.getRandomValues(new Uint32Array(2))[0]) * 4294967296n + BigInt(crypto.getRandomValues(new Uint32Array(1))[0]) + 1n
        for (const f of encodeNoiseChunkFrames(chunkId, svc)) {
          const enc = await this.sendCipher.encrypt(new Uint8Array(0), f)
          if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(enc)
        }
      })
    } catch {}
  }

  close(): void {
    const ws = this.ws
    this.closed = true
    this.ws = null
    try {
      ws?.close()
    } catch {}
    const err = new Error('GATEWAY_CLOSED')
    for (const ch of [...this.channels.values()]) this.failChannel(ch, err)
    this.assemblies.clear()
  }
}

export { gf, decodeFields }
