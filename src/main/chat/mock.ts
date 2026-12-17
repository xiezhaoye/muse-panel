import type { Binding, ChatEvent, ChatTransport, History, HistoryQuery, Payload, Send } from './model.ts'

// 测试专用。同一账号共用一条写队列，前一操作失败也要释放。
export class AccountQueue {
  private tails = new Map<string, Promise<void>>()

  run<T>(id: string, job: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(id) ?? Promise.resolve()).then(job)
    const tail = result.then(() => {}, () => {})
    this.tails.set(id, tail)
    void tail.then(() => {
      if (this.tails.get(id) === tail) this.tails.delete(id)
    })
    return result
  }
}

type Channel = {
  binding: Binding
  seq: number
  listeners: Set<(event: ChatEvent) => void>
  online: boolean
}
export class MockChatTransport implements ChatTransport {
  private queue = new AccountQueue()
  private channels = new Map<string, Channel>()
  private attempted = new Set<string>()
  private histories = new Map<string, History>()
  submissions = 0
  failure?: 'before' | 'disconnect' | 'timeout'

  bind(accountId: string, conversationId = 'main', previousEpoch = 0) {
    return this.queue.run(accountId, async () => {
      const old = this.channels.get(accountId)
      old?.listeners.clear()
      const epoch = Math.max(old?.binding.epoch ?? 0, previousEpoch) + 1
      const binding = { accountId, conversationId, epoch }
      this.channels.set(accountId, { binding, seq: 0, listeners: new Set(), online: true })
      return { ...binding, userId: 'mock-' + accountId }
    })
  }

  private channel(b: Binding) {
    const c = this.channels.get(b.accountId)
    if (!c || c.binding.epoch !== b.epoch || c.binding.conversationId !== b.conversationId)
      throw new Error('STALE_BINDING')
    return c
  }

  subscribe(b: Binding, receive: (e: ChatEvent) => void) {
    const { listeners } = this.channel(b)
    listeners.add(receive)
    return () => { listeners.delete(receive) }
  }

  inject(b: Binding, payload: Payload, seq?: number) {
    const c = this.channel(b)
    const e = { ...payload, ...c.binding, seq: seq ?? c.seq + 1 }
    c.seq = Math.max(c.seq, e.seq)
    if (payload.event === 'connection.changed' && e.seq === c.seq) c.online = payload.state === 'online'
    for (const fn of c.listeners) fn(e)
    return e
  }

  private key(b: Binding) {
    this.channel(b)
    return JSON.stringify([b.accountId, b.conversationId])
  }

  seed(b: Binding, history: History) {
    this.histories.set(this.key(b), structuredClone(history))
  }

  async readHistory(b: Binding, query: HistoryQuery): Promise<History> {
    const history = this.histories.get(this.key(b)) ?? { messages: [], active: [], endedTurns: [] }
    const rows = history.messages
    const end = query.before ? rows.findIndex(m => m.messageId === query.before) : rows.length
    if (end < 0) throw new Error('MISSING_CURSOR')
    const anchor = rows.findIndex(m => m.messageId === query.anchor)
    const start = Math.max(0, end - 30)
    return structuredClone({ ...history, anchor: query.anchor,
      messages: rows.slice(anchor >= 0 ? Math.min(start, anchor) : start, end) })
  }

  send(b: Binding, send: Send) {
    return this.queue.run(b.accountId, async () => {
      const channel = this.channel(b)
      const { sendId } = send
      const key = JSON.stringify([b.accountId, sendId])
      if (send.accountId !== b.accountId || send.conversationId !== b.conversationId ||
          send.epoch !== b.epoch || send.phase !== 'observed' || this.attempted.has(key)) throw new Error('INVALID_SEND')
      this.attempted.add(key)
      this.inject(b, { event: 'send.observed', sendId })
      if (!channel.online || this.failure === 'before') {
        this.inject(b, { event: 'send.failed', sendId })
        return sendId
      }
      this.submissions++
      this.inject(b, { event: 'send.submitted', sendId })
      if (this.failure === 'disconnect') this.inject(b, { event: 'connection.changed', state: 'offline' })
      if (this.failure) this.inject(b, { event: 'send.unknown', sendId })
      return sendId
    })
  }

  async verify(b: Binding, sendId: string) {
    const matches = this.histories.get(this.key(b))?.messages.filter(m => m.role === 'user' && m.sendId === sendId)
    return matches?.length === 1 ? matches[0].messageId : undefined
  }
}
