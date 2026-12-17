import type { Binding, ChatEvent, Connection, History, Message, Send, Target, Work } from './model.ts'

const LIMIT = 30
const SEND_LIMIT = 120
function matches(a: Target, b: Target) {
  return a.accountId === b.accountId && a.conversationId === b.conversationId
}

export function sendDecision(phase: Send['phase']) {
  return {
    actions: phase === 'unknown' ? ['核对历史', '打开网页'] :
      phase === 'failed-before-submit' ? ['重新发送'] : [],
    resendWarning: phase === 'unknown' ? '原消息可能已送达，手动重发可能重复。' : undefined,
    autoRetry: false
  }
}

// 只用明确关联。多条候选或相互矛盾的证据均保留为会话内容。
export function attribution(message: Message, messages: Message[], sends: Send[]) {
  const ids = new Set<string>()
  const seen = new Set<string>()
  let item: Message | undefined = message
  while (item && !seen.has(item.messageId)) {
    seen.add(item.messageId)
    if (item.role === 'user') ids.add(item.messageId)
    if (item.userMessageId) ids.add(item.userMessageId)
    if (item.sendId) {
      const sent = sends.find(s => s.sendId === item?.sendId)
      if (sent?.messageId) ids.add(sent.messageId)
    }
    for (const user of messages) {
      if (user.role !== 'user') continue
      if ((item.executionId && item.executionId === user.executionId) ||
          (item.sendId && item.sendId === user.sendId) ||
          (item.turnId && item.turnId === user.messageId)) ids.add(user.messageId)
    }
    const parent: string | undefined = item.parentId
    if (parent && sends.some(s => s.messageId === parent)) ids.add(parent)
    item = messages.find(m => m.messageId === parent)
  }
  return ids.size === 1 ? [...ids][0] : '归属未确定'
}

type Checkpoint = Binding & Omit<History, 'anchor'> & { sends: Send[] }
export class ChatSession {
  binding: Binding
  connection: Connection = 'connecting'
  messages: Message[] = []
  sends: Send[] = []
  active: Work[] = []
  endedTurns: string[] = []
  seq = 0
  sync: 'overlap' | 'full' | undefined = 'full'
  error?: string

  constructor(binding: Binding, saved?: Checkpoint) {
    const { accountId, conversationId, epoch, userId } = binding
    this.binding = { accountId, conversationId, epoch, ...(userId ? { userId } : {}) }
    if (saved && matches(binding, saved)) {
      this.binding.epoch = Math.max(binding.epoch, saved.epoch + 1)
      const { messages, sends, active, endedTurns } = structuredClone(saved)
      Object.assign(this, { messages, sends, active, endedTurns })
      this.interrupt()
      this.sync = messages.length ? 'overlap' : 'full'
    }
  }

  checkpoint(): Checkpoint {
    return structuredClone({ ...this.binding, messages: this.messages, sends: this.sends,
      active: this.active, endedTurns: this.endedTurns })
  }

  rebind(target: Target = this.binding) {
    const saved = this.checkpoint()
    Object.assign(this, new ChatSession({ ...target, epoch: saved.epoch + 1 }, saved))
  }

  historyQuery() {
    return { anchor: this.sync === 'full' ? undefined : this.messages.at(-1)?.messageId }
  }

  observe(text: string, sendId: string = crypto.randomUUID(), attachments?: Send['attachments']): Send {
    if (this.sends.some(s => s.sendId === sendId)) throw new Error('DUPLICATE_SEND')
    const send: Send = {
      ...this.binding, text, sendId, localId: 'local:' + sendId, phase: 'observed',
      ...(attachments?.length ? { attachments: structuredClone(attachments) } : {})
    }
    this.sends.push(send)
    return { ...send }
  }

  /** 只有点击前已确认未提交（failed-before-submit）的发送允许手动重发：移除旧记录，生成新的 sendId。 */
  retry(sendId: string): Send {
    const old = this.sends.find(s => s.sendId === sendId)
    if (!old || old.phase !== 'failed-before-submit' || !old.text) throw new Error('NOT_RETRYABLE')
    const atts = old.attachments ? structuredClone(old.attachments) : undefined
    this.sends = this.sends.filter(s => s.sendId !== sendId)
    return this.observe(old.text, undefined, atts)
  }

