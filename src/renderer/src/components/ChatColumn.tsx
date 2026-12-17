import { useEffect, useRef, useState } from 'react'
import type { Account } from '../../../shared/types'
import type { AttachmentInfo, ChatSnapshot, LightChatRules } from '../../../shared/chat'
import { getDraft, setDraft } from '../chatDraft'

interface Props {
  account: Account
  /** 所在列在可见分组内、在视口内且窗口未最小化 */
  visible: boolean
  lightChat: LightChatRules
  /** 打开该账号的完整网页（审批、附件/卡片、上传等） */
  onOpenWeb?: () => void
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

const ATTACH_LABEL: Record<AttachmentInfo['kind'], string> = {
  image: '图片',
  file: '文件',
  card: '卡片',
  unknown: '附件'
}

const formatSize = (n?: number): string => {
  if (!n || n <= 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

const formatTime = (at: number): string => {
  const d = new Date(at)
  if (!Number.isFinite(d.getTime())) return ''
  try {
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

// 轻量正文渲染：只按文本处理，支持围栏代码块、行内代码和粗体；不执行/注入 HTML。
function InlineText({ text }: { text: string }): React.JSX.Element {
  const parts = text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g)
  return (
    <>
      {parts.map((p, i) => {
        if (p.startsWith('**') && p.endsWith('**') && p.length > 4) return <strong key={i}>{p.slice(2, -2)}</strong>
        if (p.startsWith('`') && p.endsWith('`') && p.length > 2) return <code key={i} className="chat-inline-code">{p.slice(1, -1)}</code>
        return <span key={i}>{p}</span>
      })}
    </>
  )
}

function MessageBody({ text }: { text: string }): React.JSX.Element {
  const segments = text.split('```')
  if (segments.length === 1) {
    return (
      <div className="chat-text">
        <InlineText text={text} />
      </div>
    )
  }
  return (
    <div className="chat-text">
      {segments.map((seg, i) => {
        if (i % 2 === 1) {
          const body = seg.replace(/^[a-zA-Z0-9_+-]*\n/, '')
          return (
            <pre key={i} className="chat-code">
              <code>{body}</code>
            </pre>
          )
        }
        return seg ? <InlineText key={i} text={seg} /> : null
      })}
    </div>
  )
}

const IconPlus = (): React.JSX.Element => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <path d="M12 5v14M5 12h14" />
  </svg>
)
const IconArrowUp = (): React.JSX.Element => (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 19V5" />
    <path d="m5.5 11.5 6.5-6.5 6.5 6.5" />
  </svg>
)
const IconStop = (): React.JSX.Element => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
    <rect x="5" y="5" width="14" height="14" rx="2.5" />
  </svg>
)
const IconImage = (): React.JSX.Element => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <circle cx="8.5" cy="9.5" r="1.5" />
    <path d="m4 17 5-4.5 4 3.5 3-2.5 4 3.5" />
  </svg>
)
const IconFile = (): React.JSX.Element => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 3h8l4 4v14H6z" />
    <path d="M14 3v4h4" />
  </svg>
)
const IconCard = (): React.JSX.Element => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="5" width="18" height="14" rx="2.5" />
    <path d="M7 10h10M7 14h6" />
  </svg>
)

function TypingDots({ small }: { small?: boolean }): React.JSX.Element {
  return (
    <span className={`typing-dots ${small ? 'small' : ''}`} aria-hidden="true">
      <i /><i /><i />
    </span>
  )
}

const IconCheck = (): React.JSX.Element => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="m5 12.5 4.5 4.5L19 7.5" />
  </svg>
)

