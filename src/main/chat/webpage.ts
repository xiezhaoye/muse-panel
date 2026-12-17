// 网页兼容通道：真实账号，但**不是轻量通道**——在后台加载该账号的一个完整 Muse 网页
// （隐藏 BrowserWindow，同一个登录分区 persist:muse-<id>），用 DOM 观察消息与流式变化。
// 用途：
//   1) 在还没有验证过独立轻量接口之前，提供可用的真实收发通道（列内明确标注「非轻量」）；
//   2) 作为真实账号端到端验收的对照通道。
// 已知限制（不得隐瞒）：依赖页面 DOM、占用一个账号网页的进程/内存、DOM 中没有
// 服务端事件序号与父子消息关系，回复结束靠页面「停止按钮消失 + 稳定窗口」判断；
// 空闲无监听时会关闭这个后台网页释放资源。
import { BrowserWindow } from 'electron'
import type { Binding, ChatEvent, ChatTransport, History, HistoryQuery, Message, Payload, Send } from './model.ts'

export interface WebpageChatTransportOptions {
  /** 默认 https://muse.ai/（主聊天） */
  homeUrl?: string
  pollMs?: number
  /** 提交后多久仍看不到匹配的用户消息就标为「投递结果未知」 */
  sendObserveTimeoutMs?: number
  /** 停止按钮消失且文本稳定多久后认为这条回复结束 */
  settleMs?: number
}

interface DomRow {
  id: string
  role: string
  turn?: string
  text: string
  presentation?: boolean
}
interface DomState {
  rows: DomRow[]
  busy: boolean
  hasComposer: boolean
  connected: boolean
  draft: string
  title: string
}

interface Rec {
  messageId: string
  role: 'user' | 'assistant'
  text: string
  revision: number
  ended: boolean
  turnId?: string
  at: number
  changedAt: number
  presentation?: boolean
  sendId?: string
}

interface PendingSend {
  text: string
  createdAt: number
  baseline: Set<string>
  claimedBy?: string
  unknown?: boolean
}

