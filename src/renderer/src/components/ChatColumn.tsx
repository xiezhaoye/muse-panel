import { useEffect, useRef, useState } from 'react'
import type { Account } from '../../../shared/types'
import type { ChatSnapshot, LightChatRules } from '../../../shared/chat'
import { getDraft, setDraft } from '../chatDraft'

interface Props {
  account: Account
  /** 所在列在可见分组内、在视口内且窗口未最小化 */
  visible: boolean
  lightChat: LightChatRules
  onOpenWeb: () => void
  /** 可见时上报已看到的最新消息（用于分组未读提醒） */
  onSeen?: (messageId: string) => void
}

const CONNECTION_LABEL: Record<string, string> = {
  connecting: '连接中',
  online: '在线',
  offline: '离线',
  'login-required': '需重新登录',
  unknown: '状态未知'
}

export function ChatColumn({ account, visible, lightChat, onOpenWeb, onSeen }: Props): React.JSX.Element {
  const [snap, setSnap] = useState<ChatSnapshot | null>(null)
  const [draft, setDraftState] = useState(() => getDraft(account.id))
  const [sending, setSending] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [follow, setFollow] = useState(true)
  const [unread, setUnread] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const followRef = useRef(true)
  const prevCount = useRef(0)
  const prevOlder = useRef(0)
  const loadingOlder = useRef(false)

  // 订阅主进程推来的快照（只接收本账号）
  useEffect(() => {
    return window.panel.chat.onSnapshot((id, s) => {
      if (id === account.id) setSnap(s)
    })
  }, [account.id])

  // 可见性 → 订阅/暂停订阅；不可见时主进程只保留有进行中工作的接收状态
  useEffect(() => {
    let alive = true
    void window.panel.chat
      .subscribe(account.id, visible && lightChat.enabled)
      .then((s) => {
        if (alive) setSnap(s)
      })
      .catch((e: unknown) => alive && setActionError(String(e)))
    return () => {
      alive = false
    }
  }, [account.id, visible, lightChat.enabled, lightChat.channel])

  // 卸载（切回网页 / 删除列）时停止订阅
  useEffect(
    () => () => {
      void window.panel.chat.subscribe(account.id, false).catch(() => {})
    },
    [account.id]
  )

  const updateDraft = (text: string): void => {
    setDraftState(text)
    setDraft(account.id, text)
  }

  // 新快照：底部时自动跟随输出，上翻历史时只累计新消息数
  useEffect(() => {
    const total = (snap?.messages.length ?? 0) + (snap?.subtasks.length ?? 0) + (snap?.local.length ?? 0)
    const delta = total - prevCount.current
    prevCount.current = total
    const olderLen = snap?.older.length ?? 0
    const prepended = olderLen !== prevOlder.current
    prevOlder.current = olderLen
    if (prepended) return // 向上翻页自己保持位置，不当作新消息跟随
    const el = listRef.current
    if (!el) return
    if (followRef.current) el.scrollTop = el.scrollHeight
    else if (delta > 0) setUnread((n) => n + delta)
  }, [snap])

  // 可见时记录已读锚点（只上报最新一条消息 ID）
  useEffect(() => {
    if (!visible || !snap?.available) return
    const last = snap.messages.at(-1)
    if (last) onSeen?.(last.messageId)
  }, [visible, snap, onSeen])

  // 向上按需加载更早历史；加载后保持当前阅读位置
  const loadOlder = async (): Promise<void> => {
    if (loadingOlder.current || !snap?.hasMoreHistory) return
    loadingOlder.current = true
    setActionError(null)
    const el = listRef.current
    const beforeHeight = el?.scrollHeight ?? 0
    const beforeTop = el?.scrollTop ?? 0
    try {
      const next = await window.panel.chat.older(account.id)
      setSnap(next)
      requestAnimationFrame(() => {
        const cur = listRef.current
        if (!cur) return
        cur.scrollTop = cur.scrollHeight - beforeHeight + beforeTop
      })
    } catch (e) {
      setActionError(String(e))
    } finally {
      loadingOlder.current = false
    }
  }

  const onScroll = (): void => {
    const el = listRef.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40
    followRef.current = atBottom
    setFollow(atBottom)
    if (atBottom) setUnread(0)
  }

  const scrollToBottom = (): void => {
    const el = listRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    followRef.current = true
    setFollow(true)
    setUnread(0)
  }

  const submit = async (): Promise<void> => {
    const text = draft
    if (!text.trim() || sending) return
    setActionError(null)
    setSending(true)
    try {
      const r = await window.panel.chat.send(account.id, text)
      setSnap(r.snapshot)
      if (r.ok) updateDraft('')
      else setActionError(r.error ?? '发送失败')
    } catch (e) {
      setActionError(String(e))
    } finally {
      setSending(false)
    }
  }

  const verify = async (sendId: string): Promise<void> => {
    setActionError(null)
    try {
      setSnap(await window.panel.chat.verify(account.id, sendId))
    } catch (e) {
      setActionError(String(e))
    }
  }

  const resend = async (sendId: string, text: string): Promise<void> => {
    setActionError(null)
    if (!(await window.panel.confirm('重新发送这条消息？\n只在确认上次未提交时重发。'))) return
    setSending(true)
    try {
      const r = await window.panel.chat.send(account.id, text, sendId)
      setSnap(r.snapshot)
      if (!r.ok) setActionError(r.error ?? '重发失败')
    } catch (e) {
      setActionError(String(e))
    } finally {
      setSending(false)
    }
  }

  const syncNow = async (): Promise<void> => {
    setActionError(null)
    try {
      setSnap(await window.panel.chat.sync(account.id))
    } catch (e) {
      setActionError(String(e))
    }
  }

  const messages = snap?.messages ?? []
  const subtasks = snap?.subtasks ?? []
  const local = snap?.local ?? []
  const turnEntries = Object.entries(snap?.turns ?? {})
  const latestTurn = turnEntries.length ? turnEntries[turnEntries.length - 1][1] : null
  const conn = snap?.connection ? CONNECTION_LABEL[snap.connection] ?? snap.connection : '未连接'
  const busy = sending || local.some((s) => s.phase === 'observed' || s.phase === 'submitted')

  return (
    <div className="chat-col" data-account={account.id}>
      {snap?.simulated && <div className="chat-banner">模拟演练通道 · 非真实账号数据，不会发送到 Muse</div>}
      {snap?.transport === 'web-compat' && (
        <div className="chat-banner warn" title={snap.warning}>
          网页兼容通道 · 后台加载该账号完整网页（非轻量）
        </div>
      )}
      {!snap ? (
        <div className="chat-placeholder">正在连接轻量聊天…</div>
      ) : !snap.available && !visible ? (
        <div className="chat-placeholder">
          <p>这一列不在当前视口或分组内。滚动或切回这一列后再连接；也可以直接打开完整网页。</p>
          <div className="chat-placeholder-actions">
            <button className="set-btn" onClick={onOpenWeb}>
              打开完整网页
            </button>
          </div>
        </div>
      ) : !snap.available ? (
        <div className="chat-placeholder">
          <p>{snap.reason ?? '轻量聊天不可用'}</p>
          <div className="chat-placeholder-actions">
            <button className="set-btn primary" onClick={onOpenWeb}>
              打开完整网页
            </button>
            <button className="set-btn" onClick={() => void syncNow()}>
              重试
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="chat-status">
            <span className={`chat-conn ${snap.connection ?? 'unknown'}`}>{conn}</span>
            {snap.syncing && <span className="chat-sync">待核对</span>}
            {latestTurn && <span className="chat-turn">{latestTurn}</span>}
            <button className="chat-link" onClick={() => void syncNow()}>
              同步历史
            </button>
          </div>
          <div className="chat-list" ref={listRef} onScroll={onScroll}>
            {snap.hasMoreHistory && (
              <button className="chat-more" onClick={() => void loadOlder()}>
                加载更早消息
              </button>
            )}
            {snap.older.map((m) => (
              <div key={m.messageId} className={`chat-msg older ${m.role}`}>
                <div className="chat-text">{m.text}</div>
              </div>
            ))}
            {messages.map((m) => (
              <div key={m.messageId} className={`chat-msg ${m.role}`}>
                {m.role === 'assistant' && m.owner === '归属未确定' && <span className="chat-owner">归属未确定</span>}
                <div className="chat-text">
                  {m.text}
                  {m.role === 'assistant' && !m.ended && <span className="chat-caret" />}
                </div>
                {m.hasAttachment && (
                  <button className="chat-attach" title="附件/卡片无法在轻量列完整展示" onClick={onOpenWeb}>
                    含附件或卡片 · 在完整网页查看
                  </button>
                )}
              </div>
            ))}
            {local.map((s) => (
              <div key={s.sendId} className="chat-msg user local">
                <div className="chat-text">{s.text}</div>
                <div className={`chat-send-state ${s.phase}`}>
                  {s.phase === 'observed' && '发送中…'}
                  {s.phase === 'submitted' && '已提交，待核对'}
                  {s.phase === 'failed-before-submit' && '未提交（点击前失败）'}
                  {s.phase === 'unknown' && '投递结果未知，不会自动重发'}
                </div>
                {s.phase === 'unknown' && (
                  <div className="chat-actions">
                    <button className="chat-link" onClick={() => void verify(s.sendId)}>
                      核对历史
                    </button>
                    <button className="chat-link" onClick={onOpenWeb}>
                      打开网页
                    </button>
                  </div>
                )}
                {s.phase === 'failed-before-submit' && (
                  <div className="chat-actions">
                    <button className="chat-link" disabled={sending} onClick={() => void resend(s.sendId, s.text)}>
                      重新发送
                    </button>
                    <button className="chat-link" onClick={onOpenWeb}>
                      打开网页
                    </button>
                  </div>
                )}
              </div>
            ))}
            {messages.length === 0 && local.length === 0 && subtasks.length === 0 && (
              <div className="chat-empty">还没有消息。输入内容后回车发送；附件和审批请用完整网页处理。</div>
            )}
          </div>
          {!follow && (
            <button className="chat-unread" onClick={scrollToBottom}>
              {unread > 0 ? `${unread} 条新消息 ↓` : '回到底部 ↓'}
            </button>
          )}
          {subtasks.length > 0 && (
            <div className="chat-subtasks">
              <div className="chat-subtasks-title">子任务 / 工具进度（独立于主回复）</div>
              {subtasks.map((s) => (
                <div key={s.messageId} className="chat-subtask">
                  {s.text || '…'}
                </div>
              ))}
            </div>
          )}
          {snap.active.length > 0 && (
            <div className="chat-active">
              {snap.active.map((w) => (
                <span key={`${w.turnId}:${w.workId}`} className={`chat-work ${w.kind}`}>
                  {w.kind === 'approval' ? '等待审批（请到完整网页处理）' : w.kind === 'tool' ? '工具运行中' : '子任务运行中'}
                </span>
              ))}
            </div>
          )}
          {(actionError ?? snap.error) && <div className="chat-error">{actionError ?? snap.error}</div>}
          <div className="chat-compose">
            <textarea
              className="chat-input"
              rows={2}
              value={draft}
              placeholder={
                snap.simulated
                  ? '输入消息（模拟演练，不会发到 Muse）'
                  : snap.transport === 'web-compat'
                    ? '输入消息（网页兼容通道：真实账号）'
                    : '输入消息'
              }
              spellCheck={false}
              onChange={(e) => updateDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void submit()
                }
              }}
            />
            <div className="chat-compose-foot">
              <button className="chat-link" onClick={onOpenWeb}>
                打开完整网页
              </button>
              <button className="set-btn primary chat-send" disabled={!draft.trim() || busy} onClick={() => void submit()}>
                {sending ? '发送中…' : '发送'}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
