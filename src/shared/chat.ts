// 轻量聊天（P0-B）：主进程、预加载、渲染层共用的纯数据类型与纯函数。
// 这里不依赖 Electron，可直接被 node --test 导入。

export type ViewMode = 'web' | 'chat'

/**
 * 轻量聊天通道：
 * - none：不启用（列内明确显示不可用）
 * - lightweight：真实轻量通道（主进程直连 Muse 私有网关，不加载任何账号网页）
 * - simulated：本机模拟演练（不连接 Muse、不发真实消息）
 *
 * 完整网页（含隐藏/后台账号网页）不作为聊天通道使用。
 */
export type LightChatChannel = 'none' | 'simulated' | 'lightweight'

export interface LightChatRules {
  /** 轻量聊天总开关。关闭后所有账号回到完整网页，原配置不变。 */
  enabled: boolean
  channel: LightChatChannel
}

export const DEFAULT_LIGHT_CHAT: LightChatRules = { enabled: true, channel: 'lightweight' }

/** 账号实际生效的展示方式：固定为轻量聊天（休眠仍不连接）；旧的网页聊天模式已移除。 */
export function effectiveViewMode(
  a: { viewMode?: string; sleeping?: boolean } | null | undefined,
  _lightChat?: Partial<LightChatRules> | null
): ViewMode {
  if (!a || a.sleeping) return 'web'
  return 'chat'
}

export interface ChatSessionInfo {
  sessionId: string
  title: string
  isPrimary: boolean
  isThread: boolean
  unreadCount: number
  pinned?: boolean
  archived?: boolean
  updatedAt?: number
}

export type Target = { accountId: string; conversationId: string }
export type Binding = Target & {
  epoch: number
  /** 服务端核对到的稳定身份（可选，旧模拟通道可不填） */
  userId?: string
  /** 账号在 Muse 设置的身份名称（/identity result.name，仅用于界面核对） */
  displayName?: string
}
export type Connection = 'connecting' | 'online' | 'offline' | 'login-required' | 'unknown'

export type AttachmentOption = { label: string; description?: string }
export type AttachmentLink = { label: string; url: string; host?: string }

export type AttachmentInfo = {
  kind: 'image' | 'file' | 'card' | 'markdown' | 'unknown'
  title: string
  mime?: string
  sizeBytes?: number
  /** 仅记录来源主机名，不在渲染层直接加载远程资源 */
  host?: string
  /** markdown 类内容（供卡片展示与复制） */
  text?: string
  /** 交互卡片中的可点击选项（轻量列点击后按选项文字发送） */
  options?: AttachmentOption[]
  /** 生成物资源的不透明引用（主进程用它通过网关取回文件，不暴露远端路径） */
  resourceId?: string
  /** 服务端标记文件已缺失（无法预览/下载） */
  missing?: boolean
  /** 卡片副标题/说明（仅展示用） */
  subtitle?: string
  /** 外部链接（仅 http/https；由主进程校验后打开，不在渲染层直接加载） */
  link?: string
  /** 卡片内的多个外部链接（搜索结果/引用/资源列表等） */
  links?: AttachmentLink[]
  /** 复杂原生交互卡片（如 experience / widget_element）：应用内仅展示降级信息 */
  complex?: boolean
}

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
  /** 该消息带附件/卡片等复杂展示 */
  hasAttachment?: boolean
  /** 轻量附件/卡片元数据（只读元信息，不渲染原始 HTML/不直接加载远程资源） */
  attachments?: AttachmentInfo[]
}

export type Send = Binding & {
  sendId: string
  localId: string
  text: string
  /** 仅附件的发送元数据（不含文件内容） */
  attachments?: AttachmentInfo[]
  phase: 'observed' | 'failed-before-submit' | 'submitted' | 'verified' | 'unknown'
  messageId?: string
}

