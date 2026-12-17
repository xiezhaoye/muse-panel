// 真实轻量通道：直接与 Muse 私有网关（wss://hatch.metaaivm.com/v1/noise）通信，
// 不加载任何账号网页 / BrowserWindow。协议经逆向验证（Noise XX + protobuf 帧 + HTTP-over-Noise）。
import { session } from 'electron'
import type { Binding, ChatEvent, ChatTransport, History, HistoryQuery, Message, Payload, Send, Work } from '../model.ts'
import { GatewayClient, type GatewayFetch } from './gateway.ts'
import { td } from './proto.ts'

const logClean = (kind: string, extra?: Record<string, unknown>): void => {
  if (process.env.MUSE_PANEL_CHAT_LOG) console.log(`[lightweight] ${kind}${extra ? ' ' + JSON.stringify(extra).slice(0, 200) : ''}`)
}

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

interface Rec {
  messageId: string
  role: 'user' | 'assistant'
  text: string
  revision: number
  ended: boolean
  turnId?: string
  at: number
  hasAttachment?: boolean
  sendId?: string
}

interface PendingSend {
  text: string
  createdAt: number
  baseline: Set<string>
  messageId?: string
  unknown?: boolean
  timer?: ReturnType<typeof setTimeout>
}

interface State {
  accountId: string
  epoch: number
  binding: Binding
  seq: number
  listeners: Set<(e: ChatEvent) => void>
  client: GatewayClient | null
  generation: number
  disposed: boolean
  connected: boolean
  recs: Map<string, Rec>
  seqByMessage: Map<string, number>
  pending: Map<string, PendingSend>
  verified: Map<string, string>
  approvals: Set<string>
  activeTools: Map<string, { turnId: string; kind: 'tool' | 'subtask' }>
  subBuf: string
  reconnectTimer: ReturnType<typeof setTimeout> | null
  deviceId: string
  lastAssistantTurn: string | null
  transcriptRevision: number | null
}

export interface LightweightChatTransportOptions {
  log?: (kind: string, extra?: Record<string, unknown>) => void
  /** 测试可注入；默认使用账号的 persist:muse-<id> 登录分区 */
  fetchFactory?: (accountId: string) => GatewayFetch
}

export class LightweightChatTransport implements ChatTransport {
  private states = new Map<string, State>()
  private epochs = new Map<string, number>()
  private logFn: (kind: string, extra?: Record<string, unknown>) => void

  constructor(private opts: LightweightChatTransportOptions = {}) {
    this.logFn = opts.log ?? logClean
  }

  private log(accountId: string, kind: string, extra?: Record<string, unknown>): void {
    this.logFn(kind, { accountId, ...(extra ?? {}) })
  }

