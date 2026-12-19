// 列头会话切换：主聊 / 旁聊下拉（切换、新建、置顶、重命名、归档、删除）。
// 从 ChatColumn 顶部会话栏搬上来；只在轻量聊天列已连接时由 ChatColumn 之外渲染。
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { ChatSnapshot } from '../../../shared/chat'
import { chatStore } from '../chatStore'

interface Props {
  accountId: string
}

export function SessionSwitcher({ accountId }: Props): React.JSX.Element | null {
  const subscribeSnap = useCallback((cb: () => void) => chatStore.subscribeAccount(accountId, () => cb()), [accountId])
  const getSnap = useCallback(() => chatStore.getSnapshot(accountId), [accountId])
  const snap = useSyncExternalStore(subscribeSnap, getSnap, () => null)
  const setSnap = useCallback((s: ChatSnapshot) => { chatStore.seed(accountId, s) }, [accountId])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [actionFor, setActionFor] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<{ sessionId: string; title: string } | null>(null)

  const refreshSessions = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      setSnap(await window.panel.chat.sessions(accountId))
    } catch {
      setError('加载旁聊列表失败')
    } finally {
      setLoading(false)
    }
  }, [accountId, setSnap])

  // 已连接后拉一次会话列表（拿到当前旁聊标题）；每次打开菜单再刷新
  useEffect(() => {
    if (!snap?.available || snap.simulated || snap.connection !== 'online') return
    void refreshSessions()
  }, [snap?.available, snap?.simulated, snap?.connection, snap?.epoch, accountId, refreshSessions])

  useEffect(() => {
    if (!open) return
    setError(null)
    void refreshSessions()
  }, [open, refreshSessions])

  // 点击外部 / Esc 关闭菜单
  useEffect(() => {
    if (!open) return
    const close = (e: Event): void => {
      if (e.type === 'keydown' && (e as KeyboardEvent).key !== 'Escape') return
      const t = e.target as Element | null
      if (e.type === 'pointerdown' && t?.closest?.('.chat-session-menu, .chat-session-btn')) return
      setOpen(false)
      setActionFor(null)
      setRenaming(null)
      setError(null)
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', close)
      window.removeEventListener('blur', close)
    }
  }, [open])

  const switchSession = async (conversationId: string): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const r = await window.panel.chat.switchSession(accountId, conversationId)
      setSnap(r.snapshot)
      if (!r.ok) setError(r.error ?? '切换会话失败')
      else {
        setOpen(false)
        setActionFor(null)
        setRenaming(null)
      }
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const createSession = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const r = await window.panel.chat.createSession(accountId)
      setSnap(r.snapshot)
      if (!r.ok) setError(r.error ?? '新建旁聊失败')
      else {
        setOpen(false)
        setActionFor(null)
        setRenaming(null)
      }
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const sessionAction = async (
    action: 'rename' | 'pin' | 'unpin' | 'archive' | 'unarchive' | 'delete',
    sessionId: string,
    title?: string
  ): Promise<void> => {
    if (busy) return
    if (action === 'delete') {
      const ok = await window.panel.confirm('删除这个旁聊会话？删除后不可恢复。')
      if (!ok) return
    }
    setBusy(true)
    setError(null)
    const beforeConv = snap?.conversationId ?? 'main'
    try {
      const r = await window.panel.chat.sessionAction(accountId, action, sessionId, title)
      setSnap(r.snapshot)
      if (!r.ok) setError(r.error ?? '会话操作失败')
      else {
        if (action === 'rename') setRenaming(null)
        if (action === 'delete' || action === 'archive') setActionFor(null)
        if ((r.snapshot.conversationId ?? 'main') !== beforeConv) {
          // 删除/归档当前旁聊时管理器会切回主聊天
          setOpen(false)
        }
      }
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  if (!snap?.available || snap.simulated) return null

  const conversationId = snap.conversationId ?? 'main'
  const currentSessionInfo = snap.sessions?.find((x) =>
    conversationId === 'main' ? x.isPrimary : x.sessionId === conversationId
  )
  const sessionLabel = conversationId === 'main' ? '主聊' : currentSessionInfo?.title || '旁聊'
  const activeSessions =
    snap.sessions && snap.sessions.length
      ? snap.sessions.filter((x) => !x.archived)
      : [{ sessionId: '', title: '主聊天', isPrimary: true, isThread: false, unreadCount: 0 }]
  const archivedSessions = snap.sessions?.filter((x) => x.archived) ?? []

  return (
    <div className="chat-session-switch">
      <button
        className="chat-session-btn"
        disabled={busy}
        title="切换会话 / 旁聊"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="chat-session-label">{sessionLabel}</span>
        {conversationId !== 'main' && <span className="chat-session-tag">旁聊</span>}
        <span className="chat-session-caret">▾</span>
      </button>
      {open && (
        <div className="chat-session-menu" role="menu">
          {activeSessions.map((s) => {
            const value = s.isPrimary ? 'main' : s.sessionId
            const active = value === conversationId
            const isRenaming = renaming?.sessionId === s.sessionId
            const showActions = actionFor === s.sessionId
            return (
              <div key={s.sessionId || 'main'} className={`chat-session-row ${active ? 'active' : ''}`}>
                {isRenaming ? (
                  <div className="chat-session-rename">
                    <input
                      className="chat-session-input"
                      value={renaming.title}
                      autoFocus
                      maxLength={120}
                      onChange={(e) => setRenaming({ sessionId: s.sessionId, title: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void sessionAction('rename', s.sessionId, renaming.title)
                        } else if (e.key === 'Escape') {
                          e.preventDefault()
                          setRenaming(null)
                        }
                      }}
                    />
                    <button
                      className="chat-session-mini"
                      disabled={busy || !renaming.title.trim()}
                      onClick={() => void sessionAction('rename', s.sessionId, renaming.title)}
                    >
                      保存
                    </button>
                    <button className="chat-session-mini" onClick={() => setRenaming(null)}>
                      取消
                    </button>
                  </div>
                ) : (
                  <>
                    <button
                      className={`chat-session-item ${active ? 'active' : ''}`}
                      disabled={busy}
                      title={s.title}
                      onClick={() => void switchSession(value)}
                    >
                      {s.pinned && (
                        <span className="chat-session-pin" title="已置顶">
                          顶
                        </span>
                      )}
                      <span className="chat-session-item-title">{s.isPrimary ? '主聊天' : s.title || '旁聊'}</span>
                    </button>
                    {!s.isPrimary && (
                      <button
                        className="chat-session-more"
                        title="会话操作"
                        aria-label={`管理 ${s.title || '旁聊'}`}
                        disabled={busy}
                        onClick={() => setActionFor(showActions ? null : s.sessionId)}
                      >
                        ⋯
                      </button>
                    )}
                  </>
                )}
                {showActions && !isRenaming && (
                  <div className="chat-session-actions">
                    <button
                      className="chat-session-mini"
                      disabled={busy}
                      onClick={() => setRenaming({ sessionId: s.sessionId, title: s.title || '' })}
                    >
                      重命名
                    </button>
                    <button
                      className="chat-session-mini"
                      disabled={busy}
                      onClick={() => void sessionAction(s.pinned ? 'unpin' : 'pin', s.sessionId)}
                    >
                      {s.pinned ? '取消置顶' : '置顶'}
                    </button>
                    <button
                      className="chat-session-mini"
                      disabled={busy}
                      onClick={() => void sessionAction('archive', s.sessionId)}
                    >
                      归档
                    </button>
                    <button
                      className="chat-session-mini danger"
                      disabled={busy}
                      onClick={() => void sessionAction('delete', s.sessionId)}
                    >
                      删除
                    </button>
                  </div>
                )}
              </div>
            )
          })}
          {loading && <div className="chat-session-note">正在加载旁聊…</div>}
          {error && (
            <div className="chat-session-note error">
              <span>{error}</span>
              <button className="chat-session-mini" onClick={() => void refreshSessions()}>
                重试
              </button>
            </div>
          )}
          {snap.sessions && !loading && !error && activeSessions.filter((x) => !x.isPrimary).length === 0 && (
            <div className="chat-session-note">暂无旁聊</div>
          )}
          {archivedSessions.length > 0 && (
            <div className="chat-session-archived">
              <div className="chat-session-section">已归档</div>
              {archivedSessions.map((s) => (
                <div key={s.sessionId} className="chat-session-row archived">
                  <span className="chat-session-item-title" title={s.title}>
                    {s.title || '旁聊'}
                  </span>
                  <button
                    className="chat-session-mini"
                    disabled={busy}
                    onClick={() => void sessionAction('unarchive', s.sessionId)}
                  >
                    恢复
                  </button>
                  <button
                    className="chat-session-mini danger"
                    disabled={busy}
                    onClick={() => void sessionAction('delete', s.sessionId)}
                  >
                    删除
                  </button>
                </div>
              ))}
            </div>
          )}
          <button className="chat-session-new" disabled={busy} onClick={() => void createSession()}>
            ＋ 新建旁聊
          </button>
        </div>
      )}
    </div>
  )
}