interface PageSession {
  accountId: string
  binding: Binding
  seq: number
  listeners: Set<(event: ChatEvent) => void>
  win: BrowserWindow | null
  pollTimer: ReturnType<typeof setInterval> | null
  polling: boolean
  online: boolean
  busy: boolean
  announced: boolean
  disposed: boolean
  recs: Map<string, Rec>
  endedTurns: Set<string>
  pending: Map<string, PendingSend>
  verified: Map<string, string>
  clock: number
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function normalizeText(s: string | null | undefined): string {
  return (s ?? '').replace(/\r\n/g, '\n').trim()
}

/** 提交的文本与页面读到的文本是否同一条（原样相同，或首尾片段一致：防站点做轻微空白/规范化处理） */
function sameSendText(a: string, b: string): boolean {
  const x = normalizeText(a)
  const y = normalizeText(b)
  if (x === y) return true
  if (x.length < 20 || y.length < 20) return false
  return x.slice(0, 14) === y.slice(0, 14) && x.slice(-14) === y.slice(-14)
}

// 页面内提取脚本（只读 DOM，不读写任何凭据）
const EXTRACT_JS = `(() => {
  const clean = (s) => (s || '').replace(/\\r\\n/g, '\\n').trim()
  // 用户消息：优先取站点给读屏/搜索用的原文隐藏节点；否则取气泡里的正文 <p>，
  // 不要把气泡里的 sr-only「你：」前缀算进正文（新版消息没有隐藏原文节点）。
  const userText = (el) => {
    const sur = el.querySelector('[data-message-search-surrogate]')
    if (sur && (sur.textContent || '').trim()) return sur.textContent
    const bubble = el.querySelector('[class*="groupable-bubble"]')
    const p = (bubble || el).querySelector('p')
    if (p && (p.textContent || '').trim()) return p.textContent
    return (bubble || el).innerText
  }
  const assistantText = (el) => {
    const bubble = el.querySelector('[class*="groupable-bubble"]')
    return (bubble || el).innerText
  }
  const items = Array.from(document.querySelectorAll('[data-message-item="true"]'))
  const rows = items.slice(-40).map((el) => {
    const role = el.getAttribute('data-message-role')
    const id = el.getAttribute('data-message-id')
    const turn = el.getAttribute('data-message-turn-id') || undefined
    const text = role === 'user' ? userText(el) : assistantText(el)
    return {
      id,
      role,
      turn,
      text: clean(text),
      presentation: el.getAttribute('data-message-has-presentation') === 'true'
    }
  }).filter((r) => r.id && (r.role === 'user' || r.role === 'assistant'))
  const stop = !!document.querySelector('[data-hatch-composer-action="stop"], button[aria-label*="停止"], button[aria-label*="Stop"]')
  const generating = !!document.querySelector('[data-message-item="true"] [aria-busy="true"]')
  const ta = document.querySelector('[data-hatch-composer-chrome="true"] textarea, textarea[aria-label="消息"], textarea[placeholder="消息"], textarea')
  const panel = document.querySelector('[data-testid="hatch-status-panel-sliding-surface"]')
  let connected = false
  if (panel) {
    const leaves = Array.from(panel.querySelectorAll('*')).filter((e) => e.children.length === 0 && (e.textContent || '').trim())
    connected = leaves.some((e) => /^(已连接|Connected)$/.test((e.textContent || '').trim()))
  }
  return {
    rows,
    busy: stop || generating,
    hasComposer: !!ta,
    connected,
    draft: ta ? ta.value : '',
    title: document.title || ''
  }
})()`

// 页面内发送脚本：用原生 setter + input 事件填入文本框，确认发送按钮可用后点击一次。
// 只做一次点击，不做重试；返回阶段只作为初步信号，最终以历史读回为准。
const SEND_JS = `(async (text) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const ta = document.querySelector('[data-hatch-composer-chrome="true"] textarea, textarea[aria-label="消息"], textarea[placeholder="消息"], textarea')
  if (!ta) return { ok: false, stage: 'no-input' }
  if ((ta.value || '').trim()) return { ok: false, stage: 'has-draft' }
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
  ta.focus()
  set.call(ta, text)
  ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
  let btn = null
  for (let i = 0; i < 25; i++) {
    await sleep(100)
    const scope = ta.closest('[data-hatch-composer-chrome="true"]') || document
    btn = Array.from(scope.querySelectorAll('button')).find((b) => {
      const label = b.getAttribute('aria-label') || ''
      return /发送|Send/.test(label) && !b.disabled
    })
    if (btn) break
  }
  if (!btn) {
    try { set.call(ta, ''); ta.dispatchEvent(new Event('input', { bubbles: true })) } catch {}
    return { ok: false, stage: 'no-send-button' }
  }
  btn.click()
  return { ok: true, stage: 'clicked' }
})`

export class WebpageChatTransport implements ChatTransport {
  private sessions = new Map<string, PageSession>()
  private epochs = new Map<string, number>()
  private homeUrl: string
  private pollMs: number
  private sendObserveTimeoutMs: number
  private settleMs: number

  constructor(opts: WebpageChatTransportOptions = {}) {
    this.homeUrl = opts.homeUrl ?? 'https://muse.ai/'
    this.pollMs = opts.pollMs ?? 250
    this.sendObserveTimeoutMs = opts.sendObserveTimeoutMs ?? 25_000
    this.settleMs = opts.settleMs ?? 1200
  }

  private extract(win: BrowserWindow): Promise<DomState> {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return Promise.reject(new Error('WEBPAGE_CLOSED'))
    return win.webContents.executeJavaScript(EXTRACT_JS) as Promise<DomState>
  }

  private channel(b: Binding): PageSession {
    const ps = this.sessions.get(b.accountId)
    if (!ps || ps.disposed || ps.binding.epoch !== b.epoch || ps.binding.conversationId !== b.conversationId) {
      throw new Error('STALE_BINDING')
    }
    return ps
  }

