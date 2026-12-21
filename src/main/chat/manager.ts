// 主进程轻量聊天会话管理器（P0-B）：
// 账号身份/代次/写锁、消息合并、历史核对、断线恢复与资源清理都在这里；
// 渲染层只通过受限 IPC 拿普通数据快照并提交文本。
// 日志默认只记脱敏标识、耗时与事件类型，不记录正文或凭据。
import type { Binding, ChatEvent, ChatTransport, HistoryQuery, Message, Payload, Send } from './model.ts'
import type {
  AttachmentInfo,
  ChatSessionInfo,
  ChatSnapshot,
  LightChatChannel,
  PendingAttachmentInfo,
  PendingAttachmentInput
} from '../../shared/chat.ts'
import { ATTACHMENT_LIMITS, unavailableSnapshot } from '../../shared/chat.ts'
import { batchSnapshots } from './batch.ts'
import { ChatSession } from './session.ts'
import { SimulatedChatTransport } from './simulated.ts'
import type { IdentityStore } from './identityStore.ts'
import { statSync } from 'node:fs'
import type { ChatRuntimeStats } from '../../shared/types'

export interface ChatSearchHit {
  accountId: string
  messageId: string
  role: string
  at: number
  text: string
  snippet: string
}

export interface ChatManagerOptions {
  /** 试验通道（来自配置 lightChat.channel） */
  channel: () => LightChatChannel
  /** 把某个账号的最新快照推给渲染层 */
  onSnapshot: (accountId: string, snapshot: ChatSnapshot) => void
  /** 可选脱敏日志出口 */
  log?: (line: { accountId: string; kind: string; ms?: number }) => void
  /** 宿主/测试注入通道实例；省略时 simulated 用内置模拟演练通道，lightweight 需宿主提供 */
  createTransport?: (channel: 'simulated' | 'lightweight') => ChatTransport | null
  /** 首次身份绑定确认的持久化存储（Electron 宿主注入文件存储；测试可注入内存存储） */
  identityStore?: IdentityStore
  /** true 时首次绑定（无已确认基线）不自动信任，需用户确认后才允许发送 */
  requireIdentityConfirm?: boolean
}

interface Entry {
  accountId: string
  transport: ChatTransport
  channel: 'simulated' | 'lightweight'
  binding?: Binding
  session?: ChatSession
  stop?: () => void
  visible: boolean
  error: string | null
  queue: Promise<unknown>
  batch: SnapshotBatch
  disposed: boolean
  /** 向上加载的更早消息（不参与实时合并） */
  older: Message[]
  hasMoreHistory: boolean
  /** 待发送附件（内容只在主进程内存） */
  attachments: Map<string, { info: PendingAttachmentInfo; input: PendingAttachmentInput }>
  /** 身份绑定确认状态 */
  identityStatus?: 'pending' | 'confirmed' | 'mismatch'
  identityPending?: { userId: string; conversationId: string; displayName?: string }
  /** 当前选中的会话（'main' 或旁聊 session_id） */
  conversationId: string
  /** 会话列表（主聊天 + 旁聊） */
  sessions?: ChatSessionInfo[]
  /** 缺口/冲突后的自动核对进行中，避免重复排队 */
  autoSyncing?: boolean
  /** 合并短时间内的重复 retry（登录成功回调与界面自动重连可能同时触发） */
  retryInFlight?: Promise<ChatSnapshot>
}

const MAX_OLDER = 300

interface SnapshotBatch {
  push(event: ChatEvent, value: ChatSnapshot | (() => ChatSnapshot)): void
  close(): void
}