  private interrupt() {
    for (const s of this.sends) {
      // 只有明确的点击前失败才允许直接重试。进程退出可能恰好丢失提交事件。
      if (s.phase === 'submitted' || s.phase === 'observed') s.phase = 'unknown'
    }
    if (!this.sync) this.sync = 'overlap'
  }

  private verify(sendId: string, messageId: string) {
    const send = this.sends.find(s => s.sendId === sendId)
    if (send && (send.phase === 'submitted' || send.phase === 'unknown')) {
      send.phase = 'verified'
      send.messageId = messageId
      if (this.messages.some(m => m.messageId === messageId)) send.text = ''
    }
  }

  private trim() {
    this.messages.sort((a,b) => a.at - b.at)
    this.messages = this.messages.slice(-LIMIT)
    const liveIds = new Set(this.messages.map(m => m.messageId))
    this.sends = this.sends.filter(s => {
      if (s.phase !== 'verified') return true
      // #6：已确认投递释放正文；仍保留与当前窗口/未确定项有关的发送记录
      s.text = ''
      if (s.messageId && liveIds.has(s.messageId)) return true
      return false
    })
    if (this.sends.length > SEND_LIMIT) {
      // 未确定/在途发送永不淘汰；只裁掉最旧的已确认/失败记录
      const keep: Send[] = []
      const removable: number[] = []
      this.sends.forEach((s, i) => {
        if (s.phase === 'verified' || s.phase === 'failed-before-submit') removable.push(i)
        else keep.push(s)
      })
      const room = Math.max(0, SEND_LIMIT - keep.length)
      const keptIdx = new Set(removable.slice(-room))
      this.sends = this.sends.filter((s, i) => !removable.includes(i) || keptIdx.has(i))
    }
    this.endedTurns = this.endedTurns.slice(-LIMIT)
  }

  private reconcile(history: History) {
    const anchor = this.historyQuery().anchor
    const rows = history.messages
    if (history.anchor && (history.anchor !== anchor || !rows.some(m => m.messageId === anchor))) {
      this.sync = 'full'
      return
    }
    const receipts = new Map<string, Set<string>>()
    // #2：按稳定消息 ID 与版本合并；整窗同步也不删除本地更新/请求期间新增的消息
    const localById = new Map(this.messages.map(m => [m.messageId, m]))
    const fullWindow = !history.anchor
    const merged = new Map<string, Message>()
    if (!fullWindow) for (const m of this.messages) merged.set(m.messageId, m)
    if (fullWindow) {
      const maxRowAt = rows.reduce((a, r) => Math.max(a, r.at), -Infinity)
      const rowIds = new Set(rows.map(r => r.messageId))
      for (const m of this.messages) {
        if (!rowIds.has(m.messageId) && m.at > maxRowAt) merged.set(m.messageId, m)
      }
    }
    let conflict = false
    for (const row of rows) {
      const prior = localById.get(row.messageId)
      if (!prior) {
        merged.set(row.messageId, { ...row })
      } else if (row.revision > prior.revision) {
        merged.set(row.messageId, { ...row })
      } else if (row.revision === prior.revision) {
        if (row.ended && !prior.ended) merged.set(row.messageId, { ...row })
        else {
          merged.set(row.messageId, prior)
          if (row.text !== prior.text) {
            // 同版本冲突：证据不足，保留本地并保留下次核对
            conflict = true
          }
        }
      } else {
        // 历史版本更旧：不回退、不覆盖本地较新内容
        merged.set(row.messageId, prior)
      }
      if (row.role === 'user' && row.sendId) {
        const ids = receipts.get(row.sendId) ?? new Set<string>()
        ids.add(row.messageId)
        receipts.set(row.sendId, ids)
      }
    }
    this.messages = [...merged.values()]
    for (const [sendId, ids] of receipts) {
      if (ids.size === 1) this.verify(sendId, [...ids][0])
    }
    this.active = structuredClone(history.active)
    const ended = new Set([...this.endedTurns, ...history.endedTurns])
    this.endedTurns = [...ended]
    this.trim()
    this.sync = conflict ? 'overlap' : undefined
    this.error = undefined
  }