  private emit(ps: PageSession, payload: Payload): void {
    const event = { ...payload, ...ps.binding, seq: ++ps.seq } as ChatEvent
    for (const fn of ps.listeners) fn(event)
  }

  private nextAt(ps: PageSession): number {
    ps.clock = Math.max(Date.now(), ps.clock + 1)
    return ps.clock
  }

  async bind(accountId: string): Promise<Binding & { userId: string }> {
    this.closeAccount(accountId)
    const epoch = (this.epochs.get(accountId) ?? 0) + 1
    this.epochs.set(accountId, epoch)
    const binding: Binding = { accountId, conversationId: 'main', epoch }
    const win = new BrowserWindow({
      show: false,
      width: 1100,
      height: 820,
      webPreferences: {
        partition: `persist:muse-${accountId}`,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false
      }
    })
    win.webContents.setAudioMuted(true)
    const ps: PageSession = {
      accountId,
      binding,
      seq: 0,
      listeners: new Set(),
      win,
      pollTimer: null,
      polling: false,
      online: false,
      busy: false,
      announced: false,
      disposed: false,
      recs: new Map(),
      endedTurns: new Set(),
      pending: new Map(),
      verified: new Map(),
      clock: 0
    }
    this.sessions.set(accountId, ps)
    win.on('closed', () => {
      if (ps.win === win) ps.win = null
    })
    try {
      await win.loadURL(this.homeUrl)
    } catch {
      this.destroySession(ps)
      throw new Error('WEBPAGE_LOAD_FAILED')
    }
    // 就绪：输入框存在 + 站点自报「已连接」（预热/水合完成）+ 消息列表稳定约 1 秒
    // （SSR 早期就有消息节点和输入框，但此时点击发送会被应用丢弃或回滚，必须等到已连接）
    const deadline = Date.now() + 40_000
    let state: DomState | null = null
    let lastRows = -1
    let stableSince = Date.now()
    let connectedSince: number | null = null
    while (Date.now() < deadline && !ps.disposed) {
      const probe = await this.extract(win).catch(() => null)
      if (probe) {
        state = probe
        if (probe.hasComposer && probe.connected) {
          connectedSince ??= Date.now()
          if (probe.rows.length !== lastRows) {
            lastRows = probe.rows.length
            stableSince = Date.now()
          }
          if (Date.now() - stableSince >= 900 && Date.now() - connectedSince >= 800) break
        }
      }
      await sleep(300)
    }
    if (!state?.hasComposer || !state.connected) {
      let pageText = ''
      try {
        pageText = String(await win.webContents.executeJavaScript("document.title + '|' + (document.body ? document.body.innerText : '').slice(0, 300)"))
      } catch {}
      this.destroySession(ps)
      if (/登录|Log in|Sign in|Sign up/.test(pageText)) throw new Error('WEBPAGE_LOGIN_REQUIRED')
      throw new Error('WEBPAGE_NOT_READY')
    }
    // 初始 DOM 作为基线（不广播历史事件；历史由 readHistory 同步）
    this.seedState(ps, state)
    ps.online = true
    return { ...binding, userId: `web:${accountId}` }
  }

  private seedState(ps: PageSession, state: DomState): void {
    const now = Date.now()
    for (const row of state.rows) {
      if (row.role !== 'user' && row.role !== 'assistant') continue
      const role = row.role as 'user' | 'assistant'
      ps.recs.set(row.id, {
        messageId: row.id,
        role,
        text: normalizeText(row.text),
        revision: 1,
        ended: true,
        turnId: row.turn,
        at: this.nextAt(ps),
        changedAt: now,
        presentation: row.presentation
      })
    }
    ps.busy = state.busy
  }

