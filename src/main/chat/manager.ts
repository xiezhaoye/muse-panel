// 主进程轻量聊天会话管理器（P0-B）：
// 账号身份/代次/写锁、消息合并、历史核对、断线恢复与资源清理都在这里；
// 渲染层只通过受限 IPC 拿普通数据快照并提交文本。
// 日志默认只记脱敏标识、耗时与事件类型，不记录正文或凭据。
import type { Binding, ChatEvent, ChatTransport, HistoryQuery, Message, Payload, Send } from './model.ts'
import type { ChatSnapshot, LightChatChannel } from '../../shared/chat.ts'
import { unavailableSnapshot } from '../../shared/chat.ts'
import { batchSnapshots } from './batch.ts'
import { ChatSession } from './session.ts'
import { SimulatedChatTransport } from './simulated.ts'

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
  /**
   * 可选：注入通道实例。省略时 simulated 用内置模拟演练通道；
   * webpage（网页兼容通道）需要宿主传入（依赖 Electron，不在纯逻辑层导入）。
   */
  createTransport?: (channel: 'simulated' | 'webpage') => ChatTransport | null
}

interface Entry {
  accountId: string
  transport: ChatTransport
  channel: 'simulated' | 'webpage'
  binding?: Binding
  session?: ChatSession
  stop?: () => void
  visible: boolean
  error: string | null
  queue: Promise<unknown>
  batch: { push(event: ChatEvent, value: ChatSnapshot): void; close(): void }
  disposed: boolean
  /** 向上加载的更早消息（不参与实时合并） */
  older: Message[]
  hasMoreHistory: boolean
}

