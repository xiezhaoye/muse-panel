// 真实轻量通道：直接与 Muse 私有网关（wss://hatch.metaaivm.com/v1/noise）通信，
// 不加载任何账号网页 / BrowserWindow。协议经逆向验证（Noise XX + protobuf 帧 + HTTP-over-Noise）。
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Binding, ChatEvent, ChatTransport, History, HistoryQuery, Message, Payload, Send, Work } from '../model.ts'
import {
  ATTACHMENT_LIMITS,
  type AttachmentInfo,
  type ChatSessionInfo,
  type PendingAttachmentInput
} from '../../../shared/chat.ts'
import { GatewayClient, type GatewayFetch, type HttpRequestInit, type HttpResult } from './gateway.ts'
import {
  attachmentsFrom,
  encodeDaemonPath,
  extractPresentation,
  inferMimeFromName,
  isTrustedMediaHost,
  resolveMime,
  sanitizeFileName,
  RESOURCE_LIMITS,
  type ResourceRef
} from './media.ts'

const logClean = (kind: string, extra?: Record<string, unknown>): void => {
  if (process.env.MUSE_PANEL_CHAT_LOG) console.log(`[lightweight] ${kind}${extra ? ' ' + JSON.stringify(extra).slice(0, 200) : ''}`)
}

let electronSessionP: Promise<typeof import('electron').session> | null = null
const electronSession = () => (electronSessionP ??= import('electron').then((m) => m.session))
let electronAppP: Promise<typeof import('electron').app> | null = null
const electronApp = () => (electronAppP ??= import('electron').then((m) => m.app))

const cleanText = (s: unknown): string => (typeof s === 'string' ? s.replace(/\r\n/g, '\n').trim() : '')
const rawText = (s: unknown): string => (typeof s === 'string' ? s.replace(/\r\n/g, '\n') : '')
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined

function sameSendText(a: string, b: string): boolean {
  const x = cleanText(a)
  const y = cleanText(b)
  if (x === y) return true
  if (x.length < 20 || y.length < 20) return false
  return x.slice(0, 14) === y.slice(0, 14) && x.slice(-14) === y.slice(-14)
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text)
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const UPLOAD_CHUNK_BYTES = 256 * 1024

function buildUploadRelPath(filename: string, idx: number): string {
  const clean = (filename || 'file').trim()
  const dot = clean.lastIndexOf('.')
  const stem = dot > 0 ? clean.slice(0, dot) : clean
  const extRaw = dot > 0 ? clean.slice(dot) : ''
  let safeStem = ''
  for (const ch of stem) {
    safeStem += /[A-Za-z0-9._-]/.test(ch) ? ch : '_'
    if (safeStem.length >= 48) break
  }
  if (!safeStem) safeStem = 'file'
  const safeExt = extRaw.slice(0, 16).replace(/[^A-Za-z0-9.]/g, '')
  const tag = crypto.randomUUID().replace(/-/g, '').slice(0, 6)
  return `workspace/user/files/${safeStem}_${idx}_${tag}${safeExt}`
}