function AttachmentCards({
  items,
  hasAttachment,
  onOpenWeb
}: {
  items?: AttachmentInfo[]
  hasAttachment?: boolean
  onOpenWeb?: () => void
}): React.JSX.Element | null {
  if (items?.length) {
    return (
      <div className="chat-attachments">
        {items.map((a, i) => (
          <button
            key={`${a.kind}-${a.title}-${i}`}
            className={`chat-attach-card ${a.kind}`}
            title="附件/卡片无法在轻量列完整渲染，点击在完整网页查看"
            onClick={onOpenWeb}
          >
            <span className="chat-attach-icon">
              {a.kind === 'image' ? <IconImage /> : a.kind === 'file' ? <IconFile /> : <IconCard />}
            </span>
            <span className="chat-attach-meta">
              <span className="chat-attach-title">{a.title}</span>
              <span className="chat-attach-sub">
                {ATTACH_LABEL[a.kind]}
                {a.mime ? ` · ${a.mime}` : ''}
                {a.sizeBytes ? ` · ${formatSize(a.sizeBytes)}` : ''}
                {a.host ? ` · ${a.host}` : ''}
                {' · 在完整网页查看'}
              </span>
            </span>
          </button>
        ))}
      </div>
    )
  }
  if (!hasAttachment) return null
  return (
    <button className="chat-attach" title="附件/卡片无法在轻量列完整展示" onClick={onOpenWeb}>
      含附件或卡片 · 在完整网页查看
    </button>
  )
}

