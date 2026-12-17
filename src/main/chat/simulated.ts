// 模拟演练通道：纯本机内存里的假会话，不联网、不开窗口、不读写任何账号凭据。
// 仅在用户显式把某列切到「轻量聊天」且设置里开启「模拟演练通道」时由主进程会话管理器使用，
// 列内明确标注「模拟演练」。它不是真实轻量通信的证据，也不得用于验收真实收发。
import type { Binding, ChatEvent, ChatTransport, History, HistoryQuery, Message, Payload, Send, Work } from './model.ts'
import type { AttachmentInfo } from '../../shared/chat.ts'

// 1x1 透明 PNG（模拟演练的图片预览示例）
const DEMO_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
import { AccountQueue } from './queue.ts'

interface Channel {
  binding: Binding
  seq: number
  listeners: Set<(event: ChatEvent) => void>
  online: boolean
  active: Work[]
  endedTurns: string[]
  cancelledTurns: Set<string>
  lastTurn?: { turnId: string; replyId: string; workId: string; ended: boolean }
}

const MAX_HISTORY = 60
const WINDOW = 30

export class SimulatedChatTransport implements ChatTransport {
  readonly kind = 'simulated' as const
  private queue = new AccountQueue()
  private channels = new Map<string, Channel>()
  private histories = new Map<string, Message[]>()
  private attempted = new Set<string>()
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private turnSeq = 0
  private msgSeq = 0
  private clock = 0

  private tick(): number {
    this.clock = Math.max(Date.now(), this.clock + 1)
    return this.clock
  }