interface SnapshotBatch {
  push(event: ChatEvent, value: ChatSnapshot): void
  close(): void
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export class ChatManager {
  private entries = new Map<string, Entry>()
  private transportInstance: { channel: 'simulated' | 'webpage'; transport: ChatTransport } | null = null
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
      hasMoreHistory: true
    }
    const batch: SnapshotBatch = batchSnapshots<ChatSnapshot>(
      (snap) => {
        if (!entry.disposed) this.opts.onSnapshot(accountId, snap)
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

  private build(accountId: string, entry: Entry | undefined): ChatSnapshot {
    if (!entry || !entry.session) return unavailableSnapshot(accountId, this.reason(accountId))
    const s = entry.session
    const view = s.view()
    const turns: Record<string, string> = {}
    for (const m of s.messages) if (m.turnId && !(m.turnId in turns)) turns[m.turnId] = s.turnStatus(m.turnId)
    for (const w of s.active) if (!(w.turnId in turns)) turns[w.turnId] = s.turnStatus(w.turnId)
    const liveIds = new Set([...view.main.map((m) => m.messageId), ...view.subtasks.map((m) => m.messageId)])
    const older = entry.older.filter((m) => !liveIds.has(m.messageId))
    return {
      accountId,
      available: true,
      transport: entry.channel === 'simulated' ? 'simulated' : 'web-compat',
      simulated: entry.channel === 'simulated',
      ...(entry.channel === 'webpage'
        ? { warning: '网页兼容通道：后台加载该账号完整 Muse 网页（非轻量，占用额外内存），列隐藏且空闲时释放' }
        : {}),
      conversationId: s.binding.conversationId,
      epoch: s.binding.epoch,
      connection: s.connection,
      syncing: !!s.sync,
      error: entry.error ?? s.error ?? null,
      messages: view.main,
      subtasks: view.subtasks,
      older,
      hasMoreHistory: entry.hasMoreHistory,
      local: view.local,
      active: s.active.map((w) => ({ ...w })),
      sends: s.sends.map((x) => ({ ...x })),
      turns
    }
  }

  private reason(accountId: string): string {
    void accountId
    const ch = this.opts.channel()
    if (ch === 'none') {
      return '当前未启用轻量聊天试验通道：请在「设置 → 通用 → 试验通道」选择「模拟演练」或「网页兼容（后台网页）」，或打开完整网页。'
    }
    if (ch === 'webpage') return '网页兼容通道尚未连接，请重新切换到轻量聊天，或打开完整网页。'
    return '模拟通道尚未连接，请重新切换到轻量聊天，或打开完整网页。'
  }

  snapshot(accountId: string): ChatSnapshot {
    return this.build(accountId, this.entries.get(accountId))
  }

  private publishEvent(entry: Entry, event: ChatEvent): void {
    if (entry.disposed) return
    entry.batch.push(event, this.build(entry.accountId, entry))
  }

  private publishNow(entry: Entry): void {
    if (entry.disposed) return
    const b: Binding = entry.session?.binding ?? { accountId: entry.accountId, conversationId: 'main', epoch: 0 }
    const marker: ChatEvent = { ...b, seq: 0, event: 'connection.changed', state: entry.session?.connection ?? 'connecting' }
    entry.batch.push(marker, this.build(entry.accountId, entry))
  }

  private localEvent(entry: Entry, payload: Payload): ChatEvent {
    const s = entry.session!
    if (entry.transport.local) return entry.transport.local(s.binding, payload)
    return { ...payload, ...s.binding, seq: s.seq + 1 } as ChatEvent
  }

  private async bindSession(entry: Entry, saved?: ReturnType<ChatSession['checkpoint']>): Promise<ChatSession> {
    for (let i = 0; i < 3; i++) {
      const nb = await entry.transport.bind(entry.accountId)
      const session = new ChatSession(nb, saved)
      if (session.binding.epoch === nb.epoch) return session
    }
    throw new Error('BIND_EPOCH_MISMATCH')
  }

  private attach(entry: Entry, session: ChatSession): void {
    entry.stop?.()
    entry.stop = entry.transport.subscribe(session.binding, (ev) => {
      if (entry.disposed || entry.session !== session) return
      if (ev.epoch !== session.binding.epoch) return
      session.apply(ev)
      this.publishEvent(entry, ev)
    })
  }

  private async syncInternal(entry: Entry): Promise<void> {
    const s = entry.session
    if (!s) return
    const t0 = Date.now()
    try {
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
    } catch (err) {
      entry.error = `历史同步失败：${errText(err)}`
      this.log(entry.accountId, 'sync-error')
    }
  }

  private async resume(entry: Entry): Promise<void> {
    if (!entry.session) {
      const session = await this.bindSession(entry)
      entry.session = session
      entry.binding = { ...session.binding }
      this.attach(entry, session)
      await this.syncInternal(entry)
      return
    }
    if (!entry.stop) {
      // 暂停过的列：重新绑定递增代次，先按上次锚点核对历史
      const session = await this.bindSession(entry, entry.session.checkpoint())
      entry.session = session
      entry.binding = { ...session.binding }
      this.attach(entry, session)
      await this.syncInternal(entry)
    }
  }

  private pause(entry: Entry): void {
    const s = entry.session
    if (!s || !entry.stop) return
    const inflight =
      s.active.length > 0 ||
      s.messages.some((m) => !m.ended) ||
      s.sends.some((x) => x.phase === 'observed' || x.phase === 'submitted')
    // 有进行中的发送或回复时保留必要的接收状态
    if (inflight) return
    entry.stop()
    entry.stop = undefined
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

  send(accountId: string, text: string, resendOf?: string): Promise<{ ok: boolean; error?: string; snapshot: ChatSnapshot }> {
    const entry = this.ensureEntry(accountId)
    if (!entry) return Promise.resolve({ ok: false, error: '尚无可用轻量通信通道', snapshot: this.snapshot(accountId) })
    return this.enqueue(entry, async () => {
      const fail = (error: string) => ({ ok: false, error, snapshot: this.build(accountId, entry) })
      if (!entry.session || !entry.stop) await this.resume(entry)
      const s = entry.session
      if (!s) return fail('通道尚未就绪')
      const normalized = text.replace(/\r\n/g, '\n')
      if (!normalized.trim()) return fail('消息不能为空')
      if (normalized.length > 8000) return fail('消息过长（上限 8000 字）')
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
          send = s.observe(normalized)
        }
      } catch (err) {
        return fail(errText(err))
      }
      this.publishNow(entry)
      const t0 = Date.now()
      try {
        await entry.transport.send(s.binding, send)
        this.log(accountId, 'send', Date.now() - t0)
      } catch (err) {
        const cur = s.sends.find((x) => x.sendId === send.sendId)
        if (cur && cur.phase === 'observed') cur.phase = 'failed-before-submit'
        else if (cur && cur.phase === 'submitted') cur.phase = 'unknown'
        entry.error = `发送失败：${errText(err)}`
        this.log(accountId, 'send-error', Date.now() - t0)
        this.publishNow(entry)
        return fail(entry.error)
      }
      return { ok: true, snapshot: this.build(accountId, entry) }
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
      return this.build(accountId, entry)
    })
  }

  sync(accountId: string): Promise<ChatSnapshot> {
    const entry = this.entries.get(accountId)
    if (!entry?.session) return Promise.resolve(this.snapshot(accountId))
    return this.enqueue(entry, async () => {
      if (!entry.stop) await this.resume(entry)
      else await this.syncInternal(entry)
      this.publishNow(entry)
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
        entry.hasMoreHistory = page.messages.length >= 30
        entry.error = null
        this.log(accountId, 'older')
      } catch (err) {
        entry.error = `加载更早消息失败：${errText(err)}`
      }
      this.publishNow(entry)
      return this.build(accountId, entry)
    })
  }

  remove(accountId: string): void {
    const entry = this.entries.get(accountId)
    if (!entry) return
    entry.disposed = true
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
      entry.stop?.()
      entry.stop = undefined
      entry.batch.close()
      this.entries.delete(id)
    }
    this.releaseTransport()
    for (const id of removed) this.opts.onSnapshot(id, this.build(id, undefined))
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