export function ChatColumn({ account, visible, lightChat, onOpenWeb, onSeen }: Props): React.JSX.Element {
  const [snap, setSnap] = useState<ChatSnapshot | null>(null)
  const [draft, setDraftState] = useState(() => getDraft(account.id))
  const [sending, setSending] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [follow, setFollow] = useState(true)
  const [unread, setUnread] = useState(0)
  const [sentFlash, setSentFlash] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const followRef = useRef(true)
  const prevCount = useRef(0)
  const prevOlder = useRef(0)
  const loadingOlder = useRef(false)
  const prevPhases = useRef<Map<string, string>>(new Map())
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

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
      .catch((e: unknown) => {
        if (!alive) return
        setActionError(String(e))
        void window.panel.chat
          .snapshot(account.id)
          .then((s) => alive && setSnap(s))
          .catch(() => {})
      })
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

  // 输入框随内容自适应高度（上限 120px）
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`
  }, [draft])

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

  // 发送成功后短暂显示「已发送」；不展示技术性中间态
  useEffect(() => {
    const sends = snap?.sends ?? []
    const prev = prevPhases.current
    for (const send of sends) {
      const old = prev.get(send.sendId)
      if (send.phase === 'verified' && old && old !== 'verified' && send.messageId) {
        setSentFlash(send.messageId)
        if (flashTimer.current) clearTimeout(flashTimer.current)
        flashTimer.current = setTimeout(() => setSentFlash(null), 2500)
      }
      prev.set(send.sendId, send.phase)
    }
  }, [snap?.sends])

  useEffect(
    () => () => {
      if (flashTimer.current) clearTimeout(flashTimer.current)
    },
    []
  )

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

  const attachFiles = async (files: FileList | null): Promise<void> => {
    if (!files?.length) return
    setActionError(null)
    for (const file of Array.from(files)) {
      if (file.size > 8 * 1024 * 1024) {
        setActionError(`「${file.name}」超过轻量模式 8MB 上限`)
        continue
      }
      try {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const fr = new FileReader()
          fr.onload = () => resolve(String(fr.result ?? ''))
          fr.onerror = () => reject(fr.error ?? new Error('读取文件失败'))
          fr.readAsDataURL(file)
        })
        const idx = dataUrl.indexOf(',')
        const dataBase64 = idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl
        const r = await window.panel.chat.attach(account.id, {
          name: file.name,
          mime: file.type || 'application/octet-stream',
          size: file.size,
          dataBase64
        })
        setSnap(r.snapshot)
        if (!r.ok) setActionError(r.error ?? '添加附件失败')
      } catch (e) {
        setActionError(String(e))
      }
    }
    if (fileRef.current) fileRef.current.value = ''
  }

  const removeAttachment = async (id: string): Promise<void> => {
    setActionError(null)
    try {
      setSnap(await window.panel.chat.removeAttachment(account.id, id))
    } catch (e) {
      setActionError(String(e))
    }
  }

  const submit = async (): Promise<void> => {
    const text = draft
    const hasAttachments = (snap?.pendingAttachments?.length ?? 0) > 0
    if ((!text.trim() && !hasAttachments) || sending) return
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

  const cancelGeneration = async (): Promise<void> => {
    if (cancelling) return
    setActionError(null)
    setCancelling(true)
    try {
      const r = await window.panel.chat.cancel(account.id)
      setSnap(r.snapshot)
      if (!r.ok) setActionError(r.error ?? '停止生成失败')
    } catch (e) {
      setActionError(String(e))
    } finally {
      setCancelling(false)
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
  const streaming =
    messages.some((m) => m.role === 'assistant' && !m.ended) || subtasks.some((s) => !s.ended)
  const localSending = local.some((s) => s.phase === 'observed' || s.phase === 'submitted')
  const hasOpenAssistant = messages.some((m) => m.role === 'assistant' && !m.ended)
  const lastMain = messages.filter((m) => m.role !== 'subtask').at(-1)
  const waitingForReply = !hasOpenAssistant && !localSending && lastMain?.role === 'user'
  const hasActiveWork = (snap?.active?.length ?? 0) > 0
  const typingLabel = hasActiveWork ? 'AI 正在处理任务…' : 'AI 正在思考…'
  const hasApproval =
    (snap?.active.some((w) => w.kind === 'approval') ?? false) ||
    Object.values(snap?.turns ?? {}).includes('等待审批')
  let lastShownAt = 0

  return (
    <div className={`chat-col ${hasApproval ? 'has-approval' : ''}`} data-account={account.id}>
      {snap?.simulated && <div className="chat-banner">模拟演练通道 · 非真实账号数据，不会发送到 Muse</div>}
      {!snap ? (
        <div className="chat-placeholder">正在连接轻量聊天…</div>
      ) : !snap.available && !visible ? (
        <div className="chat-placeholder">
          <p>这一列不在当前视口或分组内。滚动或切回这一列后再连接。</p>
        </div>
      ) : !snap.available ? (
        <div className="chat-placeholder">
          <p>{snap.reason ?? '轻量聊天不可用'}</p>
          <div className="chat-placeholder-actions">
            {onOpenWeb && (
              <button className="set-btn primary" onClick={onOpenWeb}>
                打开完整网页
              </button>
            )}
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
          {hasApproval && (
            <div className="chat-approval-bar">
              <span>等待审批 · 需要到完整网页里处理</span>
              {onOpenWeb && (
                <button className="chat-approval-btn" onClick={onOpenWeb}>
                  打开完整网页
                </button>
              )}
            </div>
          )}
          <div className="chat-list" ref={listRef} onScroll={onScroll}>
            {snap.hasMoreHistory && (
              <button className="chat-more" onClick={() => void loadOlder()}>
                加载更早消息
              </button>
            )}
            {snap.older.map((m) => (
              <div key={m.messageId} className={`chat-row ${m.role} older`}>
                <div className={`chat-msg ${m.role}`}>
                  <MessageBody text={m.text} />
                  <AttachmentCards items={m.attachments} hasAttachment={m.hasAttachment} onOpenWeb={onOpenWeb} />
                </div>
              </div>
            ))}
            {messages.map((m) => {
              const showTime = !!m.at && (!lastShownAt || m.at - lastShownAt > 10 * 60 * 1000)
              if (m.at) lastShownAt = m.at
              return (
                <div key={m.messageId} className="chat-msg-group">
                  {showTime && <div className="chat-time">{formatTime(m.at)}</div>}
                  <div className={`chat-row ${m.role}`}>
                    <div className={`chat-msg ${m.role}${m.role === 'assistant' && !m.ended && !m.text ? ' typing' : ''}`}>
                      {m.role === 'assistant' && !m.ended && !m.text ? (
                        <div className="chat-typing">
                          <TypingDots />
                          <span>{typingLabel}</span>
                        </div>
                      ) : (
                        <>
                          <MessageBody text={m.text} />
                          {m.role === 'assistant' && !m.ended && <span className="chat-caret" />}
                          {m.role === 'assistant' && !m.ended && m.text && (
                            <div className="chat-generating-foot">
                              <TypingDots small />
                              <span>正在生成回复…</span>
                            </div>
                          )}
                        </>
                      )}
                      <AttachmentCards items={m.attachments} hasAttachment={m.hasAttachment} onOpenWeb={onOpenWeb} />
                      {m.role === 'user' && sentFlash === m.messageId && (
                        <div className="chat-sent-state">
                          <IconCheck /> 已发送
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
            {local.map((s) => (
              <div key={s.sendId} className="chat-msg-group">
                <div className="chat-row user">
                  <div className="chat-msg user local">
                    <MessageBody text={s.text} />
                    <AttachmentCards items={s.attachments} hasAttachment={!!s.attachments?.length} onOpenWeb={onOpenWeb} />
                    <div className={`chat-send-state ${s.phase}`}>
                      {(s.phase === 'observed' || s.phase === 'submitted') && '发送中…'}
                      {s.phase === 'failed-before-submit' && '未发送（点击前失败）'}
                      {s.phase === 'unknown' && '投递结果未知，不会自动重发'}
                    </div>
                    {s.phase === 'unknown' && (
                      <div className="chat-actions">
                        <button className="chat-link" onClick={() => void verify(s.sendId)}>
                          核对历史
                        </button>
                      </div>
                    )}
                    {s.phase === 'failed-before-submit' && (
                      <div className="chat-actions">
                        <button className="chat-link" disabled={sending} onClick={() => void resend(s.sendId, s.text)}>
                          重新发送
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ))}
            {messages.length === 0 && local.length === 0 && subtasks.length === 0 && (
              <div className="chat-empty">还没有消息。输入内容后回车发送。</div>
            )}
            {waitingForReply && (
              <div className="chat-msg-group">
                <div className="chat-row assistant">
                  <div className="chat-msg assistant typing">
                    <div className="chat-typing">
                      <TypingDots />
                      <span>{typingLabel}</span>
                    </div>
                  </div>
                </div>
              </div>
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
          {snap.active.some((w) => w.kind === 'approval') && (
            <div className="chat-active">
              {snap.active
                .filter((w) => w.kind === 'approval')
                .map((w) => (
                  <button
                    key={`${w.turnId}:${w.workId}`}
                    className="chat-work approval action"
                    onClick={onOpenWeb}
                    title="在完整网页里处理审批"
                  >
                    等待审批{onOpenWeb ? ' · 去处理' : ''}
                  </button>
                ))}
            </div>
          )}
          {(actionError ?? snap.error) && <div className="chat-error">{actionError ?? snap.error}</div>}
          <div className="chat-composer">
            <input
              ref={fileRef}
              className="chat-file-input"
              type="file"
              multiple
              onChange={(e) => void attachFiles(e.target.files)}
            />
            {(snap.pendingAttachments?.length ?? 0) > 0 && (
              <div className="chat-pending-attachments">
                {snap.pendingAttachments!.map((a) => (
                  <span key={a.id} className="chat-pending-chip" title={`${a.name} · ${formatSize(a.size)}`}>
                    <span className="chat-pending-name">{a.name}</span>
                    <button
                      className="chat-pending-remove"
                      title="移除附件"
                      aria-label={`移除 ${a.name}`}
                      onClick={() => void removeAttachment(a.id)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
            <div className="chat-compose-pill">
              <button
                className="chat-plus"
                title="添加图片或文件（单个 ≤8MB，最多 5 个）"
                aria-label="添加附件"
                onClick={() => fileRef.current?.click()}
              >
                <IconPlus />
              </button>
              <textarea
                ref={inputRef}
                className="chat-input"
                rows={1}
                value={draft}
                placeholder={snap.simulated ? '输入消息（模拟演练，不会发到 Muse）' : '消息'}
                spellCheck={false}
                onChange={(e) => updateDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void submit()
                  }
                }}
              />
              {streaming ? (
                <button
                  className="chat-round-btn chat-stop"
                  title="停止生成"
                  aria-label="停止生成"
                  disabled={cancelling}
                  onClick={() => void cancelGeneration()}
                >
                  <IconStop />
                </button>
              ) : (
                <button
                  className="chat-round-btn chat-send"
                  title="发送"
                  aria-label="发送"
                  disabled={(!draft.trim() && (snap.pendingAttachments?.length ?? 0) === 0) || busy}
                  onClick={() => void submit()}
                >
                  <IconArrowUp />
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}