  private defaultFetch(accountId: string): GatewayFetch {
    const ses = session.fromPartition(`persist:muse-${accountId}`)
    return async (path, init = {}) => {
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

  async bind(accountId: string): Promise<Binding & { userId: string }> {
    this.closeAccount(accountId)
    const epoch = (this.epochs.get(accountId) ?? 0) + 1
    this.epochs.set(accountId, epoch)
    const binding: Binding = { accountId, conversationId: 'main', epoch }
    const state: State = {
      accountId,
      epoch,
      binding,
      seq: 0,
      listeners: new Set(),
      client: null,
      generation: 0,
      disposed: false,
      connected: false,
      recs: new Map(),
      seqByMessage: new Map(),
      pending: new Map(),
      verified: new Map(),
      approvals: new Set(),
      activeTools: new Map(),
      subBuf: '',
      reconnectTimer: null,
      deviceId: crypto.randomUUID(),
      lastAssistantTurn: null,
      transcriptRevision: null
    }
    this.states.set(accountId, state)
    try {
      await this.openConnection(state)
    } catch (err) {
      this.closeAccount(accountId, state)
      throw err
    }
    return { ...binding, userId: `muse-gateway:${accountId}` }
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

  private async openConnection(st: State): Promise<void> {
    const gen = ++st.generation
    if (st.reconnectTimer) {
      clearTimeout(st.reconnectTimer)
      st.reconnectTimer = null
    }
    const client = new GatewayClient({
      fetchJson: this.fetchFor(st.accountId),
      log: (kind, extra) => this.log(st.accountId, kind, extra)
    })
    client.onClose = () => {
      if (st.client === client && !st.disposed) this.onDisconnected(st, gen)
    }
    await client.connect()
    if (st.disposed || st.generation !== gen) {
      client.close()
      throw new Error('STALE_BINDING')
    }
    st.client = client
    // 打开 chat.subscribe 流（返回 ack 与持续的 chat 事件）
    try {
      await client.openStream(
        { verb: 'POST', path: '/chat/subscribe', body: {}, timeoutMs: 20_000 },
        (d) => this.onSubData(st, d)
      )
    } catch (err) {
      client.close()
      throw err
    }
    st.connected = true
    this.emit(st, { event: 'connection.changed', state: 'online' })
  }

  private onDisconnected(st: State, gen: number): void {
    if (st.disposed || st.generation !== gen) return
    const client = st.client
    st.client = null
    st.connected = false
    st.subBuf = ''
    try {
      client?.close()
    } catch {}
    this.emit(st, { event: 'connection.changed', state: 'offline' })
    this.emit(st, { event: 'stream.interrupted', code: 'GATEWAY_CLOSED' })
    if (st.listeners.size > 0) {
      st.reconnectTimer = setTimeout(() => void this.reconnect(st), 2000)
    }
  }

  private async reconnect(st: State): Promise<void> {
    st.reconnectTimer = null
    if (st.disposed || st.listeners.size === 0) return
    try {
      await this.openConnection(st)
      const history = await this.fetchHistory(st, { anchor: undefined } as HistoryQuery)
      this.emit(st, { event: 'history.synced', history })
    } catch {
      if (!st.disposed && st.listeners.size > 0) {
        st.reconnectTimer = setTimeout(() => void this.reconnect(st), 4000)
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
      // 空闲且没有待核对的发送：释放网关连接（恢复时管理器会重新 bind）
      const unresolved = [...st.pending.values()].some((p) => !p.messageId && !p.unknown)
      const streaming = [...st.recs.values()].some((r) => r.role === 'assistant' && !r.ended)
      if (st.listeners.size === 0 && !st.disposed && !unresolved && !streaming) {
        this.closeAccount(st.accountId, st)
      }
    }
  }

  private onSubData(st: State, d: Uint8Array): void {
    st.subBuf += td.decode(d, { stream: true })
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
          this.handleRecord(st, rec)
          continue
        } catch {}
      }
      break
    }
  }

  private handleRecordLine(st: State, line: string): void {
    try {
      this.handleRecord(st, JSON.parse(line) as unknown)
    } catch (e) {
      this.log(st.accountId, 'bad-record', { err: String(e).slice(0, 80) })
    }
  }

  private handleRecord(st: State, raw: unknown): void {
    const rec = obj(raw)
    if (!rec) return
    if (rec.type === 'res' || rec.type === 'response') return // subscribe ack
    if (rec.type !== 'event') return
    const event = str(rec.event)
    const payload = obj(rec.payload) ?? {}
    const ts = num(rec.ts_ms) ?? Date.now()
    if (!event || st.disposed) return
    switch (event) {
      case 'message.user':
        this.onUserMessage(st, payload, ts)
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
          if (id) this.ensureAssistant(st, id, ts)
        }
        break
      case 'delta.presentation':
        {
          const id = str(payload.message_id)
          const r = id ? st.recs.get(id) : undefined
          if (r) r.hasAttachment = true
        }
        break
      case 'approvals.snapshot':
        this.onApprovals(st, payload)
        break
      default:
        break
    }
  }

  private findSendForMessage(st: State, messageId: string): string | undefined {
    const known = st.verified.get(messageId)
    if (known) return known
    for (const [sendId, mid] of st.verified) if (mid === messageId) return sendId
    for (const [sendId, p] of st.pending) if (p.messageId === messageId) return sendId
    return undefined
  }