  private schedule(c: Channel, ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      const current = this.channels.get(c.binding.accountId)
      if (current !== c || current.binding.epoch !== c.binding.epoch) return
      try {
        fn()
      } catch {
        // 模拟通道里不应因界面卸载等原因抛出未处理异常
      }
    }, ms)
    this.timers.add(timer)
  }

  bind(accountId: string): Promise<Binding & { userId: string }> {
    return this.queue.run(accountId, async () => {
      const old = this.channels.get(accountId)
      old?.listeners.clear()
      const epoch = (old?.binding.epoch ?? 0) + 1
      const binding: Binding = { accountId, conversationId: 'main', epoch }
      this.channels.set(accountId, { binding, seq: 0, listeners: new Set(), online: true, active: [], endedTurns: [], cancelledTurns: new Set() })
      if (!this.histories.has(accountId)) {
        this.histories.set(accountId, [
          {
            messageId: `sim-${accountId}-seed`,
            revision: 1,
            at: this.tick(),
            role: 'assistant',
            text:
              `这是「${accountId}」的模拟演练会话（非真实账号数据）。\n` +
              '没有连接任何 Muse 账号，也不会向 muse.ai 发送消息。\n' +
              '真实消息会通过轻量通道直接发送。',
            ended: true
          }
        ])
      }
      return { ...binding, userId: `sim:${accountId}` }
    })
  }

  private channel(b: Binding): Channel {
    const c = this.channels.get(b.accountId)
    if (!c || c.binding.epoch !== b.epoch || c.binding.conversationId !== b.conversationId) throw new Error('STALE_BINDING')
    return c
  }

  subscribe(b: Binding, receive: (event: ChatEvent) => void): () => void {
    const c = this.channel(b)
    c.listeners.add(receive)
    if (c.seq === 0) {
      const e: ChatEvent = { ...c.binding, seq: ++c.seq, event: 'connection.changed', state: 'online' }
      for (const fn of c.listeners) fn(e)
    }
    return () => {
      c.listeners.delete(receive)
    }
  }

  local(b: Binding, payload: Payload): ChatEvent {
    const c = this.channel(b)
    return { ...payload, ...c.binding, seq: ++c.seq }
  }

  private emit(b: Binding, payload: Payload): void {
    const c = this.channel(b)
    const e: ChatEvent = { ...payload, ...c.binding, seq: ++c.seq }
    this.applyToHistory(c, payload)
    for (const fn of c.listeners) fn(e)
  }

  private applyToHistory(c: Channel, p: Payload): void {
    const rows = this.histories.get(c.binding.accountId) ?? []
    const find = (id: string): Message | undefined => rows.find(m => m.messageId === id)
    if (p.event === 'connection.changed') c.online = p.state === 'online'
    else if (p.event === 'message.start') {
      const row: Message = {
        messageId: p.messageId,
        revision: p.revision,
        at: p.at,
        role: p.role,
        text: p.text,
        ended: p.ended,
        turnId: p.turnId,
        parentId: p.parentId,
        executionId: p.executionId,
        userMessageId: p.userMessageId,
        sendId: p.sendId,
        hasAttachment: p.hasAttachment,
        attachments: p.attachments ? structuredClone(p.attachments) : undefined
      }
      const existing = find(row.messageId)
      if (existing) Object.assign(existing, row)
      else rows.push({ ...row })
    } else if (p.event === 'text.append' || p.event === 'text.replace' || p.event === 'message.end') {
      const m = find(p.messageId)
      if (m) {
        if (p.event === 'text.append') m.text += p.text
        else if (p.event === 'text.replace') m.text = p.text.startsWith(m.text) ? m.text + p.text.slice(m.text.length) : p.text
        else m.ended = true
        m.revision = p.revision
      }
    } else if (p.event === 'attachment.changed') {
      const m = find(p.messageId)
      if (m) {
        m.revision = p.revision
        m.hasAttachment = p.hasAttachment ?? m.hasAttachment
        if (p.attachments) m.attachments = structuredClone(p.attachments)
      }
    } else if (p.event === 'tool.changed') {
      c.active = c.active.filter(w => w.turnId !== p.turnId || w.workId !== p.workId)
      if (p.running) c.active.push({ turnId: p.turnId, workId: p.workId, kind: p.kind })
    } else if (p.event === 'approval.required') {
      c.active = c.active.filter(w => w.turnId !== p.turnId || w.workId !== p.workId)
      c.active.push({ turnId: p.turnId, workId: p.workId, kind: 'approval' })
    } else if (p.event === 'turn.end') {
      if (!c.endedTurns.includes(p.turnId)) c.endedTurns.push(p.turnId)
      c.endedTurns = c.endedTurns.slice(-30)
    }
    if (rows.length > MAX_HISTORY) rows.splice(0, rows.length - MAX_HISTORY)
    this.histories.set(c.binding.accountId, rows)
  }

  readHistory(b: Binding, query: HistoryQuery): Promise<History> {
    const c = this.channel(b)
    const rows = this.histories.get(b.accountId) ?? []
    const end = query.before ? rows.findIndex(m => m.messageId === query.before) : rows.length
    if (end < 0) return Promise.reject(new Error('MISSING_CURSOR'))
    const anchor = query.anchor ? rows.findIndex(m => m.messageId === query.anchor) : -1
    const start = Math.max(0, end - WINDOW)
    return Promise.resolve({
      anchor: query.anchor,
      messages: rows.slice(anchor >= 0 ? Math.min(start, anchor) : start, end).map(m => ({ ...m })),
      active: c.active.map(w => ({ ...w })),
      endedTurns: [...c.endedTurns]
    })
  }

  send(b: Binding, send: Send): Promise<string> {
    return this.queue.run(b.accountId, async () => {
      const c = this.channel(b)
      const key = `${b.accountId}:${send.sendId}`
      if (
        send.accountId !== b.accountId ||
        send.conversationId !== b.conversationId ||
        send.epoch !== b.epoch ||
        send.phase !== 'observed' ||
        this.attempted.has(key)
      ) {
        throw new Error('INVALID_SEND')
      }
      this.attempted.add(key)
      this.emit(b, { event: 'send.observed', sendId: send.sendId })
      this.emit(b, { event: 'send.submitted', sendId: send.sendId })

      const turnId = `t-sim-${++this.turnSeq}`
      const userId = `sim-u-${++this.msgSeq}`
      const replyId = `sim-a-${++this.msgSeq}`
      const now = this.tick()
      this.emit(b, {
        event: 'message.start',
        messageId: userId,
        revision: 1,
        at: now,
        role: 'user',
        text: send.text,
        ended: true,
        turnId,
        sendId: send.sendId,
        ...(send.attachments?.length ? { hasAttachment: true, attachments: send.attachments } : {})
      })
      this.emit(b, { event: 'send.verified', sendId: send.sendId, messageId: userId })

      const quote = send.text ? (send.text.length > 80 ? send.text.slice(0, 80) + '…' : send.text) : '（附件）'
      const chunks = [
        '（模拟演练回复，非真实模型输出）\n已收到你的消息：\n',
        quote,
        '\n\n这条回复只存在于本机模拟通道，没有发给 Muse。'
      ]
      const workId = `w-sim-${this.msgSeq}`
      c.lastTurn = { turnId, replyId, workId, ended: false }
      const demoAttachments: AttachmentInfo[] = []
      if (send.text.includes('选项')) {
        demoAttachments.push({
          kind: 'card',
          title: '请选择操作',
          options: [{ label: '方案甲' }, { label: '方案乙' }]
        })
      }
      if (send.text.includes('链接')) {
        demoAttachments.push({
          kind: 'card',
          title: '参考链接',
          subtitle: '模拟演练卡片示例',
          links: [{ label: '示例链接', url: 'https://example.com/demo', host: 'example.com' }],
          complex: true
        })
      }
      if (send.text.includes('演示资源')) {
        demoAttachments.push(
          {
            kind: 'markdown',
            title: '演练说明.md',
            mime: 'text/markdown',
            resourceId: 'res_demo_markdown_01'
          },
          {
            kind: 'image',
            title: '演练图.png',
            mime: 'image/png',
            sizeBytes: 68,
            resourceId: 'res_demo_image_01'
          }
        )
      }

      // 立即创建空的助手占位消息，让「生成中」状态在提交后就成立
      this.emit(b, {
        event: 'message.start',
        messageId: replyId,
        revision: 1,
        at: this.tick(),
        role: 'assistant',
        text: '',
        ended: false,
        turnId
      })
      this.schedule(c, 300, () => {
        if (c.cancelledTurns.has(turnId)) return
        this.emit(b, { event: 'tool.changed', turnId, workId, kind: 'tool', running: true })
        this.emit(b, { event: 'text.append', messageId: replyId, revision: 2, turnId, text: chunks[0] })
      })
      this.schedule(c, 550, () => {
        if (c.cancelledTurns.has(turnId)) return
        this.emit(b, { event: 'text.append', messageId: replyId, revision: 3, turnId, text: chunks[1] })
      })
      this.schedule(c, 800, () => {
        if (c.cancelledTurns.has(turnId)) return
        this.emit(b, { event: 'text.append', messageId: replyId, revision: 4, turnId, text: chunks[2] })
      })
      this.schedule(c, 1050, () => {
        if (c.cancelledTurns.has(turnId)) return
        if (c.lastTurn?.turnId === turnId) c.lastTurn.ended = true
        this.emit(b, { event: 'tool.changed', turnId, workId, kind: 'tool', running: false })
        if (demoAttachments.length) {
          this.emit(b, {
            event: 'attachment.changed',
            messageId: replyId,
            revision: 4,
            hasAttachment: true,
            attachments: demoAttachments
          })
        }
        if (send.text.includes('审批')) {
          this.emit(b, { event: 'approval.required', turnId, workId: `w-sim-ap-${this.msgSeq}` })
        }
        this.emit(b, { event: 'message.end', messageId: replyId, revision: 5, turnId })
        this.emit(b, { event: 'turn.end', turnId })
      })
      return send.sendId
    })
  }

  async cancel(b: Binding): Promise<boolean> {
    const c = this.channel(b)
    const t = c.lastTurn
    if (!t || t.ended) return false
    c.cancelledTurns.add(t.turnId)
    t.ended = true
    c.active = c.active.filter((w) => w.turnId !== t.turnId)
    this.emit(b, { event: 'tool.changed', turnId: t.turnId, workId: t.workId, kind: 'tool', running: false })
    const rows = this.histories.get(b.accountId) ?? []
    const m = rows.find((x) => x.messageId === t.replyId)
    if (m && !m.ended) {
      this.emit(b, { event: 'message.end', messageId: t.replyId, revision: m.revision + 1, turnId: t.turnId })
    }
    this.emit(b, { event: 'turn.end', turnId: t.turnId })
    return true
  }

  verify(b: Binding, sendId: string): Promise<string | undefined> {
    this.channel(b)
    const rows = this.histories.get(b.accountId) ?? []
    const matches = rows.filter(m => m.role === 'user' && m.sendId === sendId)
    return Promise.resolve(matches.length === 1 ? matches[0].messageId : undefined)
  }

  async fetchResource(
    binding: Binding,
    resourceId: string
  ): Promise<{ bytes: Uint8Array; mime: string; name: string; size: number }> {
    this.channel(binding)
    if (resourceId === 'res_demo_markdown_01') {
      const bytes = new TextEncoder().encode('# 演练说明\n\n这是模拟通道的 Markdown 预览示例。')
      return { bytes, mime: 'text/markdown', name: '演练说明.md', size: bytes.length }
    }
    if (resourceId === 'res_demo_image_01') {
      const bytes = new Uint8Array(Buffer.from(DEMO_PNG_BASE64, 'base64'))
      return { bytes, mime: 'image/png', name: '演练图.png', size: bytes.length }
    }
    throw new Error('RESOURCE_NOT_FOUND')
  }

  removeAccount(accountId: string): void {
    this.remove(accountId)
  }

  remove(accountId: string): void {
    const c = this.channels.get(accountId)
    if (c) c.listeners.clear()
    this.channels.delete(accountId)
    this.histories.delete(accountId)
    for (const key of [...this.attempted]) if (key.startsWith(accountId + ':')) this.attempted.delete(key)
  }

  dispose(): void {
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
    for (const c of this.channels.values()) c.listeners.clear()
    this.channels.clear()
    this.histories.clear()
    this.attempted.clear()
  }
}