  subscribe(binding: Binding, receive: (event: ChatEvent) => void): () => void {
    const ps = this.channel(binding)
    ps.listeners.add(receive)
    if (!ps.announced && ps.online) {
      ps.announced = true
      receive({ ...ps.binding, seq: ++ps.seq, event: 'connection.changed', state: 'online' })
    }
    if (!ps.pollTimer) {
      ps.pollTimer = setInterval(() => void this.poll(ps), this.pollMs)
      void this.poll(ps)
    }
    return () => {
      ps.listeners.delete(receive)
      // 空闲且没有未认领的发送：关掉后台网页释放内存（再次显示时重新 bind）
      const unresolved = [...ps.pending.values()].some((p) => !p.claimedBy && !p.unknown)
      if (ps.listeners.size === 0 && !ps.disposed && !unresolved) {
        this.closeAccount(ps.accountId, ps)
      }
    }
  }

  local(binding: Binding, payload: Payload): ChatEvent {
    const ps = this.channel(binding)
    return { ...payload, ...ps.binding, seq: ++ps.seq } as ChatEvent
  }

  private async poll(ps: PageSession): Promise<void> {
    if (ps.polling || ps.disposed || !ps.win || ps.listeners.size === 0) return
    ps.polling = true
    try {
      const state = await this.extract(ps.win)
      this.applyState(ps, state)
    } catch {
      if (!ps.disposed && ps.online) {
        ps.online = false
        this.emit(ps, { event: 'stream.interrupted', code: 'WEBPAGE_POLL_FAILED' })
      }
    } finally {
      ps.polling = false
    }
  }

  private applyState(ps: PageSession, state: DomState): void {
    const now = Date.now()
    if (!ps.online) {
      ps.online = true
      ps.announced = true
      this.emit(ps, { event: 'connection.changed', state: 'online' })
    }
    const rows = state.rows.filter((r) => r.role === 'user' || r.role === 'assistant')
    const latestId = rows.at(-1)?.id
    for (const row of rows) {
      const role = row.role as 'user' | 'assistant'
      const text = normalizeText(row.text)
      const existing = ps.recs.get(row.id)
      if (!existing) {
        let sendId: string | undefined
        if (role === 'user') sendId = this.claimPending(ps, row.id, text)
        const rec: Rec = {
          messageId: row.id,
          role,
          text,
          revision: 1,
          ended: role === 'user',
          turnId: row.turn,
          at: this.nextAt(ps),
          changedAt: now,
          presentation: row.presentation,
          sendId
        }
        ps.recs.set(row.id, rec)
        this.emit(ps, {
          event: 'message.start',
          messageId: rec.messageId,
          revision: rec.revision,
          at: rec.at,
          role: rec.role,
          text: rec.text,
          ended: rec.ended,
          ...(rec.turnId ? { turnId: rec.turnId } : {}),
          ...(rec.sendId ? { sendId: rec.sendId } : {})
        })
        if (rec.sendId) {
          ps.verified.set(rec.sendId, rec.messageId)
          this.emit(ps, { event: 'send.verified', sendId: rec.sendId, messageId: rec.messageId })
        }
      } else if (existing.text !== text) {
        existing.text = text
        existing.revision++
        existing.changedAt = now
        if (row.turn) existing.turnId = row.turn
        this.emit(ps, {
          event: 'text.replace',
          messageId: existing.messageId,
          revision: existing.revision,
          ...(existing.turnId ? { turnId: existing.turnId } : {}),
          text
        })
      }
    }
    // 助手消息结束：后面出现了新消息，或已是最新且空闲稳定
    for (const row of rows) {
      const rec = ps.recs.get(row.id)
      if (!rec || rec.role !== 'assistant' || rec.ended) continue
      const isLatest = row.id === latestId
      if (!isLatest || (!state.busy && now - rec.changedAt >= this.settleMs)) {
        rec.ended = true
        rec.revision++
        this.emit(ps, {
          event: 'message.end',
          messageId: rec.messageId,
          revision: rec.revision,
          ...(rec.turnId ? { turnId: rec.turnId } : {})
        })
      }
    }
    // 轮次结束：最新一条是助手消息、空闲且已结束
    const lastRec = rows.length ? ps.recs.get(rows.at(-1)!.id) : undefined
    if (lastRec && lastRec.role === 'assistant' && lastRec.ended && !state.busy) {
      const turnId = lastRec.turnId ?? lastRec.messageId
      if (!ps.endedTurns.has(turnId)) {
        ps.endedTurns.add(turnId)
        this.emit(ps, { event: 'turn.end', turnId })
      }
    }
    // 工具/生成状态（来自停止按钮）
    if (state.busy !== ps.busy) {
      ps.busy = state.busy
      const turnId = lastRec?.turnId ?? lastRec?.messageId ?? 'web-current'
      this.emit(ps, { event: 'tool.changed', turnId, workId: 'web-generation', kind: 'tool', running: state.busy })
    }
    // 提交后迟迟没有匹配的用户消息：标为投递未知（绝不自动重发）
    for (const [sendId, p] of ps.pending) {
      if (p.claimedBy || p.unknown) continue
      if (now - p.createdAt >= this.sendObserveTimeoutMs) {
        p.unknown = true
        this.emit(ps, { event: 'send.unknown', sendId })
      }
    }
  }

