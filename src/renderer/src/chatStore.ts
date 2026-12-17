// 渲染层聊天快照的统一订阅入口：
// 只挂一次主进程 chat:snapshot 监听，按账号分发给 ChatColumn；侧栏/分组提醒只读摘要，
// 流式文本追加不改变摘要（不触发 App 顶层重渲染）。旧历史在快照省略时沿用上次值。
import type { ChatSnapshot } from '../../shared/chat'

export interface AccountChatSummary {
  accountId: string
  available: boolean
  connection: string | null
  simulated: boolean
  loginRequired: boolean
  approval: boolean
  approvalWorks: string[]
  busy: boolean
  serverUnread?: number
  /** 消息 ID/角色摘要（用于已读锚点计算；正文变化不影响摘要）。 */
  messageKeys: string
  messages: Array<{ messageId: string; role: string }>
}

type Listener = (snap: ChatSnapshot) => void

const snapshots = new Map<string, ChatSnapshot>()
const accountListeners = new Map<string, Set<Listener>>()
const summaryListeners = new Set<() => void>()
let summaries: Record<string, AccountChatSummary> = {}
let summarySnapshot: Record<string, AccountChatSummary> = summaries
let ipcBound = false

function isLoginReason(reason?: string): boolean {
  return !!reason && /LOGIN_REQUIRED|登录已失效|IDENTITY_UNKNOWN|无法核对当前登录身份/.test(reason)
}

function summaryOf(id: string, s: ChatSnapshot): AccountChatSummary {
  const approvalWorks = (s.active ?? []).filter((w) => w.kind === 'approval').map((w) => w.workId)
  const approval = approvalWorks.length > 0 || Object.values(s.turns ?? {}).includes('等待审批')
  const busy =
    (s.active?.length ?? 0) > 0 ||
    (s.local?.some((x) => x.phase === 'observed' || x.phase === 'submitted') ?? false)
  const messages = (s.messages ?? []).map((m) => ({ messageId: m.messageId, role: m.role }))
  return {
    accountId: id,
    available: !!s.available,
    connection: s.connection ?? null,
    simulated: !!s.simulated,
    loginRequired: !s.available && isLoginReason(s.reason),
    approval,
    approvalWorks,
    busy,
    ...(typeof s.serverUnread === 'number' ? { serverUnread: s.serverUnread } : {}),
    messageKeys: messages.map((m) => `${m.messageId}:${m.role}`).join('|'),
    messages
  }
}

function sameSummary(a: AccountChatSummary | undefined, b: AccountChatSummary): boolean {
  if (!a) return false
  return (
    a.available === b.available &&
    a.connection === b.connection &&
    a.simulated === b.simulated &&
    a.loginRequired === b.loginRequired &&
    a.approval === b.approval &&
    a.approvalWorks.join(',') === b.approvalWorks.join(',') &&
    a.busy === b.busy &&
    a.serverUnread === b.serverUnread &&
    a.messageKeys === b.messageKeys
  )
}

function refreshSummary(id: string, s: ChatSnapshot): void {
  const next = summaryOf(id, s)
  if (sameSummary(summaries[id], next)) return
  const nextSummaries = { ...summaries, [id]: next }
  summaries = nextSummaries
  summarySnapshot = nextSummaries
  for (const fn of [...summaryListeners]) {
    try { fn() } catch {}
  }
}

function normalize(id: string, incoming: ChatSnapshot): ChatSnapshot {
  const prev = snapshots.get(id)
  if (
    incoming.olderIncluded === false &&
    prev &&
    prev.conversationId === incoming.conversationId &&
    prev.epoch === incoming.epoch
  ) {
    return { ...incoming, older: prev.older, olderIncluded: true }
  }
  return incoming.olderIncluded === false ? { ...incoming, older: incoming.older ?? [], olderIncluded: true } : incoming
}

function commit(id: string, incoming: ChatSnapshot): ChatSnapshot {
  const next = normalize(id, incoming)
  snapshots.set(id, next)
  refreshSummary(id, next)
  const ls = accountListeners.get(id)
  if (ls) for (const fn of [...ls]) {
    try { fn(next) } catch {}
  }
  return next
}

function bindIpc(): void {
  if (ipcBound || typeof window === 'undefined') return
  ipcBound = true
  window.panel.chat.onSnapshot((id, snap) => {
    commit(id, snap)
  })
}

export const chatStore = {
  bind(): void { bindIpc() },
  getSnapshot(id: string): ChatSnapshot | null {
    bindIpc()
    return snapshots.get(id) ?? null
  },
  seed(id: string, snap: ChatSnapshot | null | undefined): ChatSnapshot | null {
    bindIpc()
    if (!snap) return snapshots.get(id) ?? null
    return commit(id, snap)
  },
  subscribeAccount(id: string, fn: Listener): () => void {
    bindIpc()
    let set = accountListeners.get(id)
    if (!set) accountListeners.set(id, (set = new Set()))
    set.add(fn)
    return () => {
      set!.delete(fn)
      if (!set!.size) accountListeners.delete(id)
    }
  },
  getSummarySnapshot(): Record<string, AccountChatSummary> {
    bindIpc()
    return summarySnapshot
  },
  subscribeSummary(fn: () => void): () => void {
    bindIpc()
    summaryListeners.add(fn)
    return () => { summaryListeners.delete(fn) }
  },
  /** 测试/诊断：清理内存缓存与监听（不重置 IPC 绑定） */
  clear(): void {
    snapshots.clear()
    summaries = {}
    summarySnapshot = summaries
    for (const fn of [...summaryListeners]) { try { fn() } catch {} }
  }
}