function mergeAttachmentList(existing: AttachmentInfo[] | undefined, list: AttachmentInfo[], limit = 8): AttachmentInfo[] {
  const out = [...(existing ?? [])]
  const seen = new Set(out.map((a) => `${a.kind}|${a.title}|${a.mime ?? ''}|${a.resourceId ?? ''}`))
  for (const a of list) {
    const key = `${a.kind}|${a.title}|${a.mime ?? ''}|${a.resourceId ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(a)
  }
  return out.slice(0, limit)
}

/** #6：各缓存条数/字节硬上限，达到后按最旧可用项淘汰。 */
export const CACHE_LIMITS = {
  recs: 200,
  seqByMessage: 500,
  verified: 200,
  unresolved: 200,
  subBufBytes: 1024 * 1024,
  olderPages: 300
} as const

interface Rec {
  messageId: string
  role: 'user' | 'assistant' | 'subtask'
  text: string
  revision: number
  ended: boolean
  turnId?: string
  parentId?: string
  at: number
  hasAttachment?: boolean
  attachments?: AttachmentInfo[]
  sendId?: string
  /** #2：本地记录版本（内部单调计数），用于判断异步历史响应是否已过期 */
  version: number
}

interface PendingSend {
  sendId: string
  clientToken: string
  deviceId: string
  createdAt: number
  text?: string
  baseline?: Set<string>
  messageId?: string
  unknown?: boolean
  /** #5：正文相同只记为候选，不作为投递确认 */
  candidates: Set<string>
  conflict?: boolean
  timer?: ReturnType<typeof setTimeout> | null
}

/** 已离开当前连接但仍需核对的未知发送（最小信息，不含正文/基线） */
interface UnresolvedSend {
  sendId: string
  clientToken: string
  deviceId: string
  createdAt: number
  /** 最小正文指纹（长度 + 双哈希）：只用于在同一设备 node_id 命中时区分多条未确认发送，不保存原文 */
  fingerprint?: { len: number; h1: number; h2: number }
}

function fingerprint(text: string): { len: number; h1: number; h2: number } {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
  }
  return { len: text.length, h1, h2 }
}

export interface Identity {
  userId: string
  conversationId?: string
}

/** 真实 GatewayClient 与测试模拟网关的共同接口（#P0 验收要求可注入模拟网关） */
export interface GatewayLike {
  onClose: (() => void) | null
  connect(): Promise<void>
  close(): void
  http(init: HttpRequestInit): Promise<HttpResult>
  openStream(
    init: HttpRequestInit,
    onData: (d: Uint8Array) => void
  ): Promise<{ streamId: number; status: number; cancel: () => void; done?: Promise<unknown> }>
}

interface State {
  accountId: string
  epoch: number
  binding: Binding
  seq: number
  listeners: Set<(e: ChatEvent) => void>
  client: GatewayLike | null
  generation: number
  reconnectTimer: ReturnType<typeof setTimeout> | null
  heartbeatTimer: ReturnType<typeof setInterval> | null
  pingInFlight: boolean
  disposed: boolean
  connected: boolean
  blockedReason: string | null
  /** #1：每条订阅流独立的解码器与行缓冲，断线/重连/解绑重置 */
  subDecoder: TextDecoder
  subBuf: string
  subBufBytes: number
  recs: Map<string, Rec>
  seqByMessage: Map<string, number>
  pending: Map<string, PendingSend>
  verified: Map<string, string>
  approvals: Map<string, string>
  /** 生成物资源引用（resourceId → 内部路径/URL，不含文件内容） */
  resources: Map<string, ResourceRef>
  /** 主会话的 thread_id（chat.unread_count 返回，chat.mark_seen 需要） */
  unreadThreadId: string | null
  activeTools: Map<string, { turnId: string; kind: 'tool' | 'subtask' }>
  turnEnded: Set<string>
  deviceId: string
  lastAssistantTurn: string | null
  transcriptRevision: number | null
  subscriptionSessionId: string | null
  /** 本地记录变更版本号，异步历史响应据此判断是否过期 */
  clock: number
}

export interface LightweightChatTransportOptions {
  log?: (kind: string, extra?: Record<string, unknown>) => void
  /** 测试可调短重连间隔（默认 2000/4000ms） */
  reconnectDelayMs?: number
  reconnectMaxDelayMs?: number
  /** 只读检查应为 false：连接失败时不请求唤醒云端 VM（默认 true） */
  allowWake?: boolean
  /** 连接重试间隔（测试/只读快速失败用） */
  connectDelaysMs?: number[]
  /** 测试可注入；默认使用账号的 persist:muse-<id> 登录分区 */
  fetchFactory?: (accountId: string) => GatewayFetch
  /** 测试可注入模拟网关；省略时使用真实 GatewayClient */
  createGateway?: (accountId: string, opts: { fetchJson: GatewayFetch; log: (kind: string, extra?: Record<string, unknown>) => void }) => GatewayLike
  /** 登录身份核对；默认调用站点 /api/auth/check 取真实 viewer_id */
  identityProvider?: (accountId: string) => Promise<Identity>
  /** 连接心跳间隔（ms，默认 25000；设为 0 关闭，测试可调短） */
  heartbeatMs?: number
  /** 持久设备标识 node_id；测试可注入，默认存 Electron userData/lightweight-devices.json */
  deviceIdFactory?: (accountId: string) => Promise<string> | string
  /** 测试用设备标识存储路径（省略时使用 Electron userData） */
  deviceStorePath?: string
  /** 测试可注入：按 http(s) 地址取回资源字节（仅可信媒体域；默认走 Electron 登录分区 fetch） */
  fetchResourceUrl?: (
    accountId: string,
    url: string,
    maxBytes: number
  ) => Promise<{ status: number; bytes: Uint8Array; contentType?: string }>
}

export class LightweightChatTransport implements ChatTransport {
  private states = new Map<string, State>()
  private epochs = new Map<string, number>()
  private unresolvedByAccount = new Map<string, Map<string, UnresolvedSend>>()
  /** 生成物读取按账号串行：避免同时发起多条 /fs/raw 大响应导致网关连接被对端断开 */
  private resourceQueues = new Map<string, Promise<void>>()
  private logFn: (kind: string, extra?: Record<string, unknown>) => void
  private opts: LightweightChatTransportOptions

  constructor(opts: LightweightChatTransportOptions = {}) {
    this.opts = opts
    this.logFn = opts.log ?? logClean
  }

  private log(accountId: string, kind: string, extra?: Record<string, unknown>): void {
    this.logFn(kind, { accountId, ...(extra ?? {}) })
  }

  private defaultFetch(accountId: string): GatewayFetch {
    return async (path, init = {}) => {
      const ses = (await electronSession()).fromPartition(`persist:muse-${accountId}`)
      const headers: Record<string, string> = { Origin: 'https://muse.ai', Referer: 'https://muse.ai/' }
      if (init.body !== undefined) headers['Content-Type'] = 'application/json'
      const res = await ses.fetch(`https://muse.ai${path}`, {
        method: init.method ?? 'GET',
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        cache: 'no-store',
        signal: init.signal ?? AbortSignal.timeout(8000)
      })
      const text = await res.text()
      let json: unknown = null
      try {
        json = JSON.parse(text)
      } catch {}
      return { status: res.status, json }
    }
  }

  private fetchFor(accountId: string): GatewayFetch {
    return this.opts.fetchFactory ? this.opts.fetchFactory(accountId) : this.defaultFetch(accountId)
  }

  /** 读取真实登录身份；拿不到就明确失败，不用本地 accountId 冒充。 */
  private async identityFor(accountId: string): Promise<Identity> {
    if (this.opts.identityProvider) {
      const id = await this.opts.identityProvider(accountId)
      const userId = str(id?.userId)
      if (!userId) throw new Error('IDENTITY_UNKNOWN')
      return { userId, conversationId: str(id.conversationId) ?? 'main' }
    }
    const fetchJson = this.fetchFor(accountId)
    let lastErr: unknown = null
    let missingViewer = false
    const TRANSIENT_HTTP = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524])
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, attempt === 1 ? 200 : 500))
      let res: { status: number; json: unknown } | null = null
      try {
        res = await fetchJson('/api/auth/check', { method: 'POST' })
      } catch (e) {
        lastErr = e
        this.log(accountId, 'identity-fetch-error', {
          attempt,
          err: (e instanceof Error ? e.message : String(e)).slice(0, 120)
        })
        continue
      }
      if (res.status === 401 || res.status === 403) throw new Error('LOGIN_REQUIRED')
      if (res.status < 200 || res.status >= 300) {
        const transient = TRANSIENT_HTTP.has(res.status)
        this.log(accountId, 'identity-http-error', { attempt, status: res.status, transient })
        if (transient) {
          lastErr = new Error(`HTTP_${res.status}`)
          continue
        }
        // 其它非 2xx 也不当作身份变化（避免一次偶发 HTTP 状态清空会话），归类为暂不可用
        throw new Error(`IDENTITY_UNAVAILABLE:HTTP_${res.status}`)
      }
      const j = obj(res.json) ?? {}
      const nested = obj(j.identity)
      const userId = str(j.viewer_id) ?? str(j.viewerId) ?? str(nested?.userId) ?? str(nested?.user_id)
      if (userId) return { userId, conversationId: 'main' }
      missingViewer = true
      lastErr = new Error('MISSING_VIEWER')
      this.log(accountId, 'identity-missing-viewer', {
        attempt,
        status: res.status,
        keys: Object.keys(j).slice(0, 12),
        ok: typeof j.ok === 'boolean' ? j.ok : undefined,
        outcome: str(j.outcome),
        type: str(j.type),
        reason: str(j.reason)
      })
    }
    const lastMsg = lastErr instanceof Error ? lastErr.message : String(lastErr)
    if (missingViewer && lastMsg === 'MISSING_VIEWER') throw new Error('IDENTITY_UNKNOWN')
    throw new Error(`IDENTITY_UNAVAILABLE:${lastMsg}`)
  }

  private async checkIdentity(st: State): Promise<{ ok: true } | { ok: false; code: string }> {
    let id: Identity
    try {
      id = await this.identityFor(st.accountId)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (msg === 'LOGIN_REQUIRED') return { ok: false, code: 'LOGIN_REQUIRED' }
      if (msg.startsWith('IDENTITY_UNAVAILABLE')) return { ok: false, code: 'IDENTITY_UNAVAILABLE' }
      return { ok: false, code: 'IDENTITY_UNKNOWN' }
    }
    if (id.userId !== st.binding.userId) return { ok: false, code: 'IDENTITY_MISMATCH' }
    // 旁聊会话 id 来自 sessions.list，与 /api/auth/check 的默认主会话不同，不能拿默认主会话直接比较
    if (st.binding.conversationId === 'main' && (id.conversationId ?? 'main') !== 'main') {
      return { ok: false, code: 'CONVERSATION_CHANGED' }
    }
    return { ok: true }
  }

  private createGateway(accountId: string): GatewayLike {
    const fetchJson = this.fetchFor(accountId)
    const log = (kind: string, extra?: Record<string, unknown>): void => this.log(accountId, kind, extra)
    if (this.opts.createGateway) return this.opts.createGateway(accountId, { fetchJson, log })
    return new GatewayClient({ fetchJson, log, allowWake: this.opts.allowWake, connectDelaysMs: this.opts.connectDelaysMs })
  }

  private async deviceIdFor(accountId: string): Promise<string> {
    if (this.opts.deviceIdFactory) {
      const id = str(await this.opts.deviceIdFactory(accountId))
      if (id) return id
    }
    try {
      const storePath =
        this.opts.deviceStorePath ?? join((await electronApp()).getPath('userData'), 'lightweight-devices.json')
      let map: Record<string, string> = {}
      try {
        const raw = JSON.parse(readFileSync(storePath, 'utf8')) as unknown
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) map = raw as Record<string, string>
      } catch {}
      const existing = str(map[accountId])
      if (existing) return existing
      const id = crypto.randomUUID()
      map[accountId] = id
      mkdirSync(dirname(storePath), { recursive: true })
      writeFileSync(storePath, JSON.stringify(map, null, 2), { mode: 0o600 })
      try {
        chmodSync(storePath, 0o600)
      } catch {}
      return id
    } catch (e) {
      this.log(accountId, 'device-id-fallback', { err: String(e instanceof Error ? e.message : e).slice(0, 100) })
      return crypto.randomUUID()
    }
  }

  async bind(accountId: string): Promise<Binding & { userId: string }> {
    return this.doBind(accountId, '')
  }

  async bindConversation(accountId: string, conversationId: string): Promise<Binding & { userId: string }> {
    return this.doBind(accountId, conversationId)
  }

  private async doBind(accountId: string, requested: string): Promise<Binding & { userId: string }> {
    this.closeAccount(accountId)
    const epoch = (this.epochs.get(accountId) ?? 0) + 1
    this.epochs.set(accountId, epoch)
    const identity = await this.identityFor(accountId)
    const deviceId = await this.deviceIdFor(accountId)
    const requestedConv = typeof requested === 'string' && requested.trim() ? requested.trim() : ''
    const binding: Binding = {
      accountId,
      conversationId: requestedConv || identity.conversationId || 'main',
      epoch,
      userId: identity.userId
    }
    const state: State = {
      accountId,
      epoch,
      binding,
      seq: 0,
      listeners: new Set(),
      client: null,
      generation: 0,
      reconnectTimer: null,
      heartbeatTimer: null,
      pingInFlight: false,
      disposed: false,
      connected: false,
      blockedReason: null,
      subDecoder: new TextDecoder(),
      subBuf: '',
      subBufBytes: 0,
      recs: new Map(),
      seqByMessage: new Map(),
      pending: new Map(),
      verified: new Map(),
      approvals: new Map(),
      resources: new Map(),
      unreadThreadId: null,
      activeTools: new Map(),
      turnEnded: new Set(),
      deviceId,
      lastAssistantTurn: null,
      transcriptRevision: null,
      subscriptionSessionId: null,
      clock: 0
    }
    this.states.set(accountId, state)
    try {
      await this.openConnection(state, false)
    } catch (err) {
      this.closeAccount(accountId, state)
      throw err
    }
    state.binding = binding
    return { ...binding, userId: identity.userId }
  }

  /** 账号在 Muse 设置里的显示名（仅首次身份确认 UI 用；异步按需读取，不阻塞连接/历史） */
  async fetchDisplayName(accountId: string): Promise<string | undefined> {
    const client = this.states.get(accountId)?.client
    if (!client) return undefined
    try {
      const res = await client.http({ verb: 'GET', path: '/identity', timeoutMs: 3000 })
      if (res.status < 200 || res.status >= 300) return undefined
      const body = parseJson(res.text)
      const result = obj(body?.result) ?? obj(body) ?? {}
      return str(result.name) ?? str(result.display_name) ?? str(result.username)
    } catch {
      return undefined
    }
  }

  private channel(b: Binding): State {
    const st = this.states.get(b.accountId)
    if (!st || st.disposed || st.epoch !== b.epoch || st.binding.conversationId !== b.conversationId) {
      throw new Error('STALE_BINDING')
    }
    return st
  }

  private emit(st: State, payload: Payload): ChatEvent {
    const event = { ...payload, ...st.binding, seq: ++st.seq } as ChatEvent
    for (const fn of st.listeners) {
      try {
        fn(event)
      } catch (e) {
        this.log(st.accountId, 'listener-error', { err: String(e).slice(0, 120) })
      }
    }
    return event
  }

  local(binding: Binding, payload: Payload): ChatEvent {
    const st = this.channel(binding)
    return { ...payload, ...st.binding, seq: ++st.seq } as ChatEvent
  }

  private resetStream(st: State): void {
    // #1：断开/重连/解绑时丢弃半截 UTF-8 与未完成行
    st.subDecoder = new TextDecoder()
    st.subBuf = ''
    st.subBufBytes = 0
  }

  private stopHeartbeat(st: State): void {
    if (st.heartbeatTimer) clearInterval(st.heartbeatTimer)
    st.heartbeatTimer = null
    st.pingInFlight = false
  }

  private startHeartbeat(st: State): void {
    this.stopHeartbeat(st)
    const ms = this.opts.heartbeatMs ?? 25000
    if (!(ms > 0)) return
    const timer = setInterval(() => {
      if (st.disposed || !st.connected || !st.client || st.pingInFlight) return
      const client = st.client
      st.pingInFlight = true
      void client
        .http({ verb: 'POST', path: '/api/ping', body: {}, timeoutMs: 8000 })
        .then((r) => {
          if (r.status < 200 || r.status >= 300) this.log(st.accountId, 'ping-failed', { status: r.status })
        })
        .catch((e) => {
          this.log(st.accountId, 'ping-failed', { err: String(e instanceof Error ? e.message : e).slice(0, 80) })
        })
        .finally(() => {
          st.pingInFlight = false
        })
    }, ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    st.heartbeatTimer = timer
  }

  private dropClient(st: State): void {
    this.stopHeartbeat(st)
    const client = st.client
    st.client = null
    st.connected = false
    if (client) {
      client.onClose = null
      try {
        client.close()
      } catch {}
    }
    this.resetStream(st)
  }

  private async openConnection(st: State, verifyIdentity: boolean): Promise<void> {
    const gen = ++st.generation
    if (st.reconnectTimer) {
      clearTimeout(st.reconnectTimer)
      st.reconnectTimer = null
    }
    // #7：替换前先清理旧连接，避免历史失败重试时残留旧订阅
    this.dropClient(st)
    if (st.blockedReason) throw new Error(st.blockedReason)
    if (verifyIdentity) {
      const checked = await this.checkIdentity(st)
      if (!checked.ok) throw new Error(checked.code)
    }
    if (st.disposed || st.generation !== gen) throw new Error('STALE_BINDING')
    const client = this.createGateway(st.accountId)
    client.onClose = () => {
      if (st.client === client && !st.disposed) this.onDisconnected(st, gen)
    }
    try {
      await client.connect()
    } catch (err) {
      client.onClose = null
      try {
        client.close()
      } catch {}
      throw err
    }
    if (st.disposed || st.generation !== gen) {
      client.onClose = null
      try {
        client.close()
      } catch {}
      throw new Error('STALE_BINDING')
    }
    st.client = client
    let subscription: { streamId: number; status: number; cancel: () => void; done?: Promise<unknown> } | null = null
    try {
      const conv = st.binding.conversationId ?? 'main'
      const subBody = conv !== 'main' ? { delta_stream: true, session_id: conv } : {}
      subscription = await client.openStream(
        { verb: 'POST', path: '/chat/subscribe', body: subBody, timeoutMs: 20_000 },
        (d) => this.onSubData(st, gen, d)
      )
    } catch (err) {
      if (st.client === client) st.client = null
      client.onClose = null
      try {
        client.close()
      } catch {}
      this.resetStream(st)
      throw err
    }
    if (st.disposed || st.generation !== gen) {
      if (st.client === client) st.client = null
      client.onClose = null
      try {
        client.close()
      } catch {}
      throw new Error('STALE_BINDING')
    }
    st.connected = true
    this.startHeartbeat(st)
    if (subscription?.done) {
      const subDone = subscription.done
      // 订阅流正常结束或被服务端重置时，底层 WebSocket 可能仍开着；必须主动重连并按历史补齐
      subDone
        .then(
          () => this.onSubscriptionEnded(st, gen, client),
          () => this.onSubscriptionEnded(st, gen, client)
        )
        .catch(() => {})
    }
    this.emit(st, { event: 'connection.changed', state: 'online' })
  }

  private onSubscriptionEnded(st: State, gen: number, client: GatewayLike): void {
    if (st.disposed || st.generation !== gen || st.client !== client || !st.connected) return
    this.log(st.accountId, 'subscribe-ended')
    this.onDisconnected(st, gen)
  }

  private onDisconnected(st: State, gen: number): void {
    if (st.disposed || st.generation !== gen) return
    this.stopHeartbeat(st)
    const client = st.client
    st.client = null
    st.connected = false
    this.resetStream(st)
    if (client) {
      client.onClose = null
      try {
        client.close()
      } catch {}
    }
    this.emit(st, { event: 'connection.changed', state: 'offline' })
    this.emit(st, { event: 'stream.interrupted', code: 'GATEWAY_CLOSED' })
    if (st.listeners.size > 0 && !st.blockedReason) {
      st.reconnectTimer = setTimeout(() => void this.reconnect(st), this.opts.reconnectDelayMs ?? 2000)
    }
  }

  private async reconnect(st: State): Promise<void> {
    st.reconnectTimer = null
    if (st.disposed || st.listeners.size === 0 || st.blockedReason) return
    try {
      const checked = await this.checkIdentity(st)
      if (st.disposed || st.listeners.size === 0) return
      if (!checked.ok) {
        if (checked.code === 'IDENTITY_UNAVAILABLE') {
          // 网络/网关暂时不可用：不当作身份失效，退避后重试
          this.log(st.accountId, 'identity-check-unavailable')
          if (!st.disposed && st.listeners.size > 0 && !st.blockedReason) {
            if (st.reconnectTimer) clearTimeout(st.reconnectTimer)
            st.reconnectTimer = setTimeout(() => void this.reconnect(st), this.opts.reconnectMaxDelayMs ?? 4000)
          }
          return
        }
        st.blockedReason = checked.code
        this.emit(st, { event: 'connection.changed', state: checked.code === 'LOGIN_REQUIRED' ? 'login-required' : 'unknown' })
        this.emit(st, { event: 'stream.interrupted', code: checked.code })
        return
      }
      await this.openConnection(st, false)
      const history = await this.fetchHistory(st, { anchor: undefined } as HistoryQuery)
      this.emit(st, { event: 'history.synced', history })
    } catch (err) {
      // #7：历史读取/重连失败后释放本次新建的连接与订阅，再退避重试
      if (st.client) this.dropClient(st)
      const msg = err instanceof Error ? err.message : String(err)
      this.log(st.accountId, 'reconnect-failed', { err: msg.slice(0, 100) })
      if (msg.startsWith('GATEWAY_RV_CHALLENGE_UNSUPPORTED')) {
        // 站点升级后的 confidential/RV challenge 信封：明确报错并停止自动重试
        st.blockedReason = 'GATEWAY_RV_CHALLENGE_UNSUPPORTED'
        this.emit(st, { event: 'connection.changed', state: 'unknown' })
        this.emit(st, { event: 'stream.interrupted', code: 'GATEWAY_RV_CHALLENGE_UNSUPPORTED' })
        return
      }
      if (!st.disposed && st.listeners.size > 0 && !st.blockedReason) {
        if (st.reconnectTimer) clearTimeout(st.reconnectTimer)
        st.reconnectTimer = setTimeout(() => void this.reconnect(st), this.opts.reconnectMaxDelayMs ?? 4000)
      }
    }
  }

  subscribe(binding: Binding, receive: (event: ChatEvent) => void): () => void {
    const st = this.channel(binding)
    st.listeners.add(receive)
    if (st.connected) {
      // bind 阶段（manager 挂监听之前）已连上：补发一次在线状态，避免会话停在 connecting
      receive({ ...st.binding, seq: ++st.seq, event: 'connection.changed', state: 'online' })
    }
    return () => {
      st.listeners.delete(receive)
      // 空闲且没有在途提交/流式回复：释放网关连接（恢复时管理器会重新 bind；未知项保留最小记录）
      const submitting = [...st.pending.values()].some((p) => !p.unknown)
      const streaming = [...st.recs.values()].some((r) => r.role !== 'user' && !r.ended)
      if (st.listeners.size === 0 && !st.disposed && !submitting && !streaming) {
        this.closeAccount(st.accountId, st)
      }
    }
  }

  /** 断线期间通过历史显式关联确认的发送，待监听者挂上后补发一次 */
  private onSubData(st: State, gen: number, d: Uint8Array): void {
    if (st.disposed || st.generation !== gen) return
    // #1：每个 State 独立 TextDecoder + 行缓冲，绝不共享可变解码器
    const text = st.subDecoder.decode(d, { stream: true })
    st.subBuf += text
    st.subBufBytes += d.byteLength
    if (st.subBufBytes > CACHE_LIMITS.subBufBytes) {
      this.log(st.accountId, 'sub-buffer-overflow')
      this.resetStream(st)
      return
    }
    for (;;) {
      const idx = st.subBuf.indexOf('\n')
      if (idx >= 0) {
        const line = st.subBuf.slice(0, idx)
        st.subBuf = st.subBuf.slice(idx + 1)
        if (line.trim()) this.handleRecordLine(st, line)
        continue
      }
      const t = st.subBuf.trim()
      if (t.startsWith('{') && t.endsWith('}')) {
        try {
          const rec = JSON.parse(t) as unknown
          st.subBuf = ''
          st.subBufBytes = 0
          this.handleRecord(st, rec)
          continue
        } catch {}
      }
      break
    }
    st.subBufBytes = new TextEncoder().encode(st.subBuf).length
  }

  private handleRecordLine(st: State, line: string): void {
    try {
      this.handleRecord(st, JSON.parse(line) as unknown)
    } catch (e) {
      this.log(st.accountId, 'bad-record', { err: String(e).slice(0, 80) })
    }
  }

  private noteSessionId(st: State, sid: string | undefined): boolean {
    if (!sid) return true
    if (st.subscriptionSessionId && st.subscriptionSessionId !== sid) {
      st.blockedReason = 'CONVERSATION_CHANGED'
      this.log(st.accountId, 'session-changed')
      this.emit(st, { event: 'connection.changed', state: 'unknown' })
      this.emit(st, { event: 'stream.interrupted', code: 'CONVERSATION_CHANGED' })
      return false
    }
    st.subscriptionSessionId = sid
    return true
  }

  private handleRecord(st: State, raw: unknown): void {
    const rec = obj(raw)
    if (!rec) return
    if (rec.type === 'res' || rec.type === 'response') {
      const payload = obj((rec as Record<string, unknown>).payload) ?? rec
      if (!this.noteSessionId(st, str(payload.session_id) ?? str(payload.sessionId))) {
        st.blockedReason = 'CONVERSATION_CHANGED'
        this.dropClient(st)
      }
      this.log(st.accountId, 'subscribe-ack', { subscribed: payload.subscribed === true })
      return // subscribe ack
    }
    if (rec.type !== 'event') return
    const event = str(rec.event)
    const payload = obj(rec.payload) ?? {}
    const ts = num(rec.ts_ms) ?? Date.now()
    if (!event || st.disposed) return
    switch (event) {
      case 'message.user':
        this.onUserMessage(st, payload, ts, rec)
        break
      case 'message.assistant':
        this.onAssistantCanonical(st, payload, ts)
        break
      case 'delta.message_start':
        this.onDeltaStart(st, payload, ts)
        break
      case 'delta.text_append':
        this.onDeltaTextAppend(st, payload, ts)
        break
      case 'delta.message_done':
        this.onDeltaMessageDone(st, payload, ts)
        break
      case 'delta.tool_start':
      case 'delta.tool_done':
        this.onDeltaTool(st, event === 'delta.tool_start', payload, ts)
        break
      case 'delta.placeholder':
        {
          const id = str(payload.message_id)
          if (id) this.ensureAssistant(st, id, ts, this.roleFor(st, payload, id), this.turnIdFor(st, payload, id))
        }
        break
      case 'delta.presentation':
        {
          const id = str(payload.message_id)
          const list = this.collectPresentation(st, payload)
          let r = id ? st.recs.get(id) : undefined
          if (!r && id && list.length) {
            r = this.ensureAssistant(st, id, ts, this.roleFor(st, payload, id), this.turnIdFor(st, payload, id))
          }
          if (r) this.mergeAttachments(st, r, list)
        }
        break
      case 'approvals.snapshot':
        this.onApprovals(st, payload)
        break
      case 'task.status':
        this.onTaskStatus(st, payload)
        break
      default:
        break
    }
  }

  // ---------- #6 缓存上限与淘汰 ----------
  private nextClock(st: State): number {
    return ++st.clock
  }

  private trimRecs(st: State): void {
    if (st.recs.size <= CACHE_LIMITS.recs) return
    const keep = new Set<string>()
    for (const r of st.recs.values()) if (!r.ended) keep.add(r.messageId)
    const ended = [...st.recs.values()].filter((r) => r.ended).sort((a, b) => a.at - b.at)
    for (const r of ended) {
      if (st.recs.size <= CACHE_LIMITS.recs) break
      if (keep.has(r.messageId)) continue
      st.recs.delete(r.messageId)
      st.seqByMessage.delete(r.messageId)
    }
  }

  private trimSeq(st: State): void {
    if (st.seqByMessage.size <= CACHE_LIMITS.seqByMessage) return
    for (const key of [...st.seqByMessage.keys()]) {
      if (st.seqByMessage.size <= CACHE_LIMITS.seqByMessage) break
      st.seqByMessage.delete(key)
    }
  }

  private setVerified(st: State, sendId: string, messageId: string): void {
    if (st.verified.has(sendId)) st.verified.delete(sendId)
    st.verified.set(sendId, messageId)
    if (st.verified.size > CACHE_LIMITS.verified) {
      for (const key of [...st.verified.keys()]) {
        if (st.verified.size <= CACHE_LIMITS.verified) break
        st.verified.delete(key)
      }
    }
  }

  private releaseTrack(p: PendingSend | UnresolvedSend): void {
    if ('text' in p) p.text = undefined
    if ('baseline' in p) p.baseline = undefined
  }

  private unresolvedMap(accountId: string): Map<string, UnresolvedSend> {
    let m = this.unresolvedByAccount.get(accountId)
    if (!m) {
      m = new Map()
      this.unresolvedByAccount.set(accountId, m)
    }
    return m
  }

  private addUnresolved(accountId: string, p: PendingSend | UnresolvedSend): void {
    const m = this.unresolvedMap(accountId)
    const existing = m.get(p.sendId)
    if (existing) m.delete(p.sendId)
    const pText = 'text' in p ? p.text : undefined
    const fp = 'fingerprint' in p && p.fingerprint ? p.fingerprint : pText ? fingerprint(cleanText(pText)) : undefined
    m.set(p.sendId, {
      sendId: p.sendId,
      clientToken: p.clientToken,
      deviceId: p.deviceId,
      createdAt: p.createdAt,
      ...(fp ? { fingerprint: fp } : {})
    })
    while (m.size > CACHE_LIMITS.unresolved) {
      const oldest = m.keys().next().value
      if (oldest == null) break
      m.delete(oldest)
    }
  }

  private evictPendingIfNeeded(st: State): void {
    if (st.pending.size < CACHE_LIMITS.unresolved) return
    const candidates = [...st.pending.values()].filter((p) => p.unknown || !!p.messageId).sort((a, b) => a.createdAt - b.createdAt)
    for (const p of candidates) {
      if (st.pending.size < CACHE_LIMITS.unresolved) break
      if (p.timer) clearTimeout(p.timer)
      this.releaseTrack(p)
      this.addUnresolved(st.accountId, p)
      st.pending.delete(p.sendId)
    }
  }

  private findSendForMessage(st: State, messageId: string): string | undefined {
    for (const [sendId, mid] of st.verified) if (mid === messageId) return sendId
    for (const [sendId, p] of st.pending) if (p.messageId === messageId) return sendId
    return undefined
  }

  private findTrackByExplicit(
    st: State,
    payload: Record<string, unknown>,
    raw?: Record<string, unknown>,
    text?: string
  ): PendingSend | UnresolvedSend | undefined {
    const client = str(payload.client_message_id) ?? str(payload.clientMessageId) ?? str(payload.client_request_id) ??
      str(payload.request_id) ?? str(raw?.client_message_id) ?? str(raw?.clientMessageId)
    const node = str(payload.node_id) ?? str(payload.nodeId) ?? str(raw?.node_id) ?? str(raw?.nodeId)
    if (!client && !node) return undefined
    const all: Array<PendingSend | UnresolvedSend> = [...st.pending.values(), ...this.unresolvedMap(st.accountId).values()]
    let matches: Array<PendingSend | UnresolvedSend> = []
    if (client) {
      const byClient = all.filter((t) => client === t.clientToken)
      if (byClient.length) matches = byClient
    }
    if (!matches.length && node) {
      // node_id 标识本机设备；多条未确认发送时用最小正文指纹进一步区分，仍不唯一则保留未知
      matches = all.filter((t) => node === t.deviceId)
    }
    if (matches.length === 1) return matches[0]
    if (matches.length > 1 && text != null) {
      const fp = fingerprint(cleanText(text))
      const byText = matches.filter((t) => {
        const tText = 'text' in t ? t.text : undefined
        const tf = 'fingerprint' in t && t.fingerprint ? t.fingerprint : tText ? fingerprint(cleanText(tText)) : undefined
        return !!tf && tf.len === fp.len && tf.h1 === fp.h1 && tf.h2 === fp.h2
      })
      if (byText.length === 1) return byText[0]
    }
    return undefined
  }

  private findPendingByText(st: State, text: string): PendingSend[] {
    const out: PendingSend[] = []
    for (const p of st.pending.values()) {
      if (p.unknown || p.messageId || !p.text) continue
      if (sameSendText(p.text, text)) out.push(p)
    }
    return out
  }

  private verifySend(st: State, sendId: string, messageId: string): void {
    const existing = st.verified.get(sendId)
    if (existing === messageId) return
    if (existing && existing !== messageId) {
      this.log(st.accountId, 'send-id-conflict', { sendId })
      this.emit(st, { event: 'stream.interrupted', code: 'SEND_ID_CONFLICT' })
      return
    }
    this.setVerified(st, sendId, messageId)
    const pending = st.pending.get(sendId)
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer)
      this.releaseTrack(pending)
      st.pending.delete(sendId)
    }
    this.unresolvedMap(st.accountId).delete(sendId)
    const rec = st.recs.get(messageId)
    if (rec && !rec.sendId) {
      rec.sendId = sendId
      rec.version = this.nextClock(st)
    }
    this.emit(st, { event: 'send.verified', sendId, messageId })
  }

  private registerRefs(st: State, refs: ResourceRef[]): void {
    if (!refs.length) return
    for (const ref of refs) {
      st.resources.delete(ref.id)
      st.resources.set(ref.id, ref)
    }
    while (st.resources.size > RESOURCE_LIMITS.maxResourcesPerAccount) {
      const first = st.resources.keys().next().value
      if (first == null) break
      st.resources.delete(first)
    }
  }

  private collectAttachments(
    st: State,
    records: Array<Record<string, unknown> | undefined>,
    fallbackType?: string
  ): AttachmentInfo[] {
    const refs: ResourceRef[] = []
    const list = attachmentsFrom(records, fallbackType, refs)
    this.registerRefs(st, refs)
    return list
  }

  private collectPresentation(st: State, payload: Record<string, unknown>): AttachmentInfo[] {
    const extracted = extractPresentation(payload)
    this.registerRefs(st, extracted.refs)
    return extracted.attachments
  }

  private mergeAttachments(st: State, rec: Rec, list: AttachmentInfo[], emitEvent = true): void {
    if (!list.length) return
    const existing = rec.attachments ?? []
    const merged = mergeAttachmentList(existing, list)
    rec.hasAttachment = true
    if (merged.length === existing.length) return
    rec.attachments = merged
    rec.revision++
    rec.version = this.nextClock(st)
    if (emitEvent) {
      this.emit(st, {
        event: 'attachment.changed',
        messageId: rec.messageId,
        revision: rec.revision,
        hasAttachment: true,
        attachments: rec.attachments
      })
    }
  }

  private upsertUser(
    st: State,
    messageId: string,
    text: string,
    at: number,
    seqHint: number | undefined,
    hasAttachment: boolean | undefined,
    explicitTrack?: PendingSend | UnresolvedSend,
    payload?: Record<string, unknown>,
    attachments?: AttachmentInfo[]
  ): Rec {
    if (seqHint != null) {
      st.seqByMessage.set(messageId, seqHint)
      this.trimSeq(st)
    }
    // #5：明确关系优先；正文相同只记候选，绝不直接确认投递
    if (explicitTrack) {
      this.verifySend(st, explicitTrack.sendId, messageId)
    } else if (payload) {
      const node = str(payload.node_id) ?? str(payload.nodeId)
      for (const p of this.findPendingByText(st, text)) {
        if (p.baseline?.has(messageId)) continue
        // 明确来自别的设备（node_id 不同）时，不接受为本机候选
        if (node && node !== p.deviceId) continue
        p.candidates.add(messageId)
      }
    }
    let rec = st.recs.get(messageId)
    const sendId = this.findSendForMessage(st, messageId)
    if (!rec) {
      rec = {
        messageId,
        role: 'user',
        text,
        revision: 1,
        ended: true,
        at,
        version: this.nextClock(st),
        ...(sendId ? { sendId } : {}),
        ...(attachments?.length ? { attachments, hasAttachment: true } : hasAttachment ? { hasAttachment } : {})
      }
      st.recs.set(messageId, rec)
      this.trimRecs(st)
      this.emit(st, {
        event: 'message.start',
        messageId,
        revision: 1,
        at,
        role: 'user',
        text,
        ended: true,
        ...(sendId ? { sendId } : {}),
        ...(rec.hasAttachment ? { hasAttachment: true } : {}),
        ...(rec.attachments ? { attachments: rec.attachments } : {})
      })
    } else {
      if (rec.text !== text) {
        rec.text = text
        rec.revision++
        rec.version = this.nextClock(st)
        this.emit(st, { event: 'text.replace', messageId, revision: rec.revision, text })
      }
      if (attachments?.length) this.mergeAttachments(st, rec, attachments)
    }
    return rec
  }

  private onUserMessage(st: State, payload: Record<string, unknown>, ts: number, raw?: Record<string, unknown>): void {
    const messageId = str(payload.message_id)
    if (!messageId) return
    const text = cleanText(payload.display_text ?? payload.content)
    const at = num(payload.occurred_at_ms) ?? num(payload.display_text_updated_at_ms) ?? ts
    const hasAtt =
      (Array.isArray(payload.resources) && payload.resources.length > 0) ||
      (Array.isArray(payload.presentations) && payload.presentations.length > 0)
    const explicit = this.findTrackByExplicit(st, payload, raw, text)
    const attachments = this.collectAttachments(st, [payload, raw])
    this.upsertUser(st, messageId, text, at, num(payload.seq), hasAtt || attachments.length > 0 || undefined, explicit, payload, attachments)
  }

  private isSubtaskPayload(payload: Record<string, unknown>): boolean {
    return (
      payload.role === 'subtask' ||
      payload.kind === 'subtask' ||
      payload.message_type === 'subtask' ||
      payload.messageType === 'subtask' ||
      payload.is_subtask === true ||
      payload.isSubtask === true
    )
  }

  private turnIdFor(st: State, payload: Record<string, unknown>, messageId: string): string {
    return (
      str(payload.turn_id) ??
      str(payload.turnId) ??
      str(payload.reply_to_message_id) ??
      str(payload.replyToMessageId) ??
      st.lastAssistantTurn ??
      messageId
    )
  }

  private roleFor(st: State, payload: Record<string, unknown>, messageId: string): 'assistant' | 'subtask' {
    const existing = st.recs.get(messageId)
    if (existing && existing.role !== 'user') return existing.role
    return this.isSubtaskPayload(payload) ? 'subtask' : 'assistant'
  }

  private ensureAssistant(
    st: State,
    messageId: string,
    at: number,
    role: 'assistant' | 'subtask' = 'assistant',
    turnId?: string,
    hasAttachment?: boolean,
    parentId?: string,
    attachments?: AttachmentInfo[]
  ): Rec {
    let rec = st.recs.get(messageId)
    if (rec) return rec
    rec = {
      messageId,
      role,
      text: '',
      revision: 1,
      ended: false,
      turnId: turnId ?? messageId,
      parentId,
      at,
      version: this.nextClock(st),
      ...(attachments?.length ? { attachments, hasAttachment: true } : hasAttachment ? { hasAttachment } : {})
    }
    st.recs.set(messageId, rec)
    if (role !== 'subtask') st.lastAssistantTurn = rec.turnId ?? messageId
    this.trimRecs(st)
    this.emit(st, {
      event: 'message.start',
      messageId,
      revision: 1,
      at,
      role,
      text: '',
      ended: false,
      turnId: rec.turnId ?? messageId,
      ...(parentId ? { parentId } : {}),
      ...(rec.hasAttachment ? { hasAttachment: true } : {}),
      ...(rec.attachments ? { attachments: rec.attachments } : {})
    })
    return rec
  }

  private turnBusy(st: State, turnId: string): boolean {
    for (const t of st.activeTools.values()) if (t.turnId === turnId) return true
    for (const tid of st.approvals.values()) if (tid === turnId) return true
    return false
  }

  private canEndTurn(st: State, turnId: string): boolean {
    if (this.turnBusy(st, turnId)) return false
    for (const r of st.recs.values()) {
      if (r.role === 'user') continue
      const tid = r.turnId ?? r.messageId
      if (tid === turnId && !r.ended) return false
    }
    return true
  }

  private emitTurnEnd(st: State, turnId: string): void {
    if (st.turnEnded.has(turnId)) return
    st.turnEnded.add(turnId)
    if (st.turnEnded.size > CACHE_LIMITS.recs) {
      const first = st.turnEnded.values().next().value
      if (first != null) st.turnEnded.delete(first)
    }
    this.emit(st, { event: 'turn.end', turnId })
  }

  private endAssistant(st: State, rec: Rec, turnEvidence: boolean): void {
    if (rec.ended) return
    rec.ended = true
    rec.revision++
    rec.version = this.nextClock(st)
    const turnId = rec.turnId ?? rec.messageId
    this.emit(st, { event: 'message.end', messageId: rec.messageId, revision: rec.revision, turnId })
    if (turnEvidence && rec.role !== 'subtask' && this.canEndTurn(st, turnId)) this.emitTurnEnd(st, turnId)
  }

  private onAssistantCanonical(st: State, payload: Record<string, unknown>, ts: number): void {
    const messageId = str(payload.message_id)
    if (!messageId) return
    const text = cleanText(payload.display_text ?? payload.content)
    const at = num(payload.occurred_at_ms) ?? num(payload.display_text_updated_at_ms) ?? ts
    const ready = payload.display_text_ready !== false
    const attachments = this.collectAttachments(st, [payload])
    const hasAtt = attachments.length > 0
    const role = this.roleFor(st, payload, messageId)
    const turnId = this.turnIdFor(st, payload, messageId)
    if (num(payload.seq) != null) {
      st.seqByMessage.set(messageId, num(payload.seq)!)
      this.trimSeq(st)
    }
    let rec = st.recs.get(messageId)
    if (!rec) {
      rec = {
        messageId,
        role,
        text,
        revision: 1,
        ended: ready,
        turnId,
        at,
        version: this.nextClock(st),
        ...(attachments.length ? { attachments, hasAttachment: true } : hasAtt ? { hasAttachment: true } : {})
      }
      st.recs.set(messageId, rec)
      if (role !== 'subtask') st.lastAssistantTurn = turnId
      this.emit(st, {
        event: 'message.start',
        messageId,
        revision: 1,
        at,
        role,
        text,
        ended: ready,
        turnId,
        ...(rec.hasAttachment ? { hasAttachment: true } : {}),
        ...(rec.attachments ? { attachments: rec.attachments } : {})
      })
      if (ready && role !== 'subtask' && this.canEndTurn(st, turnId)) this.emitTurnEnd(st, turnId)
      return
    }
    if (attachments.length) this.mergeAttachments(st, rec, attachments)
    if (rec.text !== text) {
      // #2：canonical 消息若短于本地正在流式累积的文本，视为旧快照，不回退
      if (!(rec.text.startsWith(text) && text.length < rec.text.length && !ready)) {
        rec.text = text
        rec.revision++
        rec.version = this.nextClock(st)
        this.emit(st, { event: 'text.replace', messageId, revision: rec.revision, turnId, text })
      }
    }
    if (ready) this.endAssistant(st, rec, true)
  }

  private onDeltaStart(st: State, payload: Record<string, unknown>, ts: number): void {
    const messageId = str(payload.message_id)
    if (!messageId) return
    const meta = obj(payload.metadata)
    const at = num(meta?.started_at_ms) ?? num(payload.started_at_ms) ?? ts
    if (num(payload.message_seq) != null) {
      st.seqByMessage.set(messageId, num(payload.message_seq)!)
      this.trimSeq(st)
    }
    const role = this.roleFor(st, payload, messageId)
    const turnId = this.turnIdFor(st, payload, messageId)
    const parentId = str(payload.parent_message_id) ?? str(payload.parentMessageId)
    const attachments = this.collectAttachments(st, [payload])
    const rec = this.ensureAssistant(
      st, messageId, at, role, turnId, attachments.length ? true : undefined, parentId, attachments
    )
    if (rec && attachments.length) this.mergeAttachments(st, rec, attachments)
  }

  private onDeltaTextAppend(st: State, payload: Record<string, unknown>, ts: number): void {
    const messageId = str(payload.message_id)
    if (!messageId) return
    const delta = rawText(payload.text)
    const role = this.roleFor(st, payload, messageId)
    const turnId = this.turnIdFor(st, payload, messageId)
    const rec = this.ensureAssistant(st, messageId, ts, role, turnId)
    if (!delta) return
    if (rec.ended) return
    rec.text += delta
    rec.revision++
    rec.version = this.nextClock(st)
    this.emit(st, { event: 'text.append', messageId, revision: rec.revision, turnId: rec.turnId ?? messageId, text: delta })
  }

  private onDeltaMessageDone(st: State, payload: Record<string, unknown>, ts: number): void {
    const messageId = str(payload.message_id)
    if (!messageId) return
    const role = this.roleFor(st, payload, messageId)
    const turnId = this.turnIdFor(st, payload, messageId)
    const rec = this.ensureAssistant(st, messageId, ts, role, turnId)
    const attachments = this.collectAttachments(st, [payload])
    if (attachments.length) this.mergeAttachments(st, rec, attachments)
    const finalText = extractTranscriptText(payload, messageId)
    if (finalText != null && finalText !== rec.text) {
      rec.text = finalText
      rec.revision++
      rec.version = this.nextClock(st)
      this.emit(st, { event: 'text.replace', messageId, revision: rec.revision, turnId: rec.turnId ?? messageId, text: finalText })
    }
    const status = str(payload.status)
    const completed = !status || status === 'completed'
    // #3：先结束当前气泡，再标记中断（不等于整轮正常结束），避免中断事件让 message.end 被丢弃
    this.endAssistant(st, rec, completed)
    if (!completed && status) {
      this.emit(st, { event: 'stream.interrupted', code: `CHAT_${status.toUpperCase()}` })
    }
  }

  private onDeltaTool(st: State, running: boolean, payload: Record<string, unknown>, ts: number): void {
    const messageId = str(payload.message_id)
    const rec = messageId ? st.recs.get(messageId) : undefined
    const explicitTurn =
      str(payload.turn_id) ?? str(payload.turnId) ?? str(payload.reply_to_message_id) ?? str(payload.replyToMessageId)
    const turnId = explicitTurn ?? rec?.turnId ?? st.lastAssistantTurn ?? (messageId || 'main-tools')
    if (messageId && messageId.startsWith('assistant-msg') && !rec) {
      this.ensureAssistant(st, messageId, ts, this.roleFor(st, payload, messageId), turnId)
    }
    const call = obj(payload.tool_call) ?? obj(payload.toolCall) ?? obj(payload.call)
    const workId =
      str(payload.tool_call_id) ??
      str(payload.toolCallId) ??
      str(call?.id) ??
      str(payload.id) ??
      `${str(payload.name) ?? 'tool'}:${num(payload.tool_seq) ?? st.seq}`
    const kind: 'tool' | 'subtask' = this.isSubtaskPayload(payload) ? 'subtask' : 'tool'
    if (running) st.activeTools.set(workId, { turnId, kind })
    else st.activeTools.delete(workId)
    this.emit(st, { event: 'tool.changed', turnId, workId, kind, running })
  }

  private onTaskStatus(st: State, payload: Record<string, unknown>): void {
    const taskId = str(payload.task_id) ?? str(payload.taskId)
    const status = str(payload.status)
    if (!taskId || !status) return
    const workId = `task:${taskId}`
    const turnId = str(payload.reply_to_message_id) ?? st.lastAssistantTurn ?? `task:${taskId}`
    const done = ['completed', 'interrupted', 'errored', 'shutdown', 'cancelled', 'failed'].includes(status)
    if (!done) {
      st.activeTools.set(workId, { turnId, kind: 'tool' })
      this.emit(st, { event: 'tool.changed', turnId, workId, kind: 'tool', running: true })
    } else {
      if (st.activeTools.delete(workId)) {
        this.emit(st, { event: 'tool.changed', turnId, workId, kind: 'tool', running: false })
      }
      // 明确的 task 完成信号可作为整轮结束证据（仍需无其他在途工作/未结束气泡）
      const hasEnded = [...st.recs.values()].some(
        (r) => r.role !== 'user' && r.ended && (r.turnId ?? r.messageId) === turnId
      )
      if (hasEnded && this.canEndTurn(st, turnId)) this.emitTurnEnd(st, turnId)
    }
  }

  private onApprovals(st: State, payload: Record<string, unknown>): void {
    const pending = Array.isArray(payload.pending_approvals) ? (payload.pending_approvals as unknown[]) : []
    const ids = new Set<string>()
    for (const p of pending) {
      const o = obj(p)
      const id = str(o?.approval_id) ?? str(o?.approvalId) ?? str(o?.id)
      if (id) ids.add(id)
    }
    for (const id of ids) {
      if (!st.approvals.has(id)) {
        const turnId = str(payload.turn_id) ?? st.lastAssistantTurn ?? `approval:${id}`
        st.approvals.set(id, turnId)
        this.emit(st, { event: 'approval.required', turnId, workId: id })
      }
    }
    for (const [id, turnId] of [...st.approvals]) {
      if (!ids.has(id)) {
        st.approvals.delete(id)
        this.emit(st, { event: 'tool.changed', turnId, workId: id, kind: 'approval', running: false })
      }
    }
  }

  private async fetchHistory(st: State, query: HistoryQuery): Promise<History> {
    const client = st.client
    if (!client || !st.connected) throw new Error('GATEWAY_NOT_CONNECTED')
    let path = '/chat/history?limit=30&transcript_mode=messages'
    if ((st.binding.conversationId ?? 'main') !== 'main') {
      path += `&session_id=${encodeURIComponent(st.binding.conversationId)}`
    }
    const before = 'before' in query ? query.before : undefined
    if (before) {
      const seq = st.seqByMessage.get(before)
      if (seq != null) path += `&before_seq=${seq}`
    }
    const requestClock = st.clock
    const res = await client.http({ verb: 'GET', path, timeoutMs: 20_000 })
    if (res.status < 200 || res.status >= 300) throw new Error(`CHAT_HISTORY_HTTP_${res.status}`)
    const body = parseJson(res.text)
    if (!body) throw new Error('CHAT_HISTORY_BAD_JSON')
    if (body.ok === false) throw new Error('CHAT_HISTORY_FAILED')
    const result = obj(body.result) ?? body
    this.noteSessionId(st, str(result.session_id) ?? str(result.sessionId) ?? str(body.session_id))
    if (num(result.transcript_revision) != null) st.transcriptRevision = num(result.transcript_revision)!
    const events = Array.isArray(result.chat_events) ? (result.chat_events as unknown[]) : []
    interface RawRow {
      messageId: string
      role: 'user' | 'assistant' | 'subtask'
      text: string
      seq: number
      at: number
      hasAttachment?: boolean
      attachments?: AttachmentInfo[]
      ended: boolean
      turnId: string
      parentId?: string
      explicit?: PendingSend | UnresolvedSend
    }
    const byId = new Map<string, RawRow>()
    for (const rawEv of events) {
      const ev = obj(rawEv)
      if (!ev) continue
      const name = str(ev.event_name) ?? str(ev.event)
      const payload = obj(ev.payload) ?? {}
      const messageId = str(ev.message_id) ?? str(payload.message_id)
      if (!messageId) continue
      const seq = num(payload.seq) ?? num(ev.seq) ?? 0
      if (name === 'message.user' || name === 'message.assistant') {
        const text = cleanText(ev.display_text ?? payload.display_text ?? ev.content ?? payload.content)
        const role: 'user' | 'assistant' | 'subtask' =
          name === 'message.user'
            ? 'user'
            : this.isSubtaskPayload(payload) || this.isSubtaskPayload(ev)
              ? 'subtask'
              : 'assistant'
        const at = num(ev.occurred_at_ms) ?? num(payload.occurred_at_ms) ?? num(ev.display_text_updated_at_ms) ?? num(payload.display_text_updated_at_ms) ?? Date.now()
        const attachments = this.collectAttachments(st, [ev, payload])
        const hasAtt = attachments.length > 0
        const readyFlag = ev.display_text_ready ?? payload.display_text_ready
        const ended = role === 'user' ? true : readyFlag !== false
        const turnId =
          str(payload.reply_to_message_id) ??
          str(payload.replyToMessageId) ??
          str(ev.reply_to_message_id) ??
          str(payload.turn_id) ??
          messageId
        const explicit =
          name === 'message.user' ? this.findTrackByExplicit(st, payload, ev, text) : undefined
        const prev = byId.get(messageId)
        byId.set(messageId, {
          messageId,
          role,
          text,
          seq,
          at,
          hasAttachment: hasAtt || prev?.hasAttachment || undefined,
          attachments: attachments.length ? attachments : prev?.attachments,
          ended,
          turnId,
          parentId: str(payload.parent_message_id) ?? prev?.parentId,
          explicit: explicit ?? prev?.explicit
        })
        st.seqByMessage.set(messageId, seq)
        this.trimSeq(st)
      } else if (name === 'delta.presentation') {
        const prev = byId.get(messageId)
        const list = this.collectPresentation(st, payload)
        if (prev) {
          prev.hasAttachment = true
          if (list.length) prev.attachments = mergeAttachmentList(prev.attachments, list)
        } else if (list.length) {
          const at =
            num(ev.occurred_at_ms) ??
            num(payload.occurred_at_ms) ??
            num(ev.display_text_updated_at_ms) ??
            num(payload.display_text_updated_at_ms) ??
            Date.now()
          byId.set(messageId, {
            messageId,
            role: 'assistant',
            text: cleanText(ev.display_text ?? payload.display_text),
            seq,
            at,
            hasAttachment: true,
            attachments: list,
            ended: true,
            turnId: str(ev.reply_to_message_id) ?? str(payload.reply_to_message_id) ?? messageId
          })
          st.seqByMessage.set(messageId, seq)
          this.trimSeq(st)
        }
      }
    }
    const rows = [...byId.values()].sort((a, b) => a.seq - b.seq)
    const messages: Message[] = rows.map((r) => {
      if (r.explicit) {
        this.verifySend(st, r.explicit.sendId, r.messageId)
      }
      let rec = st.recs.get(r.messageId)
      const serverEnded = r.ended
      if (!rec) {
        rec = {
          messageId: r.messageId,
          role: r.role,
          text: r.text,
          revision: 1,
          ended: serverEnded,
          at: r.at,
          version: this.nextClock(st),
          ...(r.role !== 'user' ? { turnId: r.turnId } : {}),
          ...(r.parentId ? { parentId: r.parentId } : {}),
          ...(r.hasAttachment ? { hasAttachment: true } : {}),
          ...(r.attachments?.length ? { attachments: r.attachments } : {})
        }
        st.recs.set(r.messageId, rec)
      } else {
        if (r.hasAttachment) rec.hasAttachment = true
        if (r.attachments?.length) this.mergeAttachments(st, rec, r.attachments, false)
        if (rec.role === 'user' && r.role !== 'user') rec.role = r.role
        // #2：历史合并——修复中断回复、补齐终态；请求期间已有新增量时只接受延长，不回退
        const staleDuringRequest = rec.version > requestClock
        let changed = false
        if (!staleDuringRequest) {
          if (serverEnded && !rec.ended) {
            if (r.text !== rec.text) {
              rec.text = r.text
              changed = true
            }
            rec.ended = true
            changed = true
          } else if (r.text === rec.text) {
            // 无变化
          } else if (r.text.startsWith(rec.text)) {
            rec.text = r.text
            changed = true
          } else if (rec.text.startsWith(r.text) && rec.text.length > r.text.length) {
            // 本地更完整，保留本地
          } else if (serverEnded && rec.ended) {
            rec.text = r.text
            changed = true
          } else if (!rec.ended) {
            rec.text = r.text
            changed = true
          }
          if (r.turnId && (!rec.turnId || rec.role !== 'user')) rec.turnId = r.turnId
        } else {
          // 请求期间有新增量：只允许 canonical 延长当前文本/补齐终态，绝不缩短或回退
          if (serverEnded && !rec.ended && r.text.startsWith(rec.text)) {
            if (r.text.length > rec.text.length) {
              rec.text = r.text
              changed = true
            }
            rec.ended = true
            changed = true
          } else if (r.text.startsWith(rec.text) && r.text.length > rec.text.length && !serverEnded) {
            // 只延长不算终态，保守跳过
          }
        }
        if (changed) {
          rec.revision++
          rec.version = this.nextClock(st)
        }
      }
      const out: Message = {
        messageId: r.messageId,
        revision: rec.revision,
        at: r.at,
        role: rec.role,
        text: rec.text,
        ended: rec.ended,
        ...(rec.role !== 'user' ? { turnId: rec.turnId ?? r.turnId } : {}),
        ...(rec.parentId ? { parentId: rec.parentId } : {}),
        ...(rec.hasAttachment ? { hasAttachment: true } : {}),
        ...(rec.attachments?.length ? { attachments: rec.attachments } : {})
      }
      return out
    })
    this.trimRecs(st)
    // before 游标由服务端按 before_seq 返回更早一页，响应中通常不包含游标本身，不能要求命中锚点
    const window = before ? messages : messages.slice(-30)
    const active: Work[] = [
      ...[...st.approvals.entries()].map(([id, turnId]) => ({ turnId, workId: id, kind: 'approval' as const })),
      ...[...st.activeTools.entries()].map(([workId, t]) => ({ turnId: t.turnId, workId, kind: t.kind }))
    ]
    const endedSet = new Set<string>()
    for (const m of window) {
      if (m.role === 'user' || !m.ended) continue
      const tid = m.turnId ?? m.messageId
      if (active.some((w) => w.turnId === tid)) continue
      if (window.some((x) => x.role !== 'user' && !x.ended && (x.turnId ?? x.messageId) === tid)) continue
      endedSet.add(tid)
    }
    const anchor = 'anchor' in query ? query.anchor : undefined
    return { anchor, messages: window, active, endedTurns: [...endedSet] }
  }

  readHistory(binding: Binding, query: HistoryQuery): Promise<History> {
    const st = this.channel(binding)
    return this.fetchHistory(st, query)
  }

  private markSendUnknown(st: State, sendId: string): void {
    const p = st.pending.get(sendId)
    if (!p || p.messageId || p.unknown) return
    p.unknown = true
    if (p.timer) clearTimeout(p.timer)
    p.timer = null
    // #6：未知项只保留最小核对信息，释放正文与基线集合
    this.addUnresolved(st.accountId, p)
    this.releaseTrack(p)
    st.pending.delete(sendId)
    this.emit(st, { event: 'send.unknown', sendId })
  }

  async send(binding: Binding, send: Send, attachments?: PendingAttachmentInput[]): Promise<string> {
    const st = this.channel(binding)
    const client = st.client
    if (!client || !st.connected) {
      this.emit(st, { event: 'send.failed', sendId: send.sendId })
      throw new Error('GATEWAY_NOT_CONNECTED')
    }
    // #4：发送前核对当前登录身份与主会话，身份不明/变化时绝不提交
    const checked = await this.checkIdentity(st)
    if (!checked.ok) {
      // 先标本次发送在提交前失败，再广播连接状态，避免观察中的发送被误标为 unknown
      this.emit(st, { event: 'send.failed', sendId: send.sendId })
      this.emit(st, { event: 'connection.changed', state: checked.code === 'LOGIN_REQUIRED' ? 'login-required' : 'unknown' })
      this.emit(st, { event: 'stream.interrupted', code: checked.code })
      throw new Error(checked.code)
    }
    if (st.verified.has(send.sendId) || st.pending.has(send.sendId)) throw new Error('INVALID_SEND')
    const items: Array<Record<string, unknown>> = []
    if (send.text) items.push({ type: 'text', text: send.text })
    try {
      let idx = 0
      for (const att of attachments ?? []) {
        const mime = att.mime || 'application/octet-stream'
        const decodedLen = att.size || (att.dataBase64 ? Math.floor((att.dataBase64.length * 3) / 4) : 0)
        if (decodedLen > ATTACHMENT_LIMITS.inlineMaxBytes) {
          const relPath = att.filePath
            ? await this.uploadAttachmentFilePath(st, client, att, att.filePath, idx)
            : await this.uploadAttachmentFile(st, client, att, idx)
          items.push({ type: 'file_ref', mime_type: mime, path: relPath, filename: att.name })
        } else {
          const dataBase64 = att.dataBase64 ?? (att.filePath ? (await readFile(att.filePath)).toString('base64') : '')
          items.push({
            type: mime.startsWith('image/') ? 'image' : 'file',
            mime_type: mime,
            data_base64: dataBase64,
            filename: att.name
          })
        }
        idx++
      }
    } catch (err) {
      this.emit(st, { event: 'send.failed', sendId: send.sendId })
      throw new Error(`ATTACHMENT_UPLOAD_FAILED:${err instanceof Error ? err.message : String(err)}`)
    }
    if (!items.length) items.push({ type: 'text', text: send.text })
    const baseline = new Set([...st.recs.values()].filter((r) => r.role === 'user').map((r) => r.messageId))
    this.emit(st, { event: 'send.observed', sendId: send.sendId })
    this.emit(st, { event: 'send.submitted', sendId: send.sendId })
    this.evictPendingIfNeeded(st)
    const pending: PendingSend = {
      sendId: send.sendId,
      clientToken: crypto.randomUUID(),
      deviceId: st.deviceId,
      createdAt: Date.now(),
      text: send.text,
      baseline,
      candidates: new Set(),
      timer: setTimeout(() => this.markSendUnknown(st, send.sendId), 25_000)
    }
    st.pending.set(send.sendId, pending)
    try {
      const streamBody: Record<string, unknown> = { items, node_id: st.deviceId, capabilities: [] }
      if ((st.binding.conversationId ?? 'main') !== 'main') streamBody.session_id = st.binding.conversationId
      const res = await client.http({
        verb: 'POST',
        path: '/chat/stream',
        body: streamBody,
        timeoutMs: 60_000
      })
      const data = res.status >= 200 && res.status < 300 ? parseJson(res.text) : null
      const messageId = data && typeof data.message_id === 'string' ? data.message_id : undefined
      if (messageId) {
        const serverSid = data ? (str(data.session_id) ?? str(data.sessionId)) : undefined
        if (!this.noteSessionId(st, serverSid)) {
          this.markSendUnknown(st, send.sendId)
          throw new Error('CONVERSATION_CHANGED')
        }
        // #5：服务端明确返回本次提交对应的消息 ID；若已有更强关联指向另一个 ID，视为冲突保留未知
        const prev = st.verified.get(send.sendId)
        if (prev && prev !== messageId) {
          pending.conflict = true
          this.markSendUnknown(st, send.sendId)
          throw new Error('SEND_ID_CONFLICT')
        }
        this.verifySend(st, send.sendId, messageId)
        return send.sendId
      }
      this.markSendUnknown(st, send.sendId)
      throw new Error(`CHAT_STREAM_FAILED_${res.status}`)
    } catch (err) {
      if (st.verified.has(send.sendId)) return send.sendId
      this.markSendUnknown(st, send.sendId)
      throw err instanceof Error ? err : new Error(String(err))
    }
  }

  /** 会话列表（只读）：GET /api/session/list?include_peer_sidechats=true */
  async listSessions(binding: Binding): Promise<ChatSessionInfo[]> {
    const st = this.channel(binding)
    const client = st.client
    if (!client || !st.connected) throw new Error('NOT_CONNECTED')
    const res = await client.http({
      verb: 'GET',
      path: '/api/session/list?include_peer_sidechats=true',
      timeoutMs: 15_000
    })
    if (res.status < 200 || res.status >= 300) throw new Error(`SESSIONS_HTTP_${res.status}`)
    const body = parseJson(res.text) ?? {}
    if (body.ok === false) throw new Error('SESSIONS_FAILED')
    const result = obj(body.result) ?? obj(body.data) ?? body
    const arr = Array.isArray(result.sessions) ? result.sessions : Array.isArray(body.sessions) ? body.sessions : []
    const out: ChatSessionInfo[] = []
    const seen = new Set<string>()
    for (const raw of arr) {
      const o = obj(raw)
      if (!o) continue
      const sid = str(o.session_id) ?? str(o.sessionId)
      if (!sid || seen.has(sid)) continue
      seen.add(sid)
      const isPrimary = o.is_primary === true
      const title = (str(o.title) ?? (isPrimary ? '主聊天' : '旁聊')).slice(0, 120)
      out.push({
        sessionId: sid,
        title,
        isPrimary,
        isThread: o.is_thread === true,
        unreadCount: num(o.unread_count) ?? 0,
        ...(o.pinned === true ? { pinned: true } : {}),
        ...(o.archived === true ? { archived: true } : {}),
        ...(num(o.updated_at_ms) != null ? { updatedAt: num(o.updated_at_ms) } : {})
      })
      if (out.length >= 60) break
    }
    out.sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1
      if ((b.pinned === true ? 1 : 0) !== (a.pinned === true ? 1 : 0)) return b.pinned ? 1 : -1
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    })
    return out
  }

  /** 新建旁聊会话：POST /session/start（可随后 rename） */
  async startSession(binding: Binding, title?: string): Promise<string> {
    const st = this.channel(binding)
    const client = st.client
    if (!client || !st.connected) throw new Error('NOT_CONNECTED')
    const res = await client.http({
      verb: 'POST',
      path: '/session/start',
      body: { method: '/api/session/start', params: { origin: 'fresh', lifecycle: 'persistent' } },
      timeoutMs: 15_000
    })
    if (res.status < 200 || res.status >= 300) throw new Error(`SESSION_START_HTTP_${res.status}`)
    const body = parseJson(res.text) ?? {}
    if (body.ok === false) throw new Error('SESSION_START_FAILED')
    const result = obj(body.result) ?? obj(body.data) ?? obj(body.session) ?? body
    const sid =
      str(result.session_id) ??
      str(result.sessionId) ??
      str(result.id) ??
      str(obj(result.session)?.session_id) ??
      str(obj(body.data)?.session_id)
    if (!sid) throw new Error('SESSION_START_NO_ID')
    const cleanTitle = (title ?? '').trim().slice(0, 120)
    if (cleanTitle) {
      try {
        await client.http({
          verb: 'POST',
          path: '/session/rename',
          body: { session_id: sid, title: cleanTitle },
          timeoutMs: 8_000
        })
      } catch {}
    }
    return sid
  }

  /** 管理旁聊会话：rename / pin / unpin / archive / unarchive / delete（站点 session.* 路由） */
  async manageSession(
    binding: Binding,
    action: 'rename' | 'pin' | 'unpin' | 'archive' | 'unarchive' | 'delete',
    sessionId: string,
    title?: string
  ): Promise<{ ok: boolean }> {
    const st = this.channel(binding)
    const client = st.client
    if (!client || !st.connected) throw new Error('NOT_CONNECTED')
    const sid = String(sessionId ?? '').trim()
    if (!sid || sid.length > 160) throw new Error('SESSION_INVALID')
    let path = ''
    let body: Record<string, unknown> = {}
    if (action === 'rename') {
      const cleanTitle = String(title ?? '').trim().slice(0, 120)
      if (!cleanTitle) throw new Error('SESSION_TITLE_EMPTY')
      path = '/session/rename'
      body = { session_id: sid, title: cleanTitle }
    } else if (action === 'pin') {
      path = '/session/pin'
      body = { method: '/api/session/pin', session_id: sid }
    } else if (action === 'unpin') {
      path = '/session/unpin'
      body = { method: '/api/session/unpin', session_id: sid }
    } else if (action === 'archive') {
      path = '/session/archive'
      body = { method: '/api/session/archive', session_id: sid }
    } else if (action === 'unarchive') {
      path = '/session/unarchive'
      body = { method: '/api/session/unarchive', session_id: sid }
    } else if (action === 'delete') {
      // 站点客户端调用 session.delete 时 body 带 method:"/api/session/delete"
      path = '/session/delete'
      body = { method: '/api/session/delete', session_id: sid }
    } else {
      throw new Error('SESSION_ACTION_INVALID')
    }
    const res = await client.http({ verb: 'POST', path, body, timeoutMs: 15_000 })
    if (res.status < 200 || res.status >= 300) throw new Error(`SESSION_ACTION_HTTP_${res.status}`)
    const parsed = parseJson(res.text)
    if (parsed && parsed.ok === false) throw new Error('SESSION_ACTION_FAILED')
    return { ok: true }
  }

  /** 服务端未读数（只读）：GET /chat/unread-count */
  async unreadCount(binding: Binding): Promise<{ threadId?: string; unreadCount: number; seenAtMs?: number }> {
    const st = this.channel(binding)
    const client = st.client
    if (!client || !st.connected) throw new Error('NOT_CONNECTED')
    const res = await client.http({ verb: 'GET', path: '/chat/unread-count', timeoutMs: 10_000 })
    if (res.status < 200 || res.status >= 300) throw new Error(`UNREAD_HTTP_${res.status}`)
    const body = parseJson(res.text) ?? {}
    const result = obj(body.result) ?? obj(body.data) ?? body
    const threadId = str(result.thread_id)
    if (threadId) st.unreadThreadId = threadId
    const seenAtMs = num(result.seen_at_ms)
    return {
      ...(threadId ? { threadId } : {}),
      unreadCount: num(result.unread_count) ?? 0,
      ...(seenAtMs != null ? { seenAtMs } : {})
    }
  }

  /** 标记已读：POST /api/chat/{thread_id}/seen（thread_id 由 unread_count 取回，主会话缺失时先查一次） */
  async markSeen(binding: Binding): Promise<{ ok: boolean }> {
    const st = this.channel(binding)
    const client = st.client
    if (!client || !st.connected) throw new Error('NOT_CONNECTED')
    let tid = st.unreadThreadId
    if (!tid) {
      if ((st.binding.conversationId ?? 'main') !== 'main') tid = st.binding.conversationId
      else {
        const u = await this.unreadCount(binding)
        tid = u.threadId ?? st.unreadThreadId
      }
    }
    if (!tid) return { ok: false }
    const res = await client.http({
      verb: 'POST',
      path: `/api/chat/${encodeURIComponent(tid)}/seen`,
      body: {},
      timeoutMs: 10_000
    })
    if (res.status < 200 || res.status >= 300) throw new Error(`MARK_SEEN_HTTP_${res.status}`)
    return { ok: true }
  }

  /** 写一个 256KB 分块；第一块用 overwrite+create_parent，路径以 / 开头 400 时退回相对路径 */
  private async writeUploadChunk(
    st: State,
    client: GatewayLike,
    rel: string,
    writePath: string,
    chunkIndex: number,
    dataB64: string
  ): Promise<string> {
    const makeBody = (p: string, first: boolean): Record<string, unknown> => ({
      path: p,
      data_base64: dataB64,
      overwrite: first,
      append: !first,
      create_parent: first
    })
    let res = await client.http({
      verb: 'POST',
      path: '/fs/write',
      body: makeBody(writePath, chunkIndex === 0),
      timeoutMs: 30_000
    })
    if (res.status === 400 && chunkIndex === 0 && writePath !== rel) {
      const retry = await client.http({
        verb: 'POST',
        path: '/fs/write',
        body: makeBody(rel, true),
        timeoutMs: 30_000
      })
      if (retry.status >= 200 && retry.status < 300) writePath = rel
      res = retry
    }
    if (res.status < 200 || res.status >= 300) {
      this.log(st.accountId, 'attachment-upload-failed', { status: res.status, chunk: chunkIndex })
      throw new Error(`FS_WRITE_HTTP_${res.status}`)
    }
    return writePath
  }

  /** 大附件分块上传（base64 输入兼容路径）：POST /fs/write（256KB/块） */
  private async uploadAttachmentFile(
    st: State,
    client: GatewayLike,
    att: PendingAttachmentInput,
    idx: number
  ): Promise<string> {
    const rel = buildUploadRelPath(att.name, idx)
    const raw = Buffer.from(att.dataBase64 ?? '', 'base64')
    if (!raw.length) {
      return (await this.writeUploadChunk(st, client, rel, `/${rel}`, 0, '')).replace(/^\//, '')
    }
    let writePath = `/${rel}`
    let chunkIndex = 0
    for (let off = 0; off < raw.length; off += UPLOAD_CHUNK_BYTES, chunkIndex++) {
      const chunk = raw.subarray(off, Math.min(off + UPLOAD_CHUNK_BYTES, raw.length))
      writePath = await this.writeUploadChunk(st, client, rel, writePath, chunkIndex, chunk.toString('base64'))
    }
    return writePath.startsWith('/') ? writePath.slice(1) : writePath
  }

  /** 大附件分块上传（主进程文件路径）：按块从磁盘读取，避免整文件 base64/DataURL 多份拷贝 */
  private async uploadAttachmentFilePath(
    st: State,
    client: GatewayLike,
    att: PendingAttachmentInput,
    filePath: string,
    idx: number
  ): Promise<string> {
    const rel = buildUploadRelPath(att.name, idx)
    const fh = await open(filePath, 'r')
    try {
      const stat = await fh.stat()
      if (!stat.size) {
        const p = await this.writeUploadChunk(st, client, rel, `/${rel}`, 0, '')
        return p.startsWith('/') ? p.slice(1) : p
      }
      const buf = Buffer.allocUnsafe(UPLOAD_CHUNK_BYTES)
      let offset = 0
      let chunkIndex = 0
      let writePath = `/${rel}`
      while (offset < stat.size) {
        const { bytesRead } = await fh.read(buf, 0, UPLOAD_CHUNK_BYTES, offset)
        if (!bytesRead) break
        writePath = await this.writeUploadChunk(
          st,
          client,
          rel,
          writePath,
          chunkIndex,
          buf.subarray(0, bytesRead).toString('base64')
        )
        offset += bytesRead
        chunkIndex++
      }
      return writePath.startsWith('/') ? writePath.slice(1) : writePath
    } finally {
      await fh.close().catch(() => {})
    }
  }

  private async fetchUrlResource(
    accountId: string,
    url: string,
    maxBytes: number
  ): Promise<{ status: number; bytes: Uint8Array; contentType?: string }> {
    if (this.opts.fetchResourceUrl) return this.opts.fetchResourceUrl(accountId, url, maxBytes)
    let u: URL
    try {
      u = new URL(url)
    } catch {
      throw new Error('RESOURCE_URL_INVALID')
    }
    if (u.protocol !== 'https:' || !isTrustedMediaHost(u.hostname)) throw new Error('RESOURCE_URL_NOT_ALLOWED')
    const ses = (await electronSession()).fromPartition(`persist:muse-${accountId}`)
    let res: Response
    try {
      res = await ses.fetch(u.toString(), {
        method: 'GET',
        headers: { Origin: 'https://muse.ai', Referer: 'https://muse.ai/' },
        cache: 'no-store',
        signal: AbortSignal.timeout(20_000)
      })
    } catch {
      throw new Error('RESOURCE_FETCH_FAILED')
    }
    if (res.status < 200 || res.status >= 300) throw new Error(`RESOURCE_HTTP_${res.status}`)
    const len = Number(res.headers.get('content-length') ?? 0)
    if (Number.isFinite(len) && len > maxBytes) throw new Error('RESOURCE_TOO_LARGE')
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (bytes.length > maxBytes) throw new Error('RESOURCE_TOO_LARGE')
    const ct = res.headers.get('content-type')
    return { status: res.status, bytes, ...(ct ? { contentType: ct } : {}) }
  }

  /**
   * 读取生成物文件（只读）：按 resourceId 从当前连接取回字节。
   * 优先走网关 GET /fs/raw/<workspace 相对路径>；失败时回退可信域 http 地址；再回退内联 data。
   */
  async fetchResource(
    binding: Binding,
    resourceId: string,
    opts: { maxBytes?: number } = {}
  ): Promise<{ bytes: Uint8Array; mime: string; name: string; size: number }> {
    const accountId = binding.accountId
    const prev = this.resourceQueues.get(accountId) ?? Promise.resolve()
    const run = prev.then(
      () => this.fetchResourceOnce(binding, resourceId, opts),
      () => this.fetchResourceOnce(binding, resourceId, opts)
    )
    this.resourceQueues.set(
      accountId,
      run.then(
        () => {},
        () => {}
      )
    )
    return run
  }

  private async fetchResourceOnce(
    binding: Binding,
    resourceId: string,
    opts: { maxBytes?: number } = {}
  ): Promise<{ bytes: Uint8Array; mime: string; name: string; size: number }> {
    const st = this.channel(binding)
    const client = st.client
    if (!client || !st.connected) throw new Error('NOT_CONNECTED')
    const ref = st.resources.get(resourceId)
    if (!ref) throw new Error('RESOURCE_NOT_FOUND')
    const isImage = (ref.mime ?? inferMimeFromName(ref.rel ?? ref.name) ?? '').toLowerCase().startsWith('image/')
    const hardMax = isImage ? RESOURCE_LIMITS.imageBytes : RESOURCE_LIMITS.fileBytes
    const maxBytes = Math.min(opts.maxBytes && opts.maxBytes > 0 ? opts.maxBytes : hardMax, hardMax)
    const name = sanitizeFileName(ref.name ?? (ref.rel ? ref.rel.split('/').pop() : undefined), ref.mime)
    const finish = (bytes: Uint8Array, headerMime?: string): { bytes: Uint8Array; mime: string; name: string; size: number } => {
      if (bytes.length > maxBytes) throw new Error('RESOURCE_TOO_LARGE')
      const mime = resolveMime({ header: headerMime, hint: ref.mime, name: ref.rel ?? name, bytes })
      return { bytes, mime, name, size: bytes.length }
    }
    if (ref.kind === 'data' && ref.dataBase64) {
      const bytes = Uint8Array.from(atob(ref.dataBase64), (c) => c.charCodeAt(0))
      return finish(bytes, ref.mime)
    }
    let daemonErr: Error | null = null
    let fallbackErr: Error | null = null
    if (ref.rel) {
      try {
        const res = await client.http({
          verb: 'GET',
          path: `/fs/raw/${encodeDaemonPath(ref.rel)}`,
          timeoutMs: 20_000,
          maxBytes
        })
        if (res.status >= 200 && res.status < 300) {
          const header = res.headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1]
          const bytes = res.bytes ?? new TextEncoder().encode(res.text ?? '')
          return finish(bytes, header)
        }
        daemonErr = new Error(`RESOURCE_HTTP_${res.status}`)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (msg === 'GATEWAY_RESPONSE_TOO_LARGE') throw new Error('RESOURCE_TOO_LARGE')
        daemonErr = new Error(msg)
      }
    }
    if (ref.url) {
      try {
        const r = await this.fetchUrlResource(st.accountId, ref.url, maxBytes)
        return finish(r.bytes, r.contentType)
      } catch (e) {
        fallbackErr = e instanceof Error ? e : new Error(String(e))
      }
    }
    // 优先保留主路径（网关 /fs/raw）的错误，避免被回退 HTTP 的 DNS 失败掩盖真实原因
    throw daemonErr ?? fallbackErr ?? new Error('RESOURCE_UNAVAILABLE')
  }

  async cancel(binding: Binding): Promise<boolean> {
    const st = this.channel(binding)
    const client = st.client
    if (!client || !st.connected) throw new Error('GATEWAY_NOT_CONNECTED')
    const res = await client.http({ verb: 'POST', path: '/chat/cancel', body: {}, timeoutMs: 15_000 })
    if (res.status < 200 || res.status >= 300) throw new Error(`CHAT_CANCEL_HTTP_${res.status}`)
    const data = parseJson(res.text) ?? {}
    const result = obj(data.result) ?? data
    const cancelled = typeof result.cancelled === 'boolean' ? result.cancelled : res.status === 200
    this.log(st.accountId, 'cancel', { cancelled })
    return cancelled
  }

  async verify(binding: Binding, sendId: string): Promise<string | undefined> {
    const st = this.channel(binding)
    const known = st.verified.get(sendId)
    if (known) return known
    const pending = st.pending.get(sendId)
    const unresolved = this.unresolvedMap(st.accountId).get(sendId)
    if (!pending && !unresolved) return undefined
    if (pending?.messageId) return pending.messageId
    if (pending?.conflict) return undefined
    try {
      // #5：只用服务端明确关联（消息 ID/节点标识）；同文正文只能作为候选，不能确认
      const history = await this.fetchHistory(st, { anchor: undefined } as HistoryQuery)
      const still = st.verified.get(sendId)
      if (still) return still
      if (this.unresolvedMap(st.accountId).get(sendId)) {
        // 历史事件里显式关联会在 fetchHistory 中 verifySend；仍无结果就保留未知
        return undefined
      }
      void history
      return pending?.messageId
    } catch {
      return undefined
    }
  }

  private closeAccount(accountId: string, only?: State): void {
    const st = this.states.get(accountId)
    if (!st || (only && st !== only)) return
    st.disposed = true
    this.stopHeartbeat(st)
    if (st.reconnectTimer) clearTimeout(st.reconnectTimer)
    st.reconnectTimer = null
    for (const p of st.pending.values()) {
      if (p.timer) clearTimeout(p.timer)
      p.timer = null
      // 未确认的发送保留最小未知记录，切组/重开后可继续核对
      if (!p.messageId) this.addUnresolved(accountId, p)
      this.releaseTrack(p)
    }
    st.pending.clear()
    const client = st.client
    st.client = null
    st.connected = false
    st.listeners.clear()
    this.resetStream(st)
    if (client) {
      client.onClose = null
      try {
        client.close()
      } catch {}
    }
    this.states.delete(accountId)
  }

  removeAccount(accountId: string): void {
    this.closeAccount(accountId)
    this.unresolvedByAccount.delete(accountId)
    this.resourceQueues.delete(accountId)
  }

  releaseAccount(accountId: string): void {
    this.closeAccount(accountId)
  }

  dispose(): void {
    for (const id of [...this.states.keys()]) this.closeAccount(id)
    this.states.clear()
    this.unresolvedByAccount.clear()
    this.resourceQueues.clear()
  }

  /** 测试/诊断用：查看各缓存与资源计数（不含正文/凭据） */
  debugStats(): Record<string, number> {
    let recs = 0
    let seq = 0
    let pending = 0
    let pendingTextChars = 0
    let pendingBaseline = 0
    let verified = 0
    let activeTools = 0
    let approvals = 0
    let clients = 0
    let listeners = 0
    let timers = 0
    let subBufChars = 0
    let resources = 0
    for (const st of this.states.values()) {
      recs += st.recs.size
      resources += st.resources.size
      seq += st.seqByMessage.size
      pending += st.pending.size
      verified += st.verified.size
      activeTools += st.activeTools.size
      approvals += st.approvals.size
      if (st.client) clients++
      listeners += st.listeners.size
      if (st.reconnectTimer) timers++
      if (st.heartbeatTimer) timers++
      subBufChars += st.subBuf.length
      for (const p of st.pending.values()) {
        pendingTextChars += p.text?.length ?? 0
        pendingBaseline += p.baseline?.size ?? 0
        if (p.timer) timers++
      }
    }
    let unresolved = 0
    for (const m of this.unresolvedByAccount.values()) unresolved += m.size
    return {
      states: this.states.size,
      clients,
      listeners,
      timers,
      recs,
      seqByMessage: seq,
      pending,
      pendingTextChars,
      pendingBaseline,
      unresolved,
      verified,
      activeTools,
      approvals,
      resources,
      subBufChars
    }
  }
}

function extractTranscriptText(payload: Record<string, unknown>, messageId: string): string | null {
  const transcript = obj(payload.transcript)
  if (!transcript) return null
  const msgs = Array.isArray(transcript.messages) ? (transcript.messages as unknown[]) : null
  if (!msgs) return null
  for (const raw of msgs) {
    const m = obj(raw)
    if (!m) continue
    if ((str(m.message_id) ?? str(m.messageId)) !== messageId) continue
    const content = m.content ?? m.display_text
    if (typeof content === 'string' && content.trim()) return cleanText(content)
  }
  return null
}