import type { ChatPerfBucket, ChatPerfStats } from '../../shared/types'

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export class ChatManager {
  private entries = new Map<string, Entry>()
  private perf = { events: 0, builds: 0, published: 0, bytes: 0, lastDisplay: null as number | null, maxDisplay: null as number | null }
  private perfBuckets: ChatPerfBucket[] = []
  private measureBytes = process.env.MUSE_PANEL_CHAT_STATS === '1'
  private transportInstance: { channel: 'simulated' | 'lightweight'; transport: ChatTransport } | null = null
  private opts: ChatManagerOptions

  constructor(opts: ChatManagerOptions) {
    this.opts = opts
  }

  private log(accountId: string, kind: string, ms?: number): void {
    if (process.env.MUSE_PANEL_CHAT_LOG) console.log(`[chat] account=${accountId} kind=${kind}${ms != null ? ` ms=${ms}` : ''}`)
    optsLog(this.opts, { accountId, kind, ms })
  }

  private releaseTransport(): void {
    const cur = this.transportInstance
    this.transportInstance = null
    try {
      cur?.transport.dispose?.()
    } catch {}
  }

  private transport(): ChatTransport | null {
    const ch = this.opts.channel()
    if (ch === 'none') {
      this.releaseTransport()
      return null
    }
    if (!this.transportInstance || this.transportInstance.channel !== ch) {
      this.releaseTransport()
      const t = this.opts.createTransport
        ? this.opts.createTransport(ch)
        : ch === 'simulated'
          ? new SimulatedChatTransport()
          : null
      if (!t) return null
      this.transportInstance = { channel: ch, transport: t }
    }
    return this.transportInstance.transport
  }

  private ensureEntry(accountId: string): Entry | null {
    const channel = this.opts.channel()
    if (channel === 'none') return null
    const transport = this.transport()
    if (!transport) return null
    const existing = this.entries.get(accountId)
    if (existing) return existing
    const entry: Entry = {
      accountId,
      transport,
      channel,
      visible: false,
      error: null,
      queue: Promise.resolve(),
      batch: { push: () => {}, close: () => {} },
      disposed: false,
      older: [],
      hasMoreHistory: true,
      attachments: new Map(),
      conversationId: 'main'
    }
    const batch: SnapshotBatch = batchSnapshots<ChatSnapshot>(
      (snap) => {
        if (entry.disposed) return
        this.perf.published++
        if (this.measureBytes) {
          const bytes = Buffer.byteLength(JSON.stringify(snap), 'utf8')
          this.perf.bytes += bytes
          this.bumpBucket('bytes', bytes)
        }
        this.opts.onSnapshot(accountId, snap)
      },
      (err) => console.error('[chat] snapshot publish failed', errText(err))
    )
    entry.batch = batch
    this.entries.set(accountId, entry)
    return entry
  }

  private enqueue<T>(entry: Entry, job: () => Promise<T>): Promise<T> {
    const run = entry.queue.then(job, job)
    entry.queue = run.then(
      () => {},
      () => {}
    )
    return run
  }

  private bucket(sec = Math.floor(Date.now() / 1000)): ChatPerfBucket {
    let b = this.perfBuckets.find((x) => x.sec === sec)
    if (!b) {
      b = { sec, events: 0, builds: 0, bytes: 0, displayMs: null }
      this.perfBuckets.push(b)
      if (this.perfBuckets.length > 12) this.perfBuckets.sort((a, c) => a.sec - c.sec).splice(0, this.perfBuckets.length - 12)
    }
    return b
  }

  private bumpBucket(kind: 'events' | 'builds' | 'bytes', n: number): void {
    this.bucket()[kind] += n
  }

  recordDisplayLatency(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0 || ms > 60_000) return
    this.perf.lastDisplay = Math.round(ms)
    this.perf.maxDisplay = Math.max(this.perf.maxDisplay ?? 0, Math.round(ms))
    const b = this.bucket()
    b.displayMs = b.displayMs == null ? Math.round(ms) : Math.max(b.displayMs, Math.round(ms))
  }

  perfStats(): ChatPerfStats {
    return {
      totals: { ...this.perf },
      buckets: this.perfBuckets.slice(-6).map((b) => ({ ...b })),
      lastDisplayLatencyMs: this.perf.lastDisplay,
      maxDisplayLatencyMs: this.perf.maxDisplay
    }
  }

  private build(accountId: string, entry: Entry | undefined, includeOlder = true): ChatSnapshot {
    this.perf.builds++
    this.bumpBucket('builds', 1)
    if (!entry || !entry.session) {
      const snap = unavailableSnapshot(accountId, entry?.error || this.reason(accountId))
      if (entry?.identityStatus) snap.identityStatus = entry.identityStatus
      if (entry?.identityPending) snap.identityPending = { ...entry.identityPending }
      if (entry?.sessions) snap.sessions = entry.sessions.map((x) => ({ ...x }))
      return snap
    }
    const s = entry.session
    const view = s.view()
    const turns: Record<string, string> = {}
    for (const m of s.messages) if (m.turnId && !(m.turnId in turns)) turns[m.turnId] = s.turnStatus(m.turnId)
    for (const w of s.active) if (!(w.turnId in turns)) turns[w.turnId] = s.turnStatus(w.turnId)
    const liveIds = new Set([...view.main.map((m) => m.messageId), ...view.subtasks.map((m) => m.messageId)])
    const olderAll = entry.older.filter((m) => !liveIds.has(m.messageId))
    const older = olderAll.length > MAX_OLDER ? olderAll.slice(-MAX_OLDER) : olderAll
    return {
      accountId,
      available: true,
      transport: entry.channel === 'simulated' ? 'simulated' : 'lightweight',
      simulated: entry.channel === 'simulated',
      conversationId: s.binding.conversationId,
      epoch: s.binding.epoch,
      ...(s.binding.userId ? { identity: s.binding.userId } : {}),
      ...(entry.identityStatus ? { identityStatus: entry.identityStatus } : {}),
      ...(entry.identityPending ? { identityPending: { ...entry.identityPending } } : {}),
      ...(entry.sessions ? { sessions: entry.sessions.map((x) => ({ ...x })) } : {}),
      connection: s.connection,
      syncing: !!s.sync,
      error: entry.error ?? s.error ?? null,
      messages: view.main,
      subtasks: view.subtasks,
      older: includeOlder ? older : [],
      olderIncluded: includeOlder,
      hasMoreHistory: entry.hasMoreHistory,
      publishedAt: Date.now(),
      local: view.local.map((x) => ({ ...x, ...(x.attachments ? { attachments: x.attachments.map((a) => ({ ...a })) } : {}) })),
      pendingAttachments: [...entry.attachments.values()].map((a) => ({ ...a.info })),
      active: s.active.map((w) => ({ ...w })),
      sends: s.sends.map((x) => ({ ...x })),
      turns
    }
  }

  private reason(accountId: string): string {
    void accountId
    const ch = this.opts.channel()
    if (ch === 'none') {
      return '网关当前未启用。'
    }
    if (ch === 'lightweight') return '网关尚未连接或尚不可用，请点击「加载」重试。'
    return '模拟通道尚未连接。'
  }

  snapshot(accountId: string): ChatSnapshot {
    return this.build(accountId, this.entries.get(accountId))
  }

  /** 运行态计数：给设置页区分进程数 / 可见列 / 在线与订阅数（不触发连接） */
  stats(): ChatRuntimeStats {
    let tracked = 0
    let visible = 0
    let online = 0
    let subscribed = 0
    for (const entry of this.entries.values()) {
      if (entry.disposed) continue
      tracked++
      if (entry.visible) visible++
      if (entry.session?.connection === 'online') online++
      if (entry.stop) subscribed++
    }
    return { tracked, visible, online, subscribed }
  }

  private publishEvent(entry: Entry, event: ChatEvent, includeOlder = event.event === 'history.synced'): void {
    if (entry.disposed) return
    this.perf.events++
    this.bumpBucket('events', 1)
    entry.batch.push(event, () => this.build(entry.accountId, entry, includeOlder))
  }

  private publishNow(entry: Entry, includeOlder = true): void {
    if (entry.disposed) return
    const b: Binding = entry.session?.binding ?? { accountId: entry.accountId, conversationId: 'main', epoch: 0 }
    const marker: ChatEvent = { ...b, seq: 0, event: 'connection.changed', state: entry.session?.connection ?? 'connecting' }
    entry.batch.push(marker, () => this.build(entry.accountId, entry, includeOlder))
  }

  private localEvent(entry: Entry, payload: Payload): ChatEvent {
    const s = entry.session!
    if (entry.transport.local) return entry.transport.local(s.binding, payload)
    return { ...payload, ...s.binding, seq: s.seq + 1 } as ChatEvent
  }

  private async bindSession(entry: Entry, saved?: ReturnType<ChatSession['checkpoint']>): Promise<ChatSession> {
    for (let i = 0; i < 3; i++) {
      const targetConv = entry.conversationId ?? 'main'
      const nb =
        entry.transport.bindConversation && targetConv !== 'main'
          ? await entry.transport.bindConversation(entry.accountId, targetConv)
          : await entry.transport.bind(entry.accountId)
      const actual: { userId: string; conversationId: string; displayName?: string } =
        targetConv === 'main'
          ? { userId: nb.userId, conversationId: nb.conversationId }
          : { userId: nb.userId, conversationId: 'main' }
      if (typeof (nb as { displayName?: unknown }).displayName === 'string' && (nb as { displayName?: string }).displayName!.trim()) {
        actual.displayName = (nb as { displayName?: string }).displayName!.trim().slice(0, 120)
      }
      if (entry.channel === 'lightweight') {
        const stored = this.opts.identityStore?.get(entry.accountId) ?? null
        if (stored && (stored.userId !== actual.userId || stored.conversationId !== actual.conversationId)) {
          entry.identityStatus = 'mismatch'
          entry.identityPending = actual
          try {
            entry.transport.removeAccount?.(entry.accountId)
          } catch {}
          throw new Error('IDENTITY_MISMATCH')
        }
        if (!stored && this.opts.requireIdentityConfirm) {
          entry.identityStatus = 'pending'
          entry.identityPending = actual
        } else {
          if (!stored) this.opts.identityStore?.set(entry.accountId, actual)
          entry.identityStatus = 'confirmed'
          entry.identityPending = undefined
        }
      }
      // #4：核对真实登录身份与主会话；变化时隔离旧数据并拒绝继续使用
      if (saved?.userId && nb.userId !== saved.userId) {
        try {
          entry.transport.removeAccount?.(entry.accountId)
        } catch {}
        throw new Error('IDENTITY_MISMATCH')
      }
      if (saved?.conversationId && nb.conversationId !== saved.conversationId) {
        try {
          entry.transport.removeAccount?.(entry.accountId)
        } catch {}
        throw new Error('CONVERSATION_CHANGED')
      }
      const session = new ChatSession(nb, saved)
      if (session.binding.epoch === nb.epoch) return session
    }
    throw new Error('BIND_EPOCH_MISMATCH')
  }

  /** 首次身份确认界面的 Muse 显示名异步补齐（不阻塞连接/历史） */
  private async fillIdentityDisplayName(entry: Entry): Promise<void> {
    try {
      const name = await entry.transport.fetchDisplayName?.(entry.accountId)
      if (!name || entry.disposed || !entry.identityPending || entry.identityPending.displayName) return
      entry.identityPending = { ...entry.identityPending, displayName: name }
      this.publishNow(entry)
    } catch {}
  }

  private attach(entry: Entry, session: ChatSession): void {
    entry.stop?.()
    entry.stop = entry.transport.subscribe(session.binding, (ev) => {
      if (entry.disposed || entry.session !== session) return
      if (ev.epoch !== session.binding.epoch) return
      session.apply(ev)
      this.publishEvent(entry, ev)
      // #7：后台任务（回复/工具/审批）完成后再次判断是否可以释放连接
      this.maybePause(entry)
    })
  }

  private async syncInternal(entry: Entry): Promise<void> {
    const s = entry.session
    if (!s) return
    const t0 = Date.now()
    try {
      // 暂停（切 Web）/恢复时带旧锚点增量核对；若最新窗口已不含旧锚点（例如聊天被重置或
      // 期间新增超过一页），reconcile 会只把 sync 标为 full 并返回。此时必须自动补一次
      // 无锚点整窗读取，否则切回轻量会一直停留在暂停前的旧记录。
      for (let attempt = 0; attempt < 2; attempt++) {
        const query: HistoryQuery = s.historyQuery()
        const history = await entry.transport.readHistory(s.binding, query)
        // 无锚点的整窗核对后，之前向上翻的旧页可能与新窗口脱节，丢弃旧页
        if (query.anchor == null) {
          entry.older = []
          entry.hasMoreHistory = true
        }
        const e = this.localEvent(entry, { event: 'history.synced', history })
        s.apply(e)
        entry.error = null
        this.log(entry.accountId, 'sync', Date.now() - t0)
        this.publishEvent(entry, e)
        if (query.anchor == null || s.historyQuery().anchor != null) break
      }
      this.maybePause(entry)
    } catch (err) {
      entry.error = `历史同步失败：${errText(err)}`
      this.log(entry.accountId, 'sync-error')
    }
  }

  private async resume(entry: Entry): Promise<void> {
    try {
      if (!entry.session) {
        const session = await this.bindSession(entry)
        entry.session = session
        entry.binding = { ...session.binding }
        entry.error = null
        this.attach(entry, session)
        // 连接一就绪就先推可用快照（界面立刻打开），历史同步随后补齐
        this.publishNow(entry)
        if (entry.identityStatus === 'pending' && !entry.identityPending?.displayName) void this.fillIdentityDisplayName(entry)
        await this.syncInternal(entry)
        return
      }
      if (!entry.stop) {
        // 暂停过的列：重新绑定递增代次，先按上次锚点核对历史
        const session = await this.bindSession(entry, entry.session.checkpoint())
        entry.session = session
        entry.binding = { ...session.binding }
        entry.error = null
        this.attach(entry, session)
        this.publishNow(entry)
        if (entry.identityStatus === 'pending' && !entry.identityPending?.displayName) void this.fillIdentityDisplayName(entry)
        await this.syncInternal(entry)
      }
    } catch (err) {
      const msg = errText(err)
      entry.stop?.()
      if (msg.startsWith('IDENTITY_UNAVAILABLE')) {
        // 网络/网关超时：不当作身份变化，不清身份基线与会话缓存
        entry.error = '无法核对登录身份（网络或网关暂不可用）：请点击「加载」重试。'
        this.log(entry.accountId, 'identity-unavailable')
      } else if (
        msg.startsWith('IDENTITY_MISMATCH') ||
        msg.startsWith('CONVERSATION_CHANGED') ||
        msg.startsWith('LOGIN_REQUIRED') ||
        msg.startsWith('IDENTITY_')
      ) {
        // #4：身份不明/变化时隔离旧会话数据，提示用户核对，不把旧数据带入新身份
        entry.stop = undefined
        entry.session = undefined
        entry.binding = undefined
        entry.older = []
        entry.hasMoreHistory = true
        entry.error =
          msg.startsWith('IDENTITY_MISMATCH')
            ? '当前登录身份与原绑定不一致（IDENTITY_MISMATCH）：已暂停发送并隔离旧会话，请核对账号登录后重试。'
            : msg.startsWith('CONVERSATION_CHANGED')
              ? '主会话标识已变化（CONVERSATION_CHANGED）：已暂停发送并隔离旧会话，请核对后重试。'
              : msg.startsWith('LOGIN_REQUIRED')
                ? '登录已失效（LOGIN_REQUIRED）：请重新登录后再使用。'
                : '无法核对当前登录身份（IDENTITY_UNKNOWN）：已暂停发送，请重新登录或稍后重试。'
        this.log(entry.accountId, 'identity-blocked')
      } else if (msg.startsWith('GATEWAY_RV_CHALLENGE_UNSUPPORTED')) {
        entry.error = '云端会话要求恢复挑战（RV challenge），当前网关暂不支持；请在官方网页处理或联系支持。'
      } else if (/^GATEWAY_(WS_ERROR|WS_CLOSED|WS_OPEN_TIMEOUT|UNREACHABLE|NOT_CONNECTED)/.test(msg)) {
        entry.error = `网关连接失败（${msg}）：可能是网络或代理问题，请点击「加载」重试。`
      } else if (msg.startsWith('GATEWAY_NO_VM') || msg.startsWith('GATEWAY_NO_TOKEN')) {
        entry.error = `无法获取云端会话地址（${msg}）：请点击「加载」重试。`
      } else {
        entry.error = `连接失败：${msg}`
      }
    }
  }

  private hasInflight(s: ChatSession): boolean {
    return (
      s.active.length > 0 ||
      s.messages.some((m) => !m.ended) ||
      s.sends.some((x) => x.phase === 'observed' || x.phase === 'submitted')
    )
  }

  /** #7：仅在不可见且无在途任务时释放订阅/连接；后台活动结束后会再次调用。 */
  private maybePause(entry: Entry): void {
    const s = entry.session
    if (!s || !entry.stop) return
    if (entry.visible) return
    if (this.hasInflight(s)) return
    entry.stop()
    entry.stop = undefined
    this.log(entry.accountId, 'paused')
  }

  private pause(entry: Entry): void {
    this.maybePause(entry)
  }

  setVisible(accountId: string, visible: boolean): Promise<ChatSnapshot> {
    // 从未连接过的不可见列（不在当前组 / 滚出视口）不建立会话
    if (!visible && !this.entries.has(accountId)) return Promise.resolve(this.snapshot(accountId))
    const entry = this.ensureEntry(accountId)
    if (!entry) return Promise.resolve(this.snapshot(accountId))
    return this.enqueue(entry, async () => {
      entry.visible = visible
      if (visible) await this.resume(entry)
      else this.pause(entry)
      this.publishNow(entry)
      return this.build(accountId, entry)
    })
  }

  addAttachment(
    accountId: string,
    input: PendingAttachmentInput
  ): Promise<{ ok: boolean; error?: string; snapshot: ChatSnapshot }> {
    const entry = this.ensureEntry(accountId)
    if (!entry) return Promise.resolve({ ok: false, error: '网关尚不可用', snapshot: this.snapshot(accountId) })
    return this.enqueue(entry, async () => {
      const fail = (error: string) => ({ ok: false, error, snapshot: this.build(accountId, entry) })
      if (entry.attachments.size >= ATTACHMENT_LIMITS.maxFiles) return fail(`最多一次附加 ${ATTACHMENT_LIMITS.maxFiles} 个文件`)
      const name = String(input?.name ?? '').trim().slice(0, 200) || '附件'
      const mime = String(input?.mime ?? '').trim().slice(0, 120) || 'application/octet-stream'
      let size = Number(input?.size) || 0
      const data = typeof input?.dataBase64 === 'string' ? input.dataBase64 : ''
      const filePath = typeof input?.filePath === 'string' ? input.filePath : ''
      if (!data && !filePath) return fail('附件内容为空')
      if (filePath) {
        try {
          const st = statSync(filePath)
          if (!st.isFile()) return fail('附件不是普通文件')
          size = st.size
        } catch {
          return fail('附件文件不可读取')
        }
      } else if (!size) size = Math.floor((data.length * 3) / 4)
      if (size > ATTACHMENT_LIMITS.maxSingleBytes) {
        return fail(`单个附件上限 ${Math.round(ATTACHMENT_LIMITS.maxSingleBytes / 1024 / 1024)}MB`)
      }
      let total = size
      for (const a of entry.attachments.values()) total += a.info.size
      if (total > ATTACHMENT_LIMITS.maxTotalBytes) {
        return fail(`待发送附件总大小上限 ${Math.round(ATTACHMENT_LIMITS.maxTotalBytes / 1024 / 1024)}MB`)
      }
      const id = crypto.randomUUID()
      entry.attachments.set(id, {
        info: { id, name, mime, size },
        input: filePath ? { name, mime, size, filePath } : { name, mime, size, dataBase64: data }
      })
      this.publishNow(entry)
      return { ok: true, snapshot: this.build(accountId, entry) }
    })
  }

  removeAttachment(accountId: string, id: string): Promise<ChatSnapshot> {
    const entry = this.entries.get(accountId)
    if (!entry) return Promise.resolve(this.snapshot(accountId))
    return this.enqueue(entry, async () => {
      entry.attachments.delete(id)
      this.publishNow(entry)
      return this.build(accountId, entry)
    })
  }

  send(accountId: string, text: string, resendOf?: string): Promise<{ ok: boolean; error?: string; snapshot: ChatSnapshot }> {
    const entry = this.ensureEntry(accountId)
    if (!entry) return Promise.resolve({ ok: false, error: '网关尚不可用', snapshot: this.snapshot(accountId) })
    return this.enqueue(entry, async () => {
      const fail = (error: string) => ({ ok: false, error, snapshot: this.build(accountId, entry) })
      if (!entry.session || !entry.stop) await this.resume(entry)
      if (entry.channel === 'lightweight' && entry.identityStatus === 'pending') {
        return fail('请先核对并确认当前登录身份绑定后再发送')
      }
      const s = entry.session
      if (!s) return fail(entry.error ?? '通道尚未就绪')
      const normalized = text.replace(/\r\n/g, '\n')
      const pending = [...entry.attachments.values()]
      if (!normalized.trim() && pending.length === 0) return fail('消息不能为空')
      if (normalized.length > 8000) return fail('消息过长（上限 8000 字）')
      const attachmentMeta = pending.map((a): AttachmentInfo => {
        const m = a.info.mime.toLowerCase()
        const kind: AttachmentInfo['kind'] = m.startsWith('image/') ? 'image' : m ? 'file' : 'unknown'
        return { kind, title: a.info.name, ...(a.info.mime ? { mime: a.info.mime } : {}), ...(a.info.size ? { sizeBytes: a.info.size } : {}) }
      })
      if (resendOf) {
        const old = s.sends.find((x) => x.sendId === resendOf)
        if (old?.attachments?.length && pending.length === 0) return fail('原消息含附件，附件已失效；请重新添加附件后再发送')
      }
      let send: Send
      try {
        if (resendOf) {
          const old = s.sends.find((x) => x.sendId === resendOf)
          if (!old) return fail('找不到原来的发送记录')
          if (old.phase !== 'failed-before-submit') {
            return fail('原消息可能已送达，手动重发可能重复。请先核对历史或打开网页确认。')
          }
          if (normalized !== old.text) return fail('重发内容需与原内容一致；要改内容请直接发送新消息')
          send = s.retry(resendOf)
        } else {
          send = s.observe(normalized, undefined, attachmentMeta)
        }
      } catch (err) {
        return fail(errText(err))
      }
      this.publishNow(entry)
      const t0 = Date.now()
      try {
        await entry.transport.send(s.binding, send, pending.map((a) => a.input))
        if (entry.attachments.size) entry.attachments.clear()
        this.log(accountId, 'send', Date.now() - t0)
        this.publishNow(entry)
        this.maybePause(entry)
      } catch (err) {
        const cur = s.sends.find((x) => x.sendId === send.sendId)
        if (cur && cur.phase === 'observed') cur.phase = 'failed-before-submit'
        else if (cur && cur.phase === 'submitted') cur.phase = 'unknown'
        entry.error = `发送失败：${errText(err)}`
        this.log(accountId, 'send-error', Date.now() - t0)
        this.publishNow(entry)
        this.maybePause(entry)
        return fail(entry.error)
      }
      return { ok: true, snapshot: this.build(accountId, entry) }
    })
  }

  cancel(accountId: string): Promise<{ ok: boolean; error?: string; snapshot: ChatSnapshot }> {
    const entry = this.entries.get(accountId)
    if (!entry?.session) return Promise.resolve({ ok: false, error: '当前没有可停止的会话', snapshot: this.snapshot(accountId) })
    return this.enqueue(entry, async () => {
      const s = entry.session!
      if (!entry.transport.cancel) {
        return { ok: false, error: '当前通道不支持停止生成', snapshot: this.build(accountId, entry) }
      }
      try {
        const cancelled = await entry.transport.cancel(s.binding)
        this.log(accountId, 'cancel')
        if (!cancelled) return { ok: false, error: '当前没有正在生成的回复', snapshot: this.build(accountId, entry) }
        entry.error = null
      } catch (err) {
        entry.error = `停止生成失败：${errText(err)}`
      }
      this.publishNow(entry)
      this.maybePause(entry)
      return { ok: !entry.error, ...(entry.error ? { error: entry.error } : {}), snapshot: this.build(accountId, entry) }
    })
  }

  verify(accountId: string, sendId: string): Promise<ChatSnapshot> {
    const entry = this.entries.get(accountId)
    if (!entry?.session) return Promise.resolve(this.snapshot(accountId))
    return this.enqueue(entry, async () => {
      const s = entry.session!
      try {
        const messageId = await entry.transport.verify(s.binding, sendId)
        if (messageId) {
          const e = this.localEvent(entry, { event: 'send.verified', sendId, messageId })
          s.apply(e)
          this.publishEvent(entry, e)
          entry.error = null
        } else {
          entry.error = '历史里还没有这条消息的可靠回执，结果仍不确定'
        }
      } catch (err) {
        entry.error = `核对失败：${errText(err)}`
      }
      this.log(accountId, 'verify')
      await this.syncInternal(entry)
      this.publishNow(entry)
      this.maybePause(entry)
      return this.build(accountId, entry)
    })
  }

  /** 强制重新连接（重绑会话）：用于登录完成、连接失败后点击「加载」等场景；并发调用合并 */
  retry(accountId: string): Promise<ChatSnapshot> {
    const entry = this.ensureEntry(accountId)
    if (!entry) return Promise.resolve(this.snapshot(accountId))
    if (entry.retryInFlight) return entry.retryInFlight
    const job = this.enqueue(entry, async () => {
      entry.stop?.()
      entry.stop = undefined
      entry.session = undefined
      entry.binding = undefined
      entry.older = []
      entry.hasMoreHistory = true
      entry.error = null
      try {
        entry.transport.releaseAccount?.(entry.accountId)
      } catch {}
      if (entry.visible) await this.resume(entry)
      this.publishNow(entry)
      return this.build(accountId, entry)
    })
    entry.retryInFlight = job
    const clear = (): void => {
      if (entry.retryInFlight === job) entry.retryInFlight = undefined
    }
    job.then(clear, clear)
    return job
  }

  sync(accountId: string): Promise<ChatSnapshot> {
    const entry = this.entries.get(accountId)
    if (!entry?.session) return Promise.resolve(this.snapshot(accountId))
    return this.enqueue(entry, async () => {
      if (!entry.stop) await this.resume(entry)
      else await this.syncInternal(entry)
      this.publishNow(entry)
      this.maybePause(entry)
      return this.build(accountId, entry)
    })
  }

  /** 跨账号搜索已连接列的消息（当前实时窗口 + 已加载的更早分页；纯内存） */
  search(query: string, limit = 50): ChatSearchHit[] {
    const q = query.trim().toLowerCase()
    if (!q) return []
    const hits: ChatSearchHit[] = []
    for (const entry of this.entries.values()) {
      const s = entry.session
      if (!s || entry.disposed) continue
      const seen = new Set<string>()
      const scan = (m: Message): void => {
        if (seen.has(m.messageId) || m.role === 'subtask') return
        seen.add(m.messageId)
        const idx = m.text.toLowerCase().indexOf(q)
        if (idx < 0) return
        const start = Math.max(0, idx - 40)
        hits.push({
          accountId: entry.accountId,
          messageId: m.messageId,
          role: m.role,
          at: m.at,
          text: m.text,
          snippet: (start > 0 ? '…' : '') + m.text.slice(start, idx + q.length + 60) + (idx + q.length + 60 < m.text.length ? '…' : '')
        })
      }
      for (const m of s.messages) scan(m)
      for (const m of entry.older) scan(m)
    }
    hits.sort((a, b) => b.at - a.at)
    return hits.slice(0, Math.max(1, Math.min(200, limit)))
  }

  /** 向上按需加载更早历史（每次一页，去重后并入 older） */
  loadOlder(accountId: string): Promise<ChatSnapshot> {
    const entry = this.entries.get(accountId)
    if (!entry?.session) return Promise.resolve(this.snapshot(accountId))
    return this.enqueue(entry, async () => {
      const s = entry.session!
      if (!entry.hasMoreHistory) return this.build(accountId, entry)
      // #6：更早分页缓存达到上限后停止继续向后加载，避免同一页反复加载
      if (entry.older.length >= MAX_OLDER) {
        entry.hasMoreHistory = false
        this.publishNow(entry)
        return this.build(accountId, entry)
      }
      const oldest = entry.older[0]?.messageId ?? s.messages[0]?.messageId
      if (!oldest) {
        entry.hasMoreHistory = false
        this.publishNow(entry)
        return this.build(accountId, entry)
      }
      try {
        const page = await entry.transport.readHistory(s.binding, { before: oldest })
        const known = new Set([...entry.older, ...s.messages].map((m) => m.messageId))
        const fresh = page.messages.filter((m) => !known.has(m.messageId))
        entry.older = [...fresh, ...entry.older]
        if (entry.older.length >= MAX_OLDER) {
          // #6：更早分页缓存条数上限，保留最靠近当前窗口的 300 条并停止继续加载
          entry.older = entry.older.slice(-MAX_OLDER)
          entry.hasMoreHistory = false
        } else {
          entry.hasMoreHistory = page.messages.length >= 30
        }
        entry.error = null
        this.log(accountId, 'older')
      } catch (err) {
        entry.error = `加载更早消息失败：${errText(err)}`
      }
      this.publishNow(entry)
      return this.build(accountId, entry)
    })
  }

  /** 读取生成物资源文件（只读）：主进程用当前会话连接从网关取回字节。 */
  async readResource(
    accountId: string,
    resourceId: string,
    opts: { maxBytes?: number } = {}
  ): Promise<{ bytes: Uint8Array; mime: string; name: string; size: number }> {
    const entry = this.entries.get(accountId)
    if (!entry || entry.disposed || !entry.session) throw new Error('NOT_CONNECTED')
    if (!entry.transport.fetchResource) throw new Error('RESOURCE_UNSUPPORTED')
    return entry.transport.fetchResource(entry.session.binding, resourceId, opts)
  }

  private async refreshSessionsInternal(entry: Entry): Promise<void> {
    const s = entry.session
    if (!s || !entry.transport.listSessions) return
    try {
      const list = await entry.transport.listSessions(s.binding)
      entry.sessions = list
    } catch {
      this.log(entry.accountId, 'sessions-error')
    }
  }

  /** 管理旁聊：重命名 / 置顶 / 取消置顶 / 归档 / 取消归档 / 删除 */
  sessionAction(
    accountId: string,
    action: string,
    sessionId: string,
    title?: string
  ): Promise<{ ok: boolean; error?: string; snapshot: ChatSnapshot }> {
    const entry = this.ensureEntry(accountId)
    if (!entry) return Promise.resolve({ ok: false, error: '网关尚不可用', snapshot: this.snapshot(accountId) })
    return this.enqueue(entry, async () => {
      const fail = (error: string) => ({ ok: false, error, snapshot: this.build(accountId, entry) })
      if (!entry.session || !entry.stop) await this.resume(entry)
      const s = entry.session
      if (!s) return fail(entry.error ?? '通道尚未就绪')
      if (!entry.transport.manageSession) return fail('当前通道不支持管理旁聊')
      const act = String(action ?? '')
      const allowed = ['rename', 'pin', 'unpin', 'archive', 'unarchive', 'delete'] as const
      if (!(allowed as readonly string[]).includes(act)) return fail('不支持的会话操作')
      const sid = String(sessionId ?? '').trim()
      if (!sid) return fail('会话标识无效')
      if (act === 'rename' && !String(title ?? '').trim()) return fail('名称不能为空')
      const beforeInfo = entry.sessions?.find((x) => x.sessionId === sid)
      const info = beforeInfo
      if (info?.isPrimary && (act === 'delete' || act === 'archive' || act === 'rename')) {
        return fail(act === 'rename' ? '主聊天名称不可修改' : '不能归档或删除主聊天')
      }
      const currentConv = s.binding.conversationId
      const currentSide = currentConv !== 'main'
      if (currentSide && currentConv === sid && (act === 'archive' || act === 'delete')) {
        const sw = await this.doSwitchSession(entry, 'main')
        if (!sw.ok) return fail(sw.error ?? '切换回主聊天失败')
      }
      try {
        const live = entry.session
        if (!live) return fail('会话已断开')
        await entry.transport.manageSession(
          live.binding,
          act as 'rename' | 'pin' | 'unpin' | 'archive' | 'unarchive' | 'delete',
          sid,
          typeof title === 'string' ? title : undefined
        )
      } catch (err) {
        return fail(`会话操作失败：${errText(err)}`)
      }
      await this.refreshSessionsInternal(entry)
      // 站点 sessions.list 默认不返回已归档会话：本地保留归档项以便本会话内「恢复/删除」
      if (act === 'archive' && beforeInfo && !(entry.sessions ?? []).some((x) => x.sessionId === sid)) {
        entry.sessions = [...(entry.sessions ?? []), { ...beforeInfo, archived: true }]
      }
      if (act === 'delete' && entry.sessions) {
        entry.sessions = entry.sessions.filter((x) => x.sessionId !== sid)
      }
      this.publishNow(entry)
      return { ok: true, snapshot: this.build(accountId, entry) }
    })
  }

  /** 拉取会话列表（主聊天 + 旁聊） */
  listSessions(accountId: string): Promise<ChatSnapshot> {
    const entry = this.entries.get(accountId)
    if (!entry || !entry.session) return Promise.resolve(this.snapshot(accountId))
    return this.enqueue(entry, async () => {
      await this.refreshSessionsInternal(entry)
      this.publishNow(entry)
      return this.build(accountId, entry)
    })
  }

  private async doSwitchSession(entry: Entry, rawConversationId: string): Promise<{ ok: boolean; error?: string }> {
    const target = rawConversationId === 'main' ? 'main' : rawConversationId.trim()
    if (!target || target.length > 160) return { ok: false, error: '会话标识无效' }
    const current = entry.session?.binding.conversationId ?? entry.conversationId ?? 'main'
    if (current === target) return { ok: true }
    const s = entry.session
    if (s) {
      // 只阻止本机正在进行的发送/未结束气泡；服务端后台工具/审批可切换回来后靠历史核对
      const hasOpenMessage = s.messages.some((m) => m.role !== 'user' && !m.ended)
      const hasPendingSend = s.sends.some((x) => x.phase === 'observed' || x.phase === 'submitted')
      if (hasOpenMessage || hasPendingSend) {
        return { ok: false, error: '当前会话有进行中回复或未确认发送，暂不能切换会话' }
      }
    }
    if (entry.attachments.size) return { ok: false, error: '请先发送或移除待发附件后再切换会话' }
    entry.stop?.()
    entry.stop = undefined
    entry.session = undefined
    entry.binding = undefined
    entry.older = []
    entry.hasMoreHistory = true
    entry.error = null
    entry.conversationId = target
    try {
      entry.transport.releaseAccount?.(entry.accountId)
    } catch {}
    if (entry.visible) await this.resume(entry)
    await this.refreshSessionsInternal(entry)
    this.publishNow(entry)
    return { ok: true }
  }

  /** 切换会话（主聊天 / 旁聊） */
  switchSession(
    accountId: string,
    conversationId: string
  ): Promise<{ ok: boolean; error?: string; snapshot: ChatSnapshot }> {
    const entry = this.ensureEntry(accountId)
    if (!entry) return Promise.resolve({ ok: false, error: '网关尚不可用', snapshot: this.snapshot(accountId) })
    return this.enqueue(entry, async () => {
      const r = await this.doSwitchSession(entry, String(conversationId ?? 'main'))
      return { ...r, snapshot: this.build(accountId, entry) }
    })
  }

  /** 新建旁聊会话并切换过去 */
  createSession(
    accountId: string,
    title?: string
  ): Promise<{ ok: boolean; error?: string; snapshot: ChatSnapshot }> {
    const entry = this.ensureEntry(accountId)
    if (!entry) return Promise.resolve({ ok: false, error: '网关尚不可用', snapshot: this.snapshot(accountId) })
    return this.enqueue(entry, async () => {
      const fail = (error: string) => ({ ok: false, error, snapshot: this.build(accountId, entry) })
      if (!entry.session || !entry.stop) await this.resume(entry)
      const s = entry.session
      if (!s) return fail(entry.error ?? '通道尚未就绪')
      if (!entry.transport.startSession) return fail('当前通道不支持新建旁聊')
      try {
        const sid = await entry.transport.startSession(s.binding, typeof title === 'string' ? title : undefined)
        const sw = await this.doSwitchSession(entry, sid)
        if (!sw.ok) return fail(sw.error ?? '切换到新会话失败')
        await this.refreshSessionsInternal(entry)
        this.publishNow(entry)
        return { ok: true, snapshot: this.build(accountId, entry) }
      } catch (err) {
        return fail(`新建旁聊失败：${errText(err)}`)
      }
    })
  }

  /** 标记当前会话已读（服务端 chat.mark_seen）；返回更新后的快照 */
  markSeen(accountId: string): Promise<ChatSnapshot> {
    const entry = this.entries.get(accountId)
    if (!entry || !entry.session) return Promise.resolve(this.snapshot(accountId))
    return this.enqueue(entry, async () => {
      const s = entry.session
      if (!s || !entry.transport.markSeen) return this.build(accountId, entry)
      try {
        const r = await entry.transport.markSeen(s.binding)
        if (r.ok) {
          const conv = s.binding.conversationId
          if (entry.sessions) {
            entry.sessions = entry.sessions.map((x) =>
              conv === 'main' ? (x.isPrimary ? { ...x, unreadCount: 0 } : x) : x.sessionId === conv ? { ...x, unreadCount: 0 } : x
            )
          }
          this.publishNow(entry)
        }
      } catch (err) {
        this.log(accountId, 'mark-seen-error')
        void err
      }
      return this.build(accountId, entry)
    })
  }

  /** 用户确认首次绑定（或身份变化后核对新身份）：持久化基线并恢复会话 */
  confirmIdentity(accountId: string): Promise<ChatSnapshot> {
    const entry = this.ensureEntry(accountId)
    if (!entry) return Promise.resolve(this.snapshot(accountId))
    return this.enqueue(entry, async () => {
      const pending = entry.identityPending
      if (!pending) {
        if (entry.identityStatus === 'confirmed') return this.build(accountId, entry)
        throw new Error('NO_PENDING_IDENTITY')
      }
      this.opts.identityStore?.set(accountId, pending)
      entry.identityStatus = 'confirmed'
      entry.identityPending = undefined
      entry.error = null
      if (!entry.session) await this.resume(entry)
      this.publishNow(entry)
      return this.build(accountId, entry)
    })
  }

  remove(accountId: string): void {
    const entry = this.entries.get(accountId)
    // 删除账号：清理已确认身份基线与通道状态（仅账号被删除时；切到 Web/休眠用 setVisible(false) 保留）
    this.opts.identityStore?.clear(accountId)
    if (!entry) {
      try {
        this.transportInstance?.transport.removeAccount?.(accountId)
      } catch {}
      return
    }
    entry.disposed = true
    entry.retryInFlight = undefined
    entry.attachments.clear()
    entry.stop?.()
    entry.stop = undefined
    entry.batch.close()
    this.entries.delete(accountId)
    entry.transport.removeAccount?.(accountId)
    this.log(accountId, 'remove')
    this.opts.onSnapshot(accountId, this.build(accountId, undefined))
  }

  private clearAll(): void {
    const removed = [...this.entries.keys()]
    for (const id of removed) {
      const entry = this.entries.get(id)!
      entry.disposed = true
      entry.attachments.clear()
      entry.stop?.()
      entry.stop = undefined
      entry.batch.close()
      this.entries.delete(id)
    }
    this.releaseTransport()
    for (const id of removed) this.opts.onSnapshot(id, this.build(id, undefined))
  }

  /** 主窗口关闭（macOS 进程仍驻留）时释放全部订阅/连接；保留会话与未知发送记录，窗口重开后按需重新绑定 */
  suspendAll(): void {
    for (const entry of this.entries.values()) {
      entry.visible = false
      entry.attachments.clear()
      try {
        entry.transport.releaseAccount?.(entry.accountId)
      } catch {}
      entry.stop?.()
      entry.stop = undefined
    }
  }

  /** 配置变化时清理已删除账号、切回网页的账号；关闭通道或换通道时清空重建 */
  prune(validAccountIds: Set<string>): void {
    const ch = this.opts.channel()
    if (ch === 'none') {
      this.clearAll()
      return
    }
    if (this.transportInstance && this.transportInstance.channel !== ch) {
      this.clearAll()
      return
    }
    for (const id of [...this.entries.keys()]) if (!validAccountIds.has(id)) this.remove(id)
  }

  dispose(): void {
    this.clearAll()
  }
}

function optsLog(opts: ChatManagerOptions, line: { accountId: string; kind: string; ms?: number }): void {
  opts.log?.(line)
}