  private claimPending(ps: PageSession, rowId: string, text: string): string | undefined {
    for (const [sendId, p] of ps.pending) {
      if (p.claimedBy || p.unknown) continue
      if (p.baseline.has(rowId)) continue
      if (!sameSendText(p.text, text)) continue
      p.claimedBy = rowId
      return sendId
    }
    return undefined
  }

  private markVerified(ps: PageSession, sendId: string, messageId: string): void {
    const p = ps.pending.get(sendId)
    if (p) p.claimedBy = messageId
    const rec = ps.recs.get(messageId)
    if (rec && !rec.sendId) rec.sendId = sendId
    if (ps.verified.get(sendId) === messageId) return
    ps.verified.set(sendId, messageId)
    this.emit(ps, { event: 'send.verified', sendId, messageId })
  }

  private claimExisting(ps: PageSession, sendId: string): void {
    const p = ps.pending.get(sendId)
    if (!p) return
    const hits = [...ps.recs.values()].filter(
      (r) => r.role === 'user' && !p.baseline.has(r.messageId) && sameSendText(p.text, r.text) && !r.sendId
    )
    if (hits.length === 1) this.markVerified(ps, sendId, hits[0].messageId)
  }

  private findSendForRow(ps: PageSession, messageId: string): string | undefined {
    const rec = ps.recs.get(messageId)
    if (rec?.sendId) return rec.sendId
    for (const [sendId, mid] of ps.verified) if (mid === messageId) return sendId
    for (const [sendId, p] of ps.pending) if (p.claimedBy === messageId) return sendId
    return undefined
  }

  async readHistory(binding: Binding, query: HistoryQuery): Promise<History> {
    const ps = this.channel(binding)
    if (!ps.win) throw new Error('WEBPAGE_CLOSED')
    const state = await this.extract(ps.win)
    const rows = state.rows.filter((r) => r.role === 'user' || r.role === 'assistant')
    const base = Date.now() - rows.length * 1000
    const messages: Message[] = rows.map((r, i) => {
      const rec = ps.recs.get(r.id)
      const sendId = this.findSendForRow(ps, r.id)
      return {
        messageId: r.id,
        revision: 1,
        at: base + i * 1000,
        role: r.role as 'user' | 'assistant',
        text: normalizeText(r.text),
        ended: true,
        ...(r.turn ? { turnId: r.turn } : {}),
        ...(sendId ? { sendId } : {}),
        ...(r.presentation ? { hasAttachment: true } : {})
      }
    })
    const anchor = 'anchor' in query ? query.anchor : undefined
    const end = 'before' in query && query.before ? messages.findIndex((m) => m.messageId === query.before) : messages.length
    if (end < 0) throw new Error('MISSING_CURSOR')
    const start = Math.max(0, end - 30)
    const anchorIdx = anchor ? messages.findIndex((m) => m.messageId === anchor) : -1
    const sliceStart = anchorIdx >= 0 ? Math.min(start, anchorIdx) : start
    const active = state.busy
      ? [{ turnId: messages.at(-1)?.turnId ?? 'web-current', workId: 'web-generation', kind: 'tool' as const }]
      : []
    return {
      anchor,
      messages: messages.slice(sliceStart, end),
      active,
      endedTurns: [...ps.endedTurns]
    }
  }