  turnStatus(turnId: string) {
    const work = this.active.filter(w => w.turnId === turnId)
    if (work.some(w => w.kind === 'approval')) return '等待审批'
    if (this.sync) return '待核对'
    if (work.length || this.messages.some(m => m.turnId === turnId && !m.ended)) return '进行中'
    return this.endedTurns.includes(turnId) ? '本轮回复结束' : '等待后续'
  }

  view() {
    const main = this.messages.filter(m => m.role !== 'subtask')
    return {
      main: main.map(m => ({ ...m, owner: attribution(m, this.messages, this.sends) })),
      subtasks: this.messages.filter(m => m.role === 'subtask'),
      local: this.sends.filter(s => !s.messageId || !main.some(m => m.messageId === s.messageId))
    }
  }

  apply(e: ChatEvent) {
    if (!matches(e, this.binding) || e.epoch !== this.binding.epoch || e.seq === this.seq) return
    if (e.seq !== this.seq + 1) {
      this.interrupt()
      if (e.seq < this.seq) return
    }
    this.seq = e.seq
    switch (e.event) {
      case 'connection.changed':
        this.connection = e.state
        if (e.state !== 'online') this.interrupt()
        return
      case 'stream.interrupted':
        this.error = e.code
        this.interrupt()
        return
      case 'history.synced': return this.reconcile(e.history)
      case 'send.observed': return // observe 已在提交前建立本地记录
      case 'send.verified': return this.verify(e.sendId, e.messageId)
      case 'send.failed':
      case 'send.submitted':
      case 'send.unknown': {
        const s = this.sends.find(s => s.sendId === e.sendId)
        if (!s) return
        if (e.event === 'send.failed' && s.phase === 'observed') s.phase = 'failed-before-submit'
        if (e.event === 'send.submitted' && s.phase === 'observed') s.phase = 'submitted'
        if (e.event === 'send.unknown' && (s.phase === 'submitted' || s.phase === 'observed')) {
          s.phase = 'unknown'
          this.sync ??= 'overlap'
        }
        return
      }
      case 'approval.required':
      case 'tool.changed':
        this.active = this.active.filter(w => w.turnId !== e.turnId || w.workId !== e.workId)
        if (e.event === 'approval.required' || e.running) this.active.push({
          turnId: e.turnId, workId: e.workId, kind: e.event === 'approval.required' ? 'approval' : e.kind
        })
        return
      case 'turn.end':
        if (!this.endedTurns.includes(e.turnId)) this.endedTurns.push(e.turnId)
        this.trim()
        return
      case 'attachment.changed': {
        const m = this.messages.find((row) => row.messageId === e.messageId)
        if (!m) {
          this.sync = 'overlap'
          return
        }
        if (e.revision < m.revision) return
        m.revision = e.revision
        if (e.hasAttachment) m.hasAttachment = true
        if (e.attachments) m.attachments = structuredClone(e.attachments)
        return
      }
    }
    if (this.sync) return
    const m = this.messages.find(row => row.messageId === e.messageId)
    if (m && e.turnId && m.turnId && e.turnId !== m.turnId) {
      this.sync = 'overlap'
      return
    }
    if (m && e.revision <= m.revision) {
      if (e.revision < m.revision) this.sync = 'overlap'
      return
    }
    if (e.event === 'message.start') {
      const { event, seq, epoch, accountId, conversationId, ...row } = e
      if (m) Object.assign(m, row)
      else this.messages.push(row)
      if (row.role === 'user' && row.sendId) this.verify(row.sendId, row.messageId)
      this.trim()
      return
    }
    if (!m || (e.event !== 'text.replace' && e.revision !== m.revision + 1)) {
      this.sync = 'overlap'
      return
    }
    if (e.turnId) m.turnId = e.turnId
    m.revision = e.revision
    if (e.event === 'message.end') m.ended = true
    else if (e.event === 'text.append') m.text += e.text
    else if (e.event === 'text.replace') {
      m.text = e.text.startsWith(m.text) ? m.text + e.text.slice(m.text.length) : e.text
    }
  }
}