  private verifySend(st: State, sendId: string, messageId: string): void {
    const prev = st.verified.get(sendId)
    if (prev === messageId) return
    st.verified.set(sendId, messageId)
    const pending = st.pending.get(sendId)
    if (pending) {
      pending.messageId = messageId
      if (pending.timer) clearTimeout(pending.timer)
    }
    const rec = st.recs.get(messageId)
    if (rec && !rec.sendId) rec.sendId = sendId
    this.emit(st, { event: 'send.verified', sendId, messageId })
  }

  private upsertUser(st: State, messageId: string, text: string, at: number, seqHint?: number, hasAttachment?: boolean): Rec {
    if (seqHint != null) st.seqByMessage.set(messageId, seqHint)
    let rec = st.recs.get(messageId)
    let sendId = this.findSendForMessage(st, messageId)
    if (!sendId) {
      // 订阅可能先于 chat.stream 响应到达：按文本匹配待核对发送
      for (const [id, p] of st.pending) {
        if (p.messageId || p.unknown || p.baseline.has(messageId)) continue
        if (!sameSendText(p.text, text)) continue
        sendId = id
        this.verifySend(st, id, messageId)
        break
      }
    }
    if (!rec) {
      rec = { messageId, role: 'user', text, revision: 1, ended: true, at, ...(sendId ? { sendId } : {}), ...(hasAttachment ? { hasAttachment } : {}) }
      st.recs.set(messageId, rec)
      this.emit(st, {
        event: 'message.start',
        messageId,
        revision: 1,
        at,
        role: 'user',
        text,
        ended: true,
        ...(sendId ? { sendId } : {}),
        ...(hasAttachment ? { hasAttachment } : {})
      })
    } else if (rec.text !== text) {
      rec.text = text
      rec.revision++
      this.emit(st, { event: 'text.replace', messageId, revision: rec.revision, text })
    }
    return rec
  }

  private onUserMessage(st: State, payload: Record<string, unknown>, ts: number): void {
    const messageId = str(payload.message_id)
    if (!messageId) return
    const text = cleanText(payload.display_text ?? payload.content)
    const at = num(payload.occurred_at_ms) ?? num(payload.display_text_updated_at_ms) ?? ts
    const hasAtt = (Array.isArray(payload.resources) && payload.resources.length > 0) || (Array.isArray(payload.presentations) && payload.presentations.length > 0)
    this.upsertUser(st, messageId, text, at, num(payload.seq), hasAtt || undefined)
  }

  private ensureAssistant(st: State, messageId: string, at: number, hasAttachment?: boolean): Rec {
    let rec = st.recs.get(messageId)
    if (rec) return rec
    rec = { messageId, role: 'assistant', text: '', revision: 1, ended: false, turnId: messageId, at, ...(hasAttachment ? { hasAttachment } : {}) }
    st.recs.set(messageId, rec)
    st.lastAssistantTurn = messageId
    this.emit(st, {
      event: 'message.start',
      messageId,
      revision: 1,
      at,
      role: 'assistant',
      text: '',
      ended: false,
      turnId: messageId,
      ...(hasAttachment ? { hasAttachment } : {})
    })
    return rec
  }

  private endAssistant(st: State, rec: Rec): void {
    if (rec.ended) return
    rec.ended = true
    rec.revision++
    this.emit(st, { event: 'message.end', messageId: rec.messageId, revision: rec.revision, turnId: rec.turnId ?? rec.messageId })
    this.emit(st, { event: 'turn.end', turnId: rec.turnId ?? rec.messageId })
  }

