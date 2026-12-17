export type Target = { accountId: string; conversationId: string }
export type Binding = Target & { epoch: number }
export type Connection = 'connecting' | 'online' | 'offline' | 'login-required' | 'unknown'
export type Message = {
  messageId: string // 服务端稳定 ID，本地气泡只用 Send.localId
  revision: number
  at: number
  role: 'user' | 'assistant' | 'subtask'
  text: string
  ended: boolean
  turnId?: string
  parentId?: string
  executionId?: string
  userMessageId?: string
  sendId?: string // 仅可信的上游关联
}
export type Send = Binding & {
  sendId: string
  localId: string
  text: string
  phase: 'observed' | 'failed-before-submit' | 'submitted' | 'verified' | 'unknown'
  messageId?: string
}
export type Work = { turnId: string; workId: string; kind: 'tool' | 'subtask' | 'approval' }
export type HistoryQuery = { anchor?: string; before?: never } | { before: string; anchor?: never }
export type History = {
  // 最新窗口包含 anchor 本身和其后的消息。即使锚点消失也须回传请求的 anchor。
  // before 分页只供上翻，不参与实时同步。
  anchor?: string
  messages: Message[]
  active: Work[]
  endedTurns: string[]
}
type Change = Pick<Message, 'messageId' | 'revision' | 'turnId'>
export type Payload =
  | { event: 'connection.changed'; state: Connection }
  | { event: 'send.observed' | 'send.submitted' | 'send.unknown' | 'send.failed'; sendId: string }
  | { event: 'send.verified'; sendId: string; messageId: string }
  | ({ event: 'message.start' } & Message)
  | ({ event: 'text.append' | 'text.replace'; text: string } & Change)
  | ({ event: 'message.end' } & Change)
  | ({ event: 'tool.changed'; running: boolean } & Work)
  | { event: 'approval.required'; turnId: string; workId: string }
  | { event: 'turn.end'; turnId: string }
  | { event: 'history.synced'; history: History }
  | { event: 'stream.interrupted'; code: string }

export type ChatEvent = Binding & { seq: number } & Payload
export interface ChatTransport {
  bind(accountId: string): Promise<Binding & { userId: string }>
  readHistory(binding: Binding, query: HistoryQuery): Promise<History>
  subscribe(binding: Binding, receive: (event: ChatEvent) => void): () => void
  send(binding: Binding, send: Send): Promise<string>
  verify(binding: Binding, sendId: string): Promise<string | undefined>
}