  async send(binding: Binding, send: Send): Promise<string> {
    const ps = this.channel(binding)
    if (!ps.win) throw new Error('WEBPAGE_CLOSED')
    const before = await this.extract(ps.win).catch(() => null)
    if (!before || !before.hasComposer) {
      this.emit(ps, { event: 'send.failed', sendId: send.sendId })
      throw new Error('WEBPAGE_NOT_READY')
    }
    if (normalizeText(before.draft)) {
      this.emit(ps, { event: 'send.failed', sendId: send.sendId })
      throw new Error('WEBPAGE_HAS_DRAFT')
    }
    if (before.busy) {
      this.emit(ps, { event: 'send.failed', sendId: send.sendId })
      throw new Error('WEBPAGE_BUSY')
    }
    const baseline = new Set(before.rows.filter((r) => r.role === 'user').map((r) => r.id))
    this.emit(ps, { event: 'send.observed', sendId: send.sendId })
    // 先登记 pending 再点击，避免轮询或即时观察漏认领
    ps.pending.set(send.sendId, { text: send.text, createdAt: Date.now(), baseline })
    const res = (await ps.win.webContents
      .executeJavaScript(`(${SEND_JS})(${JSON.stringify(send.text)})`)
      .catch(() => null)) as { ok: boolean; stage?: string } | null
    if (!res?.ok) {
      ps.pending.delete(send.sendId)
      this.emit(ps, { event: 'send.failed', sendId: send.sendId })
      throw new Error(`WEBPAGE_SEND_FAILED:${res?.stage ?? 'evaluate'}`)
    }
    this.emit(ps, { event: 'send.submitted', sendId: send.sendId })
    // 等页面里出现文本匹配的新用户消息（最多 15 秒）：
    // 看到即证明投递被页面观察到了；看不到则保留 pending，到期由轮询标「投递未知」
    const waitUntil = Date.now() + 15_000
    while (Date.now() < waitUntil && !ps.disposed && ps.win) {
      const st = await this.extract(ps.win).catch(() => null)
      if (!st) break
      this.applyState(ps, st)
      if (!ps.verified.has(send.sendId)) this.claimExisting(ps, send.sendId)
      if (ps.verified.has(send.sendId)) return send.sendId
      await sleep(250)
    }
    this.claimExisting(ps, send.sendId)
    return send.sendId
  }

  async verify(binding: Binding, sendId: string): Promise<string | undefined> {
    const ps = this.channel(binding)
    const known = ps.verified.get(sendId)
    if (known) return known
    if (!ps.win) return undefined
    const state = await this.extract(ps.win).catch(() => null)
    const p = ps.pending.get(sendId)
    if (!state || !p) return undefined
    const hits = state.rows.filter((r) => r.role === 'user' && !p.baseline.has(r.id) && sameSendText(p.text, r.text))
    if (hits.length !== 1) return undefined
    this.markVerified(ps, sendId, hits[0].id)
    return hits[0].id
  }

  private destroySession(ps: PageSession): void {
    if (ps.disposed) return
    ps.disposed = true
    if (ps.pollTimer) clearInterval(ps.pollTimer)
    ps.pollTimer = null
    ps.listeners.clear()
    const win = ps.win
    ps.win = null
    try {
      if (win && !win.isDestroyed()) win.destroy()
    } catch {}
  }

  private closeAccount(accountId: string, only?: PageSession): void {
    const ps = this.sessions.get(accountId)
    if (!ps || (only && ps !== only)) return
    this.destroySession(ps)
    this.sessions.delete(accountId)
  }

  removeAccount(accountId: string): void {
    this.closeAccount(accountId)
  }

  dispose(): void {
    for (const id of [...this.sessions.keys()]) this.closeAccount(id)
    this.sessions.clear()
  }
}