  private onAssistantCanonical(st: State, payload: Record<string, unknown>, ts: number): void {
    const messageId = str(payload.message_id)
    if (!messageId) return
    const text = cleanText(payload.display_text ?? payload.content)
    const at = num(payload.occurred_at_ms) ?? num(payload.display_text_updated_at_ms) ?? ts
    const ready = payload.display_text_ready !== false
    const hasAtt =
      (Array.isArray(payload.presentations) && payload.presentations.length > 0) ||
      (Array.isArray(payload.resources) && payload.resources.length > 0)
    let rec = st.recs.get(messageId)
    if (seqHintPresent(payload)) st.seqByMessage.set(messageId, num(payload.seq) ?? 0)
    if (!rec) {
      rec = { messageId, role: 'assistant', text, revision: 1, ended: ready, turnId: messageId, at, ...(hasAtt ? { hasAttachment: true } : {}) }
      st.recs.set(messageId, rec)
      st.lastAssistantTurn = messageId
      this.emit(st, {
        event: 'message.start',
        messageId,
        revision: 1,
        at,
        role: 'assistant',
        text,
        ended: ready,
        turnId: messageId,
        ...(hasAtt ? { hasAttachment: true } : {})
      })
      if (ready) this.emit(st, { event: 'turn.end', turnId: messageId })
      return
    }
    if (hasAtt) rec.hasAttachment = true
    if (rec.text !== text) {
      rec.text = text
      rec.revision++
      this.emit(st, { event: 'text.replace', messageId, revision: rec.revision, turnId: messageId, text })
    }
    if (ready) this.endAssistant(st, rec)
  }

  private onDeltaStart(st: State, payload: Record<string, unknown>, ts: number): void {
    const messageId = str(payload.message_id)
    if (!messageId) return
    const meta = obj(payload.metadata)
    const at = num(meta?.started_at_ms) ?? ts
    if (num(payload.message_seq) != null) st.seqByMessage.set(messageId, num(payload.message_seq)!)
    this.ensureAssistant(st, messageId, at)
  }

  private onDeltaTextAppend(st: State, payload: Record<string, unknown>, ts: number): void {
    const messageId = str(payload.message_id)
    if (!messageId) return
    const delta = rawText(payload.text)
    const rec = this.ensureAssistant(st, messageId, ts)
    if (!delta) return
    if (rec.ended) return
    rec.text += delta
    rec.revision++
    this.emit(st, { event: 'text.append', messageId, revision: rec.revision, turnId: rec.turnId ?? messageId, text: delta })
  }

  private onDeltaMessageDone(st: State, payload: Record<string, unknown>, ts: number): void {
    const messageId = str(payload.message_id)
    if (!messageId) return
    const rec = this.ensureAssistant(st, messageId, ts)
    const finalText = extractTranscriptText(payload, messageId)
    if (finalText != null && finalText !== rec.text) {
      rec.text = finalText
      rec.revision++
      this.emit(st, { event: 'text.replace', messageId, revision: rec.revision, turnId: rec.turnId ?? messageId, text: finalText })
    }
    const status = str(payload.status)
    if (status && status !== 'completed' && !rec.ended) {
      this.emit(st, { event: 'stream.interrupted', code: `CHAT_${status.toUpperCase()}` })
    }
    this.endAssistant(st, rec)
  }

