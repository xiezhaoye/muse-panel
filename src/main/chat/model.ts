// 轻量通信适配器接口。事件与数据结构统一定义在 src/shared/chat.ts。
export type {
  Target,
  Binding,
  Connection,
  AttachmentInfo,
  Message,
  Send,
  Work,
  HistoryQuery,
  History,
  Payload,
  ChatEvent
} from '../../shared/chat.ts'

import type { Binding, ChatEvent, History, HistoryQuery, Payload, PendingAttachmentInput, Send } from '../../shared/chat.ts'

export interface ChatTransport {
  bind(accountId: string): Promise<Binding & { userId: string }>
  /** 可选：绑定到指定会话（旁聊 session_id；不支持多会话的通道省略） */
  bindConversation?(accountId: string, conversationId: string): Promise<Binding & { userId: string }>
  readHistory(binding: Binding, query: HistoryQuery): Promise<History>
  subscribe(binding: Binding, receive: (event: ChatEvent) => void): () => void
  send(binding: Binding, send: Send, attachments?: PendingAttachmentInput[]): Promise<string>
  /** 停止当前生成（如支持）；返回是否已请求取消 */
  cancel?(binding: Binding): Promise<boolean>
  verify(binding: Binding, sendId: string): Promise<string | undefined>
  /**
   * 主进程本机产生的载荷（如历史核对结果）：按通道序号分配 seq 并返回事件，
   * 但不由通道广播，由调用方直接应用到会话。通道不存在时调用方自行补序号。
   */
  local?(binding: Binding, payload: Payload): ChatEvent
  /** 可选：会话列表（sessions.list，主聊天 + 旁聊） */
  listSessions?(binding: Binding): Promise<import('../../shared/chat.ts').ChatSessionInfo[]>
  /** 可选：新建旁聊会话（session.start，可选 rename） */
  startSession?(binding: Binding, title?: string): Promise<string>
  /** 可选：管理旁聊会话（rename / pin / unpin / archive / unarchive / delete） */
  manageSession?(
    binding: Binding,
    action: 'rename' | 'pin' | 'unpin' | 'archive' | 'unarchive' | 'delete',
    sessionId: string,
    title?: string
  ): Promise<{ ok: boolean }>
  /** 可选：服务端未读数（chat.unread_count） */
  unreadCount?(binding: Binding): Promise<{ threadId?: string; unreadCount: number; seenAtMs?: number }>
  /** 可选：标记当前会话已读（chat.mark_seen） */
  markSeen?(binding: Binding): Promise<{ ok: boolean }>
  /** 可选：读取生成物资源文件（只读；经当前连接取回字节，不写入远端） */
  fetchResource?(
    binding: Binding,
    resourceId: string,
    opts?: { maxBytes?: number }
  ): Promise<{ bytes: Uint8Array; mime: string; name: string; size: number }>
  /** 可选：读取账号在 Muse 设置里的显示名（仅首次身份确认界面展示；不阻塞连接） */
  fetchDisplayName?(accountId: string): Promise<string | undefined>
  /** 可选：删除某账号的通道状态（如账号被删除时） */
  removeAccount?(accountId: string): void
  /** 可选：释放某账号的连接/订阅但保留未确认发送的最小核对记录（窗口关闭等场景） */
  releaseAccount?(accountId: string): void
  /** 可选：释放通道资源 */
  dispose?(): void
}