/** 附件限制：单个/总计上限与内联 base64 阈值（超过内联阈值时主进程走 /fs/write 分块上传 + file_ref） */
export const ATTACHMENT_LIMITS = {
  maxFiles: 5,
  maxSingleBytes: 25 * 1024 * 1024,
  maxTotalBytes: 50 * 1024 * 1024,
  inlineMaxBytes: 8 * 1024 * 1024
} as const

/** 待发送附件来源：界面只传元数据/不透明引用；主进程选择文件时用 filePath 暂存，发送时按块读取 */
export type PendingAttachmentInput = {
  name: string
  mime: string
  size: number
  /** 小测试/模拟调用兼容：内联 base64；真实界面选择文件走主进程 filePath */
  dataBase64?: string
  /** 仅主进程 file picker 产生的文件路径（IPC chat:attach 不接受渲染层传入） */
  filePath?: string
}

export type PendingAttachmentInfo = {
  id: string
  name: string
  mime: string
  size: number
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
  | { event: 'attachment.changed'; messageId: string; revision: number; hasAttachment?: boolean; attachments?: AttachmentInfo[] }
  | ({ event: 'tool.changed'; running: boolean } & Work)
  | { event: 'approval.required'; turnId: string; workId: string }
  | { event: 'turn.end'; turnId: string }
  | { event: 'history.synced'; history: History }
  | { event: 'stream.interrupted'; code: string }

export type ChatEvent = Binding & { seq: number } & Payload

export type ChatView = {
  main: Array<Message & { owner: string }>
  subtasks: Message[]
  local: Send[]
}

/** 主进程发给渲染层的只读快照（普通数据，不含函数/凭据） */
export interface ChatSnapshot {
  accountId: string
  /** 是否存在可用的会话通道 */
  available: boolean
  transport: 'simulated' | 'lightweight' | 'none'
  simulated: boolean
  /** 不可用时的原因（显示给用户，不静默失败） */
  reason?: string
  conversationId?: string
  epoch?: number
  /** 当前绑定的稳定账号身份（仅用于界面核对，不含凭据） */
  identity?: string
  /** 身份确认状态：首次绑定待确认 / 已确认 / 与已确认基线不一致 */
  identityStatus?: 'pending' | 'confirmed' | 'mismatch'
  /** 待用户核对确认的身份（首次绑定或身份变化时的当前实际身份） */
  identityPending?: { userId: string; conversationId: string; displayName?: string }
  /** 服务端未读数（chat.unread_count 返回；null/未定义表示尚未取得） */
  serverUnread?: number
  /** 服务端已读时间戳（seen_at_ms，仅用于界面对账） */
  serverUnreadSeenAt?: number
  /** 会话列表（主聊天 + 旁聊；来自 sessions.list，当前通道不支持时省略） */
  sessions?: ChatSessionInfo[]
  connection?: Connection
  syncing?: boolean
  error?: string | null
  messages: ChatView['main']
  subtasks: Message[]
  /** 向上按需加载的更早消息（去重后）；olderIncluded=false 表示本次快照省略旧历史，渲染层应沿用上次值 */
  older: Message[]
  olderIncluded?: boolean
  hasMoreHistory: boolean
  /** 快照生成时间（用于测量到显示端的延迟） */
  publishedAt?: number
  local: Send[]
  /** 尚未发送的附件（仅元数据；内容只在主进程内存） */
  pendingAttachments?: PendingAttachmentInfo[]
  active: Work[]
  sends: Send[]
  /** turnId → 状态文案（待核对 / 等待审批 / 进行中 / 本轮回复结束 / 等待后续） */
  turns: Record<string, string>
}

export function unavailableSnapshot(accountId: string, reason: string): ChatSnapshot {
  return {
    accountId,
    available: false,
    transport: 'none',
    simulated: false,
    reason,
    messages: [],
    subtasks: [],
    older: [],
    hasMoreHistory: false,
    local: [],
    active: [],
    sends: [],
    turns: {}
  }
}