  private onDeltaTool(st: State, running: boolean, payload: Record<string, unknown>, ts: number): void {
    const messageId = str(payload.message_id)
    const turnId = messageId && (st.recs.has(messageId) || messageId.startsWith('assistant-msg')) ? messageId : (st.lastAssistantTurn ?? 'main-tools')
    if (messageId && messageId.startsWith('assistant-msg')) this.ensureAssistant(st, messageId, ts)
    const call = obj(payload.tool_call) ?? obj(payload.toolCall) ?? obj(payload.call)
    const workId =
      str(payload.tool_call_id) ?? str(payload.toolCallId) ?? str(call?.id) ?? str(payload.id) ?? `${str(payload.name) ?? 'tool'}:${num(payload.tool_seq) ?? st.seq}`
    if (running) st.activeTools.set(workId, { turnId, kind: 'tool' })
    else st.activeTools.delete(workId)
    this.emit(st, { event: 'tool.changed', turnId, workId, kind: 'tool', running })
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
        st.approvals.add(id)
        this.emit(st, { event: 'approval.required', turnId: `approval:${id}`, workId: id })
      }
    }
    for (const id of [...st.approvals]) {
      if (!ids.has(id)) {
        st.approvals.delete(id)
        this.emit(st, { event: 'tool.changed', turnId: `approval:${id}`, workId: id, kind: 'tool', running: false })
      }
    }
  }

  private async fetchHistory(st: State, query: HistoryQuery): Promise<History> {
    const client = st.client
    if (!client || !st.connected) throw new Error('GATEWAY_NOT_CONNECTED')
    let path = '/chat/history?limit=30&transcript_mode=messages'
    const before = 'before' in query ? query.before : undefined
    if (before) {
      const seq = st.seqByMessage.get(before)
      if (seq != null) path += `&before_seq=${seq}`
    }
    const res = await client.http({ verb: 'GET', path, timeoutMs: 20_000 })
    if (res.status < 200 || res.status >= 300) throw new Error(`CHAT_HISTORY_HTTP_${res.status}`)
    const body = parseJson(res.text)
    if (!body) throw new Error('CHAT_HISTORY_BAD_JSON')
    if (body.ok === false) throw new Error('CHAT_HISTORY_FAILED')
    const result = obj(body.result) ?? body
    if (num(result.transcript_revision) != null) st.transcriptRevision = num(result.transcript_revision)!
    const events = Array.isArray(result.chat_events) ? (result.chat_events as unknown[]) : []
    const byId = new Map<string, { messageId: string; role: 'user' | 'assistant'; text: string; seq: number; at: number; hasAttachment?: boolean }>()
    for (const rawEv of events) {
      const ev = obj(rawEv)
      if (!ev) continue
      const name = str(ev.event_name)
      const payload = obj(ev.payload) ?? {}
      const messageId = str(ev.message_id) ?? str(payload.message_id)
      if (!messageId) continue
      const seq = num(payload.seq) ?? num(ev.seq) ?? 0
      if (name === 'message.user' || name === 'message.assistant') {
        const text = cleanText(ev.display_text ?? payload.display_text ?? ev.content ?? payload.content)
        const role: 'user' | 'assistant' = name === 'message.user' ? 'user' : 'assistant'
        const at = num(ev.occurred_at_ms) ?? num(ev.display_text_updated_at_ms) ?? Date.now()
        const hasAtt =
          (Array.isArray(ev.presentations) && ev.presentations.length > 0) ||
          (Array.isArray(ev.resources) && ev.resources.length > 0) ||
          (Array.isArray(payload.presentations) && payload.presentations.length > 0) ||
          (Array.isArray(payload.resources) && payload.resources.length > 0)
        const prev = byId.get(messageId)
        byId.set(messageId, { messageId, role, text, seq, at, hasAttachment: hasAtt || prev?.hasAttachment || undefined })
        st.seqByMessage.set(messageId, seq)
      } else if (name === 'delta.presentation') {
        const prev = byId.get(messageId)
        if (prev) prev.hasAttachment = true
      }
    }
    const rows = [...byId.values()].sort((a, b) => a.seq - b.seq)
    const messages: Message[] = rows.map((r) => {
      let rec = st.recs.get(r.messageId)
      if (!rec) {
        rec = {
          messageId: r.messageId,
          role: r.role,
          text: r.text,
          revision: 1,
          ended: true,
          at: r.at,
          ...(r.role === 'assistant' ? { turnId: r.messageId } : {}),
          ...(r.hasAttachment ? { hasAttachment: true } : {})
        }
        st.recs.set(r.messageId, rec)
      } else if (r.hasAttachment) rec.hasAttachment = true
      return {
        messageId: r.messageId,
        revision: rec.revision,
        at: r.at,
        role: r.role,
        text: rec.text,
        ended: rec.ended,
        ...(r.role === 'assistant' ? { turnId: r.messageId } : {}),
        ...(rec.hasAttachment ? { hasAttachment: true } : {})
      }
    })
    let window = messages
    if (before) {
      const end = messages.findIndex((m) => m.messageId === before)
      if (end < 0) throw new Error('MISSING_CURSOR')
      window = messages.slice(Math.max(0, end - 30), end)
    } else {
      window = messages.slice(-30)
    }
    const active: Work[] = [
      ...[...st.approvals].map((id) => ({ turnId: `approval:${id}`, workId: id, kind: 'approval' as const })),
      ...[...st.activeTools.entries()].map(([workId, t]) => ({ turnId: t.turnId, workId, kind: t.kind }))
    ]
    const endedTurns = window.filter((m) => m.role === 'assistant' && m.ended).map((m) => m.turnId ?? m.messageId)
    const anchor = 'anchor' in query ? query.anchor : undefined
    return { anchor, messages: window, active, endedTurns }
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
    this.emit(st, { event: 'send.unknown', sendId })
  }

  async send(binding: Binding, send: Send): Promise<string> {
    const st = this.channel(binding)
    const client = st.client
    if (!client || !st.connected) {
      this.emit(st, { event: 'send.failed', sendId: send.sendId })
      throw new Error('GATEWAY_NOT_CONNECTED')
    }
    const baseline = new Set([...st.recs.values()].filter((r) => r.role === 'user').map((r) => r.messageId))
    this.emit(st, { event: 'send.observed', sendId: send.sendId })
    this.emit(st, { event: 'send.submitted', sendId: send.sendId })
    const pending: PendingSend = {
      text: send.text,
      createdAt: Date.now(),
      baseline,
      timer: setTimeout(() => this.markSendUnknown(st, send.sendId), 25_000)
    }
    st.pending.set(send.sendId, pending)
    try {
      const res = await client.http({
        verb: 'POST',
        path: '/chat/stream',
        body: { items: [{ type: 'text', text: send.text }], node_id: st.deviceId, capabilities: [] },
        timeoutMs: 60_000
      })
      const data = res.status >= 200 && res.status < 300 ? parseJson(res.text) : null
      const messageId = data && typeof data.message_id === 'string' ? data.message_id : undefined
      if (messageId) {
        this.verifySend(st, send.sendId, messageId)
        return send.sendId
      }
      this.markSendUnknown(st, send.sendId)
      throw new Error(`CHAT_STREAM_FAILED_${res.status}`)
    } catch (err) {
      this.markSendUnknown(st, send.sendId)
      throw err instanceof Error ? err : new Error(String(err))
    }
  }

  async verify(binding: Binding, sendId: string): Promise<string | undefined> {
    const st = this.channel(binding)
    const known = st.verified.get(sendId)
    if (known) return known
    const pending = st.pending.get(sendId)
    if (!pending) return undefined
    if (pending.messageId) return pending.messageId
    try {
      const history = await this.fetchHistory(st, { anchor: undefined } as HistoryQuery)
      const hits = history.messages.filter(
        (m) => m.role === 'user' && !pending.baseline.has(m.messageId) && sameSendText(pending.text, m.text)
      )
      if (hits.length !== 1) return undefined
      this.verifySend(st, sendId, hits[0].messageId)
      return hits[0].messageId
    } catch {
      return undefined
    }
  }

  private closeAccount(accountId: string, only?: State): void {
    const st = this.states.get(accountId)
    if (!st || (only && st !== only)) return
    st.disposed = true
    if (st.reconnectTimer) clearTimeout(st.reconnectTimer)
    st.reconnectTimer = null
    for (const p of st.pending.values()) if (p.timer) clearTimeout(p.timer)
    const client = st.client
    st.client = null
    st.connected = false
    st.listeners.clear()
    try {
      client?.close()
    } catch {}
    this.states.delete(accountId)
  }

  removeAccount(accountId: string): void {
    this.closeAccount(accountId)
  }

  dispose(): void {
    for (const id of [...this.states.keys()]) this.closeAccount(id)
    this.states.clear()
  }
}

function seqHintPresent(payload: Record<string, unknown>): boolean {
  return num(payload.seq) != null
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
