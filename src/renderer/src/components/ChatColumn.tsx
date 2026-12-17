import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { Account } from '../../../shared/types'
import { ATTACHMENT_LIMITS } from '../../../shared/chat'
import type { AttachmentInfo, ChatSnapshot } from '../../../shared/chat'
import { getDraft, setDraft } from '../chatDraft'
import { chatStore } from '../chatStore'
import { resourceCacheKey, getCachedText, getCachedImage, loadResourceText, loadResourceImage, clearAccountResourceCache } from '../resourceCache'

interface Props {
  account: Account
  /** 所在列在可见分组内、在视口内且窗口未最小化 */
  visible: boolean
  /** 可见时上报已看到的最新消息（用于分组未读提醒） */
  onSeen?: (messageId: string) => void
}

const ATTACH_LABEL: Record<AttachmentInfo['kind'], string> = {
  image: '图片',
  file: '文件',
  card: '交互内容',
  markdown: 'Markdown',
  unknown: '附件'
}

const isLoginRequiredReason = (reason?: string): boolean =>
  !!reason && /LOGIN_REQUIRED|登录已失效|IDENTITY_UNKNOWN|无法核对当前登录身份/.test(reason)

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

function CopyButton({ text, label = '复制' }: { text: string; label?: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    []
  )
  return (
    <button
      className={`chat-copy-btn ${copied ? 'done' : ''}`}
      onClick={(e) => {
        e.stopPropagation()
        void window.panel.copyText(text).then(() => {
          setCopied(true)
          if (timer.current) clearTimeout(timer.current)
          timer.current = setTimeout(() => setCopied(false), 1500)
        })
      }}
    >
      {copied ? '已复制' : label}
    </button>
  )
}

function MarkdownCard({
  title,
  text,
  extra,
  cardRef
}: {
  title: string
  text: string
  extra?: React.ReactNode
  cardRef?: React.Ref<HTMLDivElement>
}): React.JSX.Element {
  return (
    <div className="chat-md-card" ref={cardRef}>
      <div className="chat-md-head">
        <span className="chat-md-lang">{title}</span>
        <span className="chat-md-actions">
          {extra}
          <CopyButton text={text} />
        </span>
      </div>
      <pre className="chat-code">
        <code>{text.length > 4000 ? text.slice(0, 4000) + '\n…' : text}</code>
      </pre>
    </div>
  )
}

const MessageBody = memo(function MessageBody({ text }: { text: string }): React.JSX.Element {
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
          const nl = seg.indexOf('\n')
          const first = nl >= 0 ? seg.slice(0, nl).trim() : ''
          const isLang = nl >= 0 && /^[a-zA-Z0-9_+.#-]{0,24}$/.test(first)
          const lang = isLang ? first : ''
          const body = isLang ? seg.slice(nl + 1) : seg
          return <MarkdownCard key={i} title={lang || 'Markdown / 代码'} text={body.replace(/\n$/, '')} />
        }
        return seg ? <InlineText key={i} text={seg} /> : null
      })}
    </div>
  )
})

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

// ---------- 生成物资源预览/下载（图片 / Markdown / 文件） ----------
type PreviewImage = { title: string; dataUrl: string }

function useNearViewport(rootMargin = '260px'): [(node: HTMLDivElement | null) => void, boolean] {
  const [node, setNode] = useState<HTMLDivElement | null>(null)
  const [near, setNear] = useState(false)
  const setRef = useCallback((el: HTMLDivElement | null) => setNode(el), [])
  useEffect(() => {
    if (!node) {
      setNear(false)
      return
    }
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true)
      return
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) setNear(e.isIntersecting)
      },
      { rootMargin, threshold: 0 }
    )
    io.observe(node)
    return () => io.disconnect()
  }, [node, rootMargin])
  return [setRef, near]
}

function useResourceText(
  accountId: string,
  identity: string | undefined,
  resourceId: string | undefined,
  active: boolean
): { loading: boolean; text?: string; error?: string; retry: () => void } {
  const [nonce, setNonce] = useState(0)
  const key = resourceId ? resourceCacheKey(accountId, identity, resourceId) : ''
  const [state, setState] = useState<{ loading: boolean; text?: string; error?: string }>(() => {
    if (!resourceId) return { loading: false }
    const cached = getCachedText(key)
    return cached != null ? { loading: false, text: cached } : { loading: false }
  })
  useEffect(() => {
    if (!resourceId || !active) {
      // 离开可视区域：释放组件内文本引用（缓存仍按预算保留），回来时再取
      setState((prev) => (prev.loading || prev.text || prev.error ? { loading: false } : prev))
      return
    }
    const cached = getCachedText(key)
    if (cached != null) {
      setState({ loading: false, text: cached })
      return
    }
    let alive = true
    setState({ loading: true })
    void loadResourceText(accountId, resourceId, key).then((r) => {
      if (!alive) return
      if (r.ok) setState({ loading: false, text: r.text })
      else setState({ loading: false, error: r.error })
    })
    return () => {
      alive = false
    }
  }, [accountId, resourceId, key, active, nonce])
  return { ...state, retry: () => setNonce((n) => n + 1) }
}

function useResourceImage(
  accountId: string,
  identity: string | undefined,
  resourceId: string | undefined,
  active: boolean
): { loading: boolean; dataUrl?: string; error?: string; retry: () => void } {
  const [nonce, setNonce] = useState(0)
  const key = resourceId ? resourceCacheKey(accountId, identity, resourceId) : ''
  const [state, setState] = useState<{ loading: boolean; dataUrl?: string; error?: string }>(() => {
    if (!resourceId) return { loading: false }
    const cached = getCachedImage(key)
    return cached ? { loading: false, dataUrl: cached } : { loading: false }
  })
  useEffect(() => {
    if (!resourceId || !active) {
      setState((prev) => (prev.loading || prev.dataUrl || prev.error ? { loading: false } : prev))
      return
    }
    const cached = getCachedImage(key)
    if (cached) {
      setState({ loading: false, dataUrl: cached })
      return
    }
    let alive = true
    setState({ loading: true })
    void loadResourceImage(accountId, resourceId, key).then((r) => {
      if (!alive) return
      if (r.ok) setState({ loading: false, dataUrl: r.dataUrl })
      else setState({ loading: false, error: r.error })
    })
    return () => {
      alive = false
    }
  }, [accountId, resourceId, key, active, nonce])
  return { ...state, retry: () => setNonce((n) => n + 1) }
}

function useResourceDownload(
  accountId: string,
  onToast?: (text: string) => void
): { busy: boolean; download: (resourceId?: string) => void } {
  const [busy, setBusy] = useState(false)
  const download = (resourceId?: string): void => {
    if (!resourceId || busy) return
    setBusy(true)
    window.panel.chat
      .saveResource(accountId, resourceId)
      .then((r) => {
        if (!r.ok) onToast?.(r.error || '保存失败')
        else if (!r.canceled) onToast?.(`已保存${r.path ? `：${r.path.split('/').pop()}` : ''}`)
      })
      .catch(() => onToast?.('保存失败'))
      .finally(() => setBusy(false))
  }
  return { busy, download }
}

function AttachmentImageCard({
  accountId,
  cacheIdentity,
  a,
  onPreview,
  onToast
}: {
  accountId: string
  cacheIdentity?: string
  a: AttachmentInfo
  onPreview?: (img: PreviewImage) => void
  onToast?: (text: string) => void
}): React.JSX.Element {
  const [cardRef, near] = useNearViewport()
  const { loading, dataUrl, error, retry } = useResourceImage(accountId, cacheIdentity, a.resourceId, near)
  const { busy, download } = useResourceDownload(accountId, onToast)
  return (
    <div className="chat-attach-image" ref={cardRef}>
      {loading ? (
        <div className="chat-attach-imgload">
          <span className="chat-spinner" /> 图片加载中…
        </div>
      ) : error ? (
        <div className="chat-attach-imgerr">
          <span className="chat-attach-err">{error}</span>
          <span className="chat-attach-inline-actions">
            <button className="chat-attach-btn" onClick={retry}>
              重试
            </button>
            <button className="chat-attach-btn" disabled={busy} onClick={() => download(a.resourceId)}>
              {busy ? '保存中…' : '下载'}
            </button>
          </span>
        </div>
      ) : dataUrl ? (
        <button
          className="chat-attach-imgbtn"
          title="点击查看大图"
          onClick={() => onPreview?.({ title: a.title, dataUrl })}
        >
          <img src={dataUrl} alt={a.title} loading="lazy" />
        </button>
      ) : null}
      <div className="chat-attach-imgmeta">
        <span className="chat-attach-meta">
          <span className="chat-attach-title" title={a.title}>
            {a.title}
          </span>
          <span className="chat-attach-sub">
            图片{a.mime ? ` · ${a.mime}` : ''}
            {a.sizeBytes ? ` · ${formatSize(a.sizeBytes)}` : ''}
          </span>
        </span>
        <button className="chat-attach-btn" disabled={busy} onClick={() => download(a.resourceId)}>
          {busy ? '保存中…' : '下载'}
        </button>
      </div>
    </div>
  )
}

function AttachmentMarkdownCard({
  accountId,
  cacheIdentity,
  a,
  onToast
}: {
  accountId: string
  cacheIdentity?: string
  a: AttachmentInfo
  onToast?: (text: string) => void
}): React.JSX.Element {
  const inline = !!a.text
  const [cardRef, near] = useNearViewport()
  const { loading, text, error, retry } = useResourceText(accountId, cacheIdentity, inline ? undefined : a.resourceId, near)
  const { busy, download } = useResourceDownload(accountId, onToast)
  const downloadBtn = a.resourceId ? (
    <button className="chat-copy-btn" disabled={busy} onClick={() => download(a.resourceId)}>
      {busy ? '保存中…' : '下载'}
    </button>
  ) : null
  if (inline && a.text) return <MarkdownCard title={a.title} text={a.text} extra={downloadBtn} cardRef={cardRef} />
  if (loading) {
    return (
      <div className="chat-attach-card markdown" ref={cardRef}>
        <span className="chat-attach-icon">
          <IconFile />
        </span>
        <span className="chat-attach-meta">
          <span className="chat-attach-title">{a.title}</span>
          <span className="chat-attach-sub">Markdown · 加载预览…</span>
        </span>
      </div>
    )
  }
  if (error) {
    return (
      <div className="chat-attach-card file" ref={cardRef}>
        <span className="chat-attach-icon">
          <IconFile />
        </span>
        <span className="chat-attach-meta">
          <span className="chat-attach-title" title={a.title}>
            {a.title}
          </span>
          <span className="chat-attach-sub">{a.missing ? '文件已失效' : `Markdown · ${error}`}</span>
        </span>
        <span className="chat-attach-inline-actions">
          {!a.missing && (
            <button className="chat-attach-btn" onClick={retry}>
              重试
            </button>
          )}
          {downloadBtn}
        </span>
      </div>
    )
  }
  if (text != null) return <MarkdownCard title={a.title} text={text} extra={downloadBtn} cardRef={cardRef} />
  return (
    <div className="chat-attach-card markdown" ref={cardRef}>
      <span className="chat-attach-icon">
        <IconFile />
      </span>
      <span className="chat-attach-meta">
        <span className="chat-attach-title">{a.title}</span>
        <span className="chat-attach-sub">Markdown</span>
      </span>
      {downloadBtn}
    </div>
  )
}

function AttachmentGenericCard({
  accountId,
  a,
  onOptionPick,
  onToast,
  onOfficial,
  sendLocked
}: {
  accountId: string
  a: AttachmentInfo
  onOptionPick?: (label: string) => void
  onToast?: (text: string) => void
  onOfficial?: () => void
  sendLocked?: boolean
}): React.JSX.Element {
  const { busy, download } = useResourceDownload(accountId, onToast)
  return (
    <div className={`chat-attach-card ${a.kind}`}>
      <span className="chat-attach-icon">
        {a.kind === 'image' ? <IconImage /> : a.kind === 'file' || a.kind === 'markdown' ? <IconFile /> : <IconCard />}
      </span>
      <span className="chat-attach-meta">
        <span className="chat-attach-title" title={a.title}>
          {a.title}
        </span>
        <span className="chat-attach-sub">
          {ATTACH_LABEL[a.kind]}
          {a.mime ? ` · ${a.mime}` : ''}
          {a.sizeBytes ? ` · ${formatSize(a.sizeBytes)}` : ''}
          {a.host ? ` · ${a.host}` : ''}
          {a.missing ? ' · 文件已失效' : ''}
        </span>
        {a.subtitle && <span className="chat-attach-subtitle">{a.subtitle}</span>}
      </span>
      {a.resourceId && !a.missing ? (
        <button className="chat-attach-btn" disabled={busy} onClick={() => download(a.resourceId)}>
          {busy ? '保存中…' : '下载'}
        </button>
      ) : null}
      {a.link ? (
        <button
          className="chat-attach-btn"
          onClick={(e) => {
            e.stopPropagation()
            void window.panel.openExternal(a.link!).catch(() => onToast?.('链接无法打开'))
          }}
        >
          打开链接
        </button>
      ) : null}
      {a.complex ? (
        <div className="chat-attach-complex">
          <span>复杂交互卡片 · 应用内仅展示摘要，请在官方网页查看</span>
          {onOfficial ? (
            <button
              className="chat-attach-btn"
              onClick={(e) => {
                e.stopPropagation()
                onOfficial()
              }}
            >
              打开官方网页
            </button>
          ) : null}
        </div>
      ) : null}
      {a.links?.length ? (
        <div className="chat-attach-links">
          {a.links.map((l, i) => (
            <button
              key={`${l.url}-${i}`}
              className="chat-attach-link"
              title={l.url}
              onClick={(e) => {
                e.stopPropagation()
                void window.panel.openExternal(l.url).catch(() => onToast?.('链接无法打开'))
              }}
            >
              <span>{l.label}</span>
              {l.host && <small>{l.host}</small>}
            </button>
          ))}
        </div>
      ) : null}
      {a.options?.length ? (
        <div className="chat-options">
          {a.options.map((opt, j) => (
            <button
              key={`${opt.label}-${j}`}
              className="chat-option-btn"
              disabled={sendLocked}
              title={opt.description || opt.label}
              onClick={(e) => {
                e.stopPropagation()
                onOptionPick?.(opt.label)
              }}
            >
              <span>{opt.label}</span>
              {opt.description && <small>{opt.description}</small>}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function AttachmentCards({
  accountId,
  cacheIdentity,
  items,
  hasAttachment,
  onOptionPick,
  onPreviewImage,
  onToast,
  onOfficial,
  sendLocked
}: {
  accountId: string
  cacheIdentity?: string
  items?: AttachmentInfo[]
  hasAttachment?: boolean
  onOptionPick?: (label: string) => void
  onPreviewImage?: (img: PreviewImage) => void
  onToast?: (text: string) => void
  onOfficial?: () => void
  sendLocked?: boolean
}): React.JSX.Element | null {
  if (items?.length) {
    return (
      <div className="chat-attachments">
        {items.map((a, i) => {
          const key = `${a.kind}-${a.title}-${a.resourceId ?? i}`
          if (a.kind === 'markdown') {
            return <AttachmentMarkdownCard key={key} accountId={accountId} cacheIdentity={cacheIdentity} a={a} onToast={onToast} />
          }
          if (a.kind === 'image' && a.resourceId) {
            return (
              <AttachmentImageCard key={key} accountId={accountId} cacheIdentity={cacheIdentity} a={a} onPreview={onPreviewImage} onToast={onToast} />
            )
          }
          return (
            <AttachmentGenericCard
              key={key}
              accountId={accountId}
              a={a}
              onOptionPick={onOptionPick}
              onToast={onToast}
              onOfficial={onOfficial}
              sendLocked={sendLocked}
            />
          )
        })}
      </div>
    )
  }
  if (!hasAttachment) return null
  return <div className="chat-attach">含附件或内容（仅提示）</div>
}

interface ChatViewState {
  scrollTop: number
  follow: boolean
  unread: number
  olderVisibleCount: number
  lastMessageId?: string
}
const chatViewStates = new Map<string, ChatViewState>()
const MAX_OLDER_RENDER_STEP = 40

export function ChatColumn({ account, visible, onSeen }: Props): React.JSX.Element {
  const subscribeSnap = useCallback((cb: () => void) => chatStore.subscribeAccount(account.id, () => cb()), [account.id])
  const getSnap = useCallback(() => chatStore.getSnapshot(account.id), [account.id])
  const snap = useSyncExternalStore(subscribeSnap, getSnap, () => null)
  const setSnap = useCallback((s: ChatSnapshot) => { chatStore.seed(account.id, s) }, [account.id])
  const [draft, setDraftState] = useState(() => getDraft(account.id))
  const [sending, setSending] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [follow, setFollow] = useState(true)
  const [unread, setUnread] = useState(0)
  const [olderVisibleCount, setOlderVisibleCount] = useState(40)
  const [sentFlash, setSentFlash] = useState<string | null>(null)
  const [loginPhase, setLoginPhase] = useState<'idle' | 'detecting' | 'opening'>('idle')
  const [reconnecting, setReconnecting] = useState(false)
  const [confirmingIdentity, setConfirmingIdentity] = useState(false)
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false)
  const [sessionBusy, setSessionBusy] = useState(false)
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const [sessionsError, setSessionsError] = useState<string | null>(null)
  const [sessionActionFor, setSessionActionFor] = useState<string | null>(null)
  const [sessionRenaming, setSessionRenaming] = useState<{ sessionId: string; title: string } | null>(null)
  const [connectSlow, setConnectSlow] = useState(false)
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; text: string } | null>(null)
  const [previewImage, setPreviewImage] = useState<PreviewImage | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const followRef = useRef(true)
  const unreadRef = useRef(0)
  const scrollTopRef = useRef(0)
  const olderVisibleRef = useRef(40)
  const viewKeyRef = useRef('')
  const initializedViewRef = useRef(false)
  const wasVisibleRef = useRef(visible)
  const lastMessageIdRef = useRef<string | undefined>(undefined)
  const followRaf = useRef<number | null>(null)
  const prevCount = useRef(0)
  const prevOlder = useRef(0)
  const loadingOlder = useRef(false)
  const prevPhases = useRef<Map<string, string>>(new Map())
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const autoLoginAttempted = useRef(false)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastMarkedSeenKey = useRef<string>('')
  const sessionsFetchedKey = useRef<string>('')
  const draftKeyRef = useRef<string>(account.id)

  // 可见性 → 订阅/暂停订阅；不可见时主进程只保留有进行中工作的接收状态
  useEffect(() => {
    let alive = true
    void window.panel.chat
      .subscribe(account.id, visible)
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
  }, [account.id, visible])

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
    setDraft(draftKeyRef.current, text)
  }

  // 草稿按账号 + 会话隔离：切换会话时载入对应草稿（主会话沿用原账号键，兼容旧草稿）
  const activeConversationId = snap?.conversationId ?? 'main'
  const activeDraftKey = activeConversationId === 'main' ? account.id : `${account.id}::${activeConversationId}`
  const viewKey = `${account.id}::${activeConversationId}`

  // 隐藏列卸载渲染树后恢复滚动位置/跟随状态/未读数/已渲染旧历史数量（按账号+会话隔离）
  const saveViewState = useCallback((key = viewKeyRef.current): void => {
    if (!key) return
    chatViewStates.set(key, {
      scrollTop: scrollTopRef.current,
      follow: followRef.current,
      unread: unreadRef.current,
      olderVisibleCount: olderVisibleRef.current,
      ...(lastMessageIdRef.current ? { lastMessageId: lastMessageIdRef.current } : {})
    })
  }, [])
  useEffect(() => {
    if (viewKeyRef.current && viewKeyRef.current !== viewKey) saveViewState()
    viewKeyRef.current = viewKey
    initializedViewRef.current = false
    prevCount.current = 0
    prevOlder.current = 0
    const saved = chatViewStates.get(viewKey)
    if (saved) {
      scrollTopRef.current = saved.scrollTop
      followRef.current = saved.follow
      unreadRef.current = saved.unread
      olderVisibleRef.current = saved.olderVisibleCount || 40
      lastMessageIdRef.current = saved.lastMessageId
      setFollow(saved.follow)
      setUnread(saved.unread)
      setOlderVisibleCount(olderVisibleRef.current)
    } else {
      scrollTopRef.current = 0
      followRef.current = true
      unreadRef.current = 0
      olderVisibleRef.current = 40
      lastMessageIdRef.current = undefined
      setFollow(true)
      setUnread(0)
      setOlderVisibleCount(40)
    }
    return () => {
      saveViewState(viewKey)
    }
  }, [viewKey, saveViewState])

  // 身份变化时让资源缓存按账号+身份隔离失效
  const resourceIdentityRef = useRef(snap?.identity)
  useEffect(() => {
    if (resourceIdentityRef.current && snap?.identity && resourceIdentityRef.current !== snap.identity) {
      clearAccountResourceCache(account.id)
    }
    resourceIdentityRef.current = snap?.identity
  }, [snap?.identity, account.id])

  // 端到端显示延迟：快照渲染帧后上报主进程用于统计
  useEffect(() => {
    if (!snap?.publishedAt) return
    const raf = requestAnimationFrame(() => {
      const ms = Date.now() - (snap.publishedAt ?? Date.now())
      void window.panel.chat.reportLatency(ms).catch(() => {})
    })
    return () => cancelAnimationFrame(raf)
  }, [snap])
  useEffect(() => {
    if (draftKeyRef.current === activeDraftKey) return
    draftKeyRef.current = activeDraftKey
    setDraftState(getDraft(activeDraftKey))
  }, [activeDraftKey])

  // 隐藏/水平视口外：保存滚动位置并清掉临时菜单；恢复可见时还原锚点与未读
  useEffect(() => {
    if (wasVisibleRef.current && !visible) {
      saveViewState()
      if (previewImage) setPreviewImage(null)
      if (ctxMenu) setCtxMenu(null)
    }
    if (!visible) {
      wasVisibleRef.current = false
      return
    }
    if (!wasVisibleRef.current) {
      wasVisibleRef.current = true
      const saved = chatViewStates.get(viewKeyRef.current)
      const m = snap?.messages ?? []
      if (saved) {
        if (!saved.follow && saved.lastMessageId) {
          const idx = m.findIndex((x) => x.messageId === saved.lastMessageId)
          if (idx >= 0) {
            const extra = m.slice(idx + 1).filter((x) => x.role === 'assistant').length
            if (extra > 0) {
              const n = saved.unread + extra
              unreadRef.current = n
              setUnread(n)
            }
          }
        }
        const raf = requestAnimationFrame(() => {
          const el = listRef.current
          if (!el) return
          if (saved.follow) el.scrollTop = el.scrollHeight
          else el.scrollTop = Math.max(0, Math.min(saved.scrollTop, el.scrollHeight - el.clientHeight))
        })
        prevCount.current = (snap?.messages.length ?? 0) + (snap?.subtasks.length ?? 0) + (snap?.local.length ?? 0)
        prevOlder.current = snap?.older.length ?? 0
        return () => cancelAnimationFrame(raf)
      }
    }
  }, [visible, snap, previewImage, ctxMenu, saveViewState])

  // 新快照：底部时才跟随输出（合并到动画帧，配合去掉 smooth 滚动），上翻时只累计新消息数
  useEffect(() => {
    if (!snap || !visible) return
    const total = (snap.messages.length ?? 0) + (snap.subtasks.length ?? 0) + (snap.local.length ?? 0)
    const olderLen = snap.older.length ?? 0
    const isFirst = !initializedViewRef.current
    const delta = isFirst ? 0 : total - prevCount.current
    prevCount.current = total
    const prepended = olderLen !== prevOlder.current
    prevOlder.current = olderLen
    lastMessageIdRef.current = snap.messages.at(-1)?.messageId ?? lastMessageIdRef.current
    if (isFirst) {
      initializedViewRef.current = true
      const saved = chatViewStates.get(viewKeyRef.current)
      // 隐藏期间若有新助手消息且原本不在底部，恢复未读提示
      if (saved && !saved.follow && saved.lastMessageId) {
        const idx = snap.messages.findIndex((m) => m.messageId === saved.lastMessageId)
        if (idx >= 0) {
          const extra = snap.messages.slice(idx + 1).filter((m) => m.role === 'assistant').length
          if (extra > 0) {
            const n = saved.unread + extra
            unreadRef.current = n
            setUnread(n)
          }
        }
      }
      const raf = requestAnimationFrame(() => {
        const el = listRef.current
        if (!el) return
        if (followRef.current) el.scrollTop = el.scrollHeight
        else el.scrollTop = Math.max(0, Math.min(scrollTopRef.current, el.scrollHeight - el.clientHeight))
      })
      return () => cancelAnimationFrame(raf)
    }
    if (prepended) return // 向上翻页自己保持位置，不当作新消息跟随
    if (followRef.current) {
      if (followRaf.current == null) {
        followRaf.current = requestAnimationFrame(() => {
          followRaf.current = null
          if (!visible || !followRef.current) return
          const el = listRef.current
          if (el) el.scrollTop = el.scrollHeight
        })
      }
    } else if (delta > 0) {
      const n = unreadRef.current + delta
      unreadRef.current = n
      setUnread(n)
    }
  }, [snap, visible])

  useEffect(
    () => () => {
      if (followRaf.current != null) {
        cancelAnimationFrame(followRaf.current)
        followRaf.current = null
      }
    },
    []
  )

  const loginMissing = !!snap && !snap.available && isLoginRequiredReason(snap.reason)

  // 未登录/登录失效：先动态检测，确认未登录后自动弹出独立登录窗口；已登录则直接显示聊天
  useEffect(() => {
    if (!visible) return
    if (snap?.available) {
      autoLoginAttempted.current = false
      setLoginPhase('idle')
      return
    }
    if (!loginMissing) {
      setLoginPhase('idle')
      return
    }
    if (autoLoginAttempted.current) return
    autoLoginAttempted.current = true
    let alive = true
    setLoginPhase('detecting')
    const timer = setTimeout(async () => {
      if (!alive) return
      setLoginPhase('opening')
      try {
        await window.panel.openLogin(account.id)
        if (!alive) return
        const s = await window.panel.chat.retry(account.id)
        if (alive) setSnap(s)
      } catch {}
      if (alive) setLoginPhase('idle')
    }, 500)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [visible, snap?.available, loginMissing, account.id])

  // 获得会话列表（主聊天 + 旁聊）；失败时清空 key 以便重试
  useEffect(() => {
    if (!visible || !snap?.available || snap.simulated || snap.connection !== 'online') return
    const key = `${account.id}:${snap.epoch ?? 0}:${snap.conversationId ?? 'main'}`
    if (sessionsFetchedKey.current === key) return
    sessionsFetchedKey.current = key
    void refreshSessions()
  }, [visible, snap?.available, snap?.simulated, snap?.connection, snap?.epoch, snap?.conversationId, account.id])

  // 每次打开会话菜单时刷新旁聊列表（避免首次静默失败后一直不显示旁聊）
  useEffect(() => {
    if (!sessionMenuOpen) return
    void refreshSessions()
  }, [sessionMenuOpen, account.id])

  // 会话菜单：点击外部 / Esc 关闭
  useEffect(() => {
    if (!sessionMenuOpen) return
    const close = (e: Event): void => {
      if (e.type === 'keydown' && (e as KeyboardEvent).key !== 'Escape') return
      const t = e.target as Element | null
      if (e.type === 'pointerdown' && t?.closest?.('.chat-session-menu, .chat-session-btn')) return
      setSessionMenuOpen(false)
      setSessionActionFor(null)
      setSessionRenaming(null)
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', close)
      window.removeEventListener('blur', close)
    }
  }, [sessionMenuOpen])

  // 首次连接/冷唤醒提示：连接超过 3 秒仍未就绪时给出「云端会话唤醒可能需要十几秒」提示
  useEffect(() => {
    if (snap?.available) {
      setConnectSlow(false)
      return
    }
    if (!visible) return
    const timer = setTimeout(() => setConnectSlow(true), 3000)
    return () => clearTimeout(timer)
  }, [visible, snap?.available, account.id])

  // 可见时记录已读锚点（只上报最新一条消息 ID），并通知服务端已读（chat.mark_seen）
  useEffect(() => {
    if (!visible || !snap?.available) return
    const last = snap.messages.at(-1)
    if (last) onSeen?.(last.messageId)
    if (last && snap.connection === 'online' && !snap.simulated) {
      const key = `${account.id}:${last.messageId}`
      if (lastMarkedSeenKey.current !== key) {
        lastMarkedSeenKey.current = key
        void window.panel.chat
          .markSeen(account.id)
          .then((s) => setSnap(s))
          .catch(() => {})
      }
    }
  }, [visible, snap?.available, snap?.connection, snap?.messages, account.id, onSeen, snap?.simulated])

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

  // 右键菜单：点击外部/Esc/切走时收起
  useEffect(() => {
    if (!ctxMenu) return
    const close = (e: Event): void => {
      if (e.type === 'keydown' && (e as KeyboardEvent).key !== 'Escape') return
      if (e.type === 'pointerdown') {
        const t = e.target as Element | null
        if (t?.closest?.('.chat-ctxmenu')) return
      }
      setCtxMenu(null)
    }
    window.addEventListener('pointerdown', close, true)
    window.addEventListener('keydown', close)
    window.addEventListener('blur', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('pointerdown', close, true)
      window.removeEventListener('keydown', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [ctxMenu])

  useEffect(
    () => () => {
      if (toastTimer.current) clearTimeout(toastTimer.current)
    },
    []
  )

  const showToast = (text: string): void => {
    setToast(text)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), 1600)
  }

  const refreshSessions = async (): Promise<void> => {
    setSessionsLoading(true)
    setSessionsError(null)
    try {
      const s = await window.panel.chat.sessions(account.id)
      setSnap(s)
    } catch {
      sessionsFetchedKey.current = ''
      setSessionsError('加载旁聊列表失败')
    } finally {
      setSessionsLoading(false)
    }
  }

  const openMsgMenu = (e: React.MouseEvent, text: string): void => {
    e.preventDefault()
    if (!text.trim()) return
    setCtxMenu({ x: e.clientX, y: e.clientY, text })
  }

  const copyMessage = async (text: string): Promise<void> => {
    setCtxMenu(null)
    try {
      await window.panel.copyText(text)
      showToast('已复制')
    } catch (e) {
      setActionError(String(e))
    }
  }

  const quoteMessage = (text: string): void => {
    setCtxMenu(null)
    const lines = text
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n')
    const next = `> 引用：\n${lines}\n\n${draft}`
    updateDraft(next)
    requestAnimationFrame(() => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      const len = el.value.length
      el.setSelectionRange(len, len)
    })
  }

  // 向上按需加载更早历史；加载后保持当前阅读位置
  const confirmIdentity = async (): Promise<void> => {
    if (confirmingIdentity) return
    setConfirmingIdentity(true)
    setActionError(null)
    try {
      const next = await window.panel.chat.confirmIdentity(account.id)
      setSnap(next)
    } catch (e) {
      setActionError(String(e))
    } finally {
      setConfirmingIdentity(false)
    }
  }

  const switchSession = async (conversationId: string): Promise<void> => {
    if (sessionBusy) return
    setSessionBusy(true)
    setSessionMenuOpen(false)
    setActionError(null)
    try {
      const r = await window.panel.chat.switchSession(account.id, conversationId)
      setSnap(r.snapshot)
      if (!r.ok) {
        const msg = r.error ?? '切换会话失败'
        setActionError(msg)
        showToast(msg)
      } else {
        lastMarkedSeenKey.current = ''
        prevCount.current = 0
        prevOlder.current = 0
        setUnread(0)
        requestAnimationFrame(() => scrollToBottom())
      }
    } catch (e) {
      setActionError(String(e))
    } finally {
      setSessionBusy(false)
    }
  }

  const createSession = async (): Promise<void> => {
    if (sessionBusy) return
    setSessionBusy(true)
    setSessionMenuOpen(false)
    setActionError(null)
    try {
      const r = await window.panel.chat.createSession(account.id)
      setSnap(r.snapshot)
      if (!r.ok) {
        const msg = r.error ?? '新建旁聊失败'
        setActionError(msg)
        showToast(msg)
      } else {
        lastMarkedSeenKey.current = ''
        prevCount.current = 0
        prevOlder.current = 0
        setUnread(0)
        requestAnimationFrame(() => scrollToBottom())
      }
    } catch (e) {
      setActionError(String(e))
    } finally {
      setSessionBusy(false)
    }
  }

  const sessionAction = async (
    action: 'rename' | 'pin' | 'unpin' | 'archive' | 'unarchive' | 'delete',
    sessionId: string,
    title?: string
  ): Promise<void> => {
    if (sessionBusy) return
    if (action === 'delete') {
      const ok = await window.panel.confirm('删除这个旁聊会话？删除后不可恢复。')
      if (!ok) return
    }
    setSessionBusy(true)
    setActionError(null)
    const beforeConv = snap?.conversationId ?? 'main'
    try {
      const r = await window.panel.chat.sessionAction(account.id, action, sessionId, title)
      setSnap(r.snapshot)
      if (!r.ok) {
        const msg = r.error ?? '会话操作失败'
        setActionError(msg)
        showToast(msg)
      } else {
        if (action === 'rename') setSessionRenaming(null)
        if (action === 'delete' || action === 'archive') setSessionActionFor(null)
        if ((r.snapshot.conversationId ?? 'main') !== beforeConv) {
          // 删除/归档当前旁聊时管理器会切回主聊天
          lastMarkedSeenKey.current = ''
          prevCount.current = 0
          prevOlder.current = 0
          setUnread(0)
          setSessionMenuOpen(false)
          requestAnimationFrame(() => scrollToBottom())
        }
      }
    } catch (e) {
      setActionError(String(e))
    } finally {
      setSessionBusy(false)
    }
  }

  const loadOlder = async (): Promise<void> => {
    if (loadingOlder.current || !snap?.hasMoreHistory) return
    loadingOlder.current = true
    setActionError(null)
    const el = listRef.current
    const beforeHeight = el?.scrollHeight ?? 0
    const beforeTop = el?.scrollTop ?? 0
    try {
      const next = await window.panel.chat.older(account.id)
      const oldLen = snap?.older.length ?? 0
      const added = Math.max(0, (next.older?.length ?? 0) - oldLen)
      setOlderVisibleCount((v) => {
        const n = Math.min(300, v + Math.max(added, MAX_OLDER_RENDER_STEP))
        olderVisibleRef.current = n
        return n
      })
      setSnap(next)
      requestAnimationFrame(() => {
        const cur = listRef.current
        if (!cur) return
        cur.scrollTop = cur.scrollHeight - beforeHeight + beforeTop
        scrollTopRef.current = cur.scrollTop
      })
    } catch (e) {
      setActionError(String(e))
    } finally {
      loadingOlder.current = false
    }
  }

  const onScroll = (): void => {
    const el = listRef.current
    if (!el || !visible) return
    scrollTopRef.current = el.scrollTop
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40
    followRef.current = atBottom
    setFollow(atBottom)
    if (atBottom) {
      unreadRef.current = 0
      setUnread(0)
    }
    saveViewState()
  }

  const scrollToBottom = (): void => {
    const el = listRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    scrollTopRef.current = el.scrollTop
    followRef.current = true
    setFollow(true)
    unreadRef.current = 0
    setUnread(0)
    saveViewState()
  }

  const pickAttachments = async (): Promise<void> => {
    if (sending) return
    setActionError(null)
    try {
      const r = await window.panel.chat.pickAttachments(account.id)
      setSnap(r.snapshot)
      if (!r.ok) setActionError(r.error ?? '添加附件失败')
    } catch (e) {
      setActionError(String(e))
    }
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

  const sendOption = async (label: string): Promise<void> => {
    if (sending || !label.trim()) return
    setActionError(null)
    setSending(true)
    try {
      const r = await window.panel.chat.send(account.id, label)
      setSnap(r.snapshot)
      if (!r.ok) setActionError(r.error ?? '发送选项失败')
    } catch (e) {
      setActionError(String(e))
    } finally {
      setSending(false)
    }
  }

  const retryConnect = async (): Promise<void> => {
    if (reconnecting) return
    setActionError(null)
    setReconnecting(true)
    try {
      setSnap(await window.panel.chat.retry(account.id))
    } catch (e) {
      setActionError(String(e))
    } finally {
      setReconnecting(false)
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
  const conversationId = snap?.conversationId ?? 'main'
  const currentSessionInfo = snap?.sessions?.find((x) =>
    conversationId === 'main' ? x.isPrimary : x.sessionId === conversationId
  )
  const sessionLabel = conversationId === 'main' ? '主聊天' : currentSessionInfo?.title || '旁聊'
  const activeSessions =
    snap?.sessions && snap.sessions.length
      ? snap.sessions.filter((x) => !x.archived)
      : [{ sessionId: '', title: '主聊天', isPrimary: true, isThread: false, unreadCount: 0 }]
  const archivedSessions = snap?.sessions?.filter((x) => x.archived) ?? []
  const olderAll = snap?.older ?? []
  const visibleOlder = olderAll.length > olderVisibleCount ? olderAll.slice(olderAll.length - olderVisibleCount) : olderAll
  const hiddenOlderCount = olderAll.length - visibleOlder.length

  const showMoreLoadedOlder = (): void => {
    const el = listRef.current
    const beforeHeight = el?.scrollHeight ?? 0
    const beforeTop = el?.scrollTop ?? 0
    setOlderVisibleCount((v) => {
      const n = Math.min(300, v + MAX_OLDER_RENDER_STEP)
      olderVisibleRef.current = n
      return n
    })
    requestAnimationFrame(() => {
      const cur = listRef.current
      if (!cur) return
      cur.scrollTop = cur.scrollHeight - beforeHeight + beforeTop
      scrollTopRef.current = cur.scrollTop
    })
  }

  return (
    <div className={`chat-col ${hasApproval ? 'has-approval' : ''}`} data-account={account.id}>
      {snap?.simulated && <div className="chat-banner">模拟演练通道 · 非真实账号数据，不会发送到 Muse</div>}
      {snap &&
        (snap.identityStatus === 'pending' || snap.identityStatus === 'mismatch') &&
        snap.identityPending && (
          <div className={`chat-identity-bar ${snap.identityStatus}`}>
            <div className="chat-identity-text">
              <span>
                {snap.identityStatus === 'mismatch' ? '登录身份与已确认基线不一致：' : '首次连接，请核对登录身份：'}
              </span>
              <span className="chat-identity-account" title={`viewer_id: ${snap.identityPending.userId}`}>
                {account.name}
              </span>
              {snap.identityPending.displayName ? (
                <span className="chat-identity-name">Muse 身份：{snap.identityPending.displayName}</span>
              ) : null}
              <span className="chat-identity-conv">
                会话 {snap.identityPending.conversationId === 'main' ? '主聊天' : snap.identityPending.conversationId}
              </span>
              <span className="chat-identity-hint">
                确认只会在本机记住该登录身份；以后登录身份变化会暂停发送并隔离旧会话，避免消息串号。不确认仍可查看内容，但不能在本列发送。
              </span>
            </div>
            <button className="chat-identity-btn" disabled={confirmingIdentity} onClick={() => void confirmIdentity()}>
              {confirmingIdentity ? '确认中…' : snap.identityStatus === 'mismatch' ? '核对无误，绑定新身份' : '确认绑定'}
            </button>
          </div>
        )}
      {!snap ? (
        <div className="chat-placeholder chat-detect">
          <div className="chat-typing">
            <TypingDots />
            <span>{connectSlow ? '正在连接网关（云端会话唤醒可能需要 10–15 秒）…' : '正在检测登录状态…'}</span>
          </div>
        </div>
      ) : !snap.available && !visible ? (
        <div className="chat-placeholder">
          <p>这一列不在当前视口或分组内。滚动或切回这一列后再连接。</p>
        </div>
      ) : !snap.available && loginMissing ? (
        loginPhase === 'idle' && autoLoginAttempted.current ? (
          <div className="chat-placeholder">
            <p>尚未登录 Muse 账号，或登录已失效。</p>
            <div className="chat-placeholder-actions">
              <button
                className="set-btn primary"
                onClick={() =>
                  void (async () => {
                    setActionError(null)
                    autoLoginAttempted.current = true
                    setLoginPhase('opening')
                    try {
                      await window.panel.openLogin(account.id)
                      const s = await window.panel.chat.retry(account.id)
                      setSnap(s)
                    } catch (e) {
                      setActionError(String(e))
                    } finally {
                      setLoginPhase('idle')
                    }
                  })()
                }
              >
                打开登录页
              </button>
            </div>
          </div>
        ) : (
          <div className="chat-placeholder chat-detect">
            <div className="chat-typing">
              <TypingDots />
              <span>{loginPhase === 'opening' ? '未登录，正在打开登录页…' : '正在检测登录状态…'}</span>
            </div>
          </div>
        )
      ) : !snap.available ? (
        <div className="chat-placeholder chat-offline">
          <div className="chat-offline-title">尚未连接</div>
          {snap.reason && <div className="chat-offline-reason">{snap.reason}</div>}
          <button className="chat-loading-btn" disabled={reconnecting} onClick={() => void retryConnect()}>
            {reconnecting ? <span className="chat-spinner" /> : <span className="chat-loading-dot" />}
            <span>{reconnecting ? '正在连接…' : '加载'}</span>
          </button>
        </div>
      ) : (
        <>
          {!snap.simulated && (
            <div className="chat-session-bar">
              <button
                className="chat-session-btn"
                disabled={sessionBusy}
                title="切换会话 / 旁聊"
                onClick={() => setSessionMenuOpen((v) => !v)}
              >
                <span className="chat-session-label">{sessionLabel}</span>
                {conversationId !== 'main' && <span className="chat-session-tag">旁聊</span>}
                <span className="chat-session-caret">▾</span>
              </button>
              {sessionMenuOpen && (
                <div className="chat-session-menu" role="menu">
                  {activeSessions.map((s) => {
                    const value = s.isPrimary ? 'main' : s.sessionId
                    const active = value === conversationId
                    const renaming = sessionRenaming?.sessionId === s.sessionId
                    const showActions = sessionActionFor === s.sessionId
                    return (
                      <div key={s.sessionId || 'main'} className={`chat-session-row ${active ? 'active' : ''}`}>
                        {renaming ? (
                          <div className="chat-session-rename">
                            <input
                              className="chat-session-input"
                              value={sessionRenaming.title}
                              autoFocus
                              maxLength={120}
                              onChange={(e) => setSessionRenaming({ sessionId: s.sessionId, title: e.target.value })}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault()
                                  void sessionAction('rename', s.sessionId, sessionRenaming.title)
                                } else if (e.key === 'Escape') {
                                  e.preventDefault()
                                  setSessionRenaming(null)
                                }
                              }}
                            />
                            <button
                              className="chat-session-mini"
                              disabled={sessionBusy || !sessionRenaming.title.trim()}
                              onClick={() => void sessionAction('rename', s.sessionId, sessionRenaming.title)}
                            >
                              保存
                            </button>
                            <button className="chat-session-mini" onClick={() => setSessionRenaming(null)}>
                              取消
                            </button>
                          </div>
                        ) : (
                          <>
                            <button
                              className={`chat-session-item ${active ? 'active' : ''}`}
                              disabled={sessionBusy}
                              title={s.title}
                              onClick={() => void switchSession(value)}
                            >
                              {s.pinned && (
                                <span className="chat-session-pin" title="已置顶">
                                  顶
                                </span>
                              )}
                              <span className="chat-session-item-title">{s.isPrimary ? '主聊天' : s.title || '旁聊'}</span>
                              {s.unreadCount > 0 && <span className="chat-session-unread">{s.unreadCount}</span>}
                            </button>
                            {!s.isPrimary && (
                              <button
                                className="chat-session-more"
                                title="会话操作"
                                aria-label={`管理 ${s.title || '旁聊'}`}
                                disabled={sessionBusy}
                                onClick={() => setSessionActionFor(showActions ? null : s.sessionId)}
                              >
                                ⋯
                              </button>
                            )}
                          </>
                        )}
                        {showActions && !renaming && (
                          <div className="chat-session-actions">
                            <button
                              className="chat-session-mini"
                              disabled={sessionBusy}
                              onClick={() => setSessionRenaming({ sessionId: s.sessionId, title: s.title || '' })}
                            >
                              重命名
                            </button>
                            <button
                              className="chat-session-mini"
                              disabled={sessionBusy}
                              onClick={() => void sessionAction(s.pinned ? 'unpin' : 'pin', s.sessionId)}
                            >
                              {s.pinned ? '取消置顶' : '置顶'}
                            </button>
                            <button
                              className="chat-session-mini"
                              disabled={sessionBusy}
                              onClick={() => void sessionAction('archive', s.sessionId)}
                            >
                              归档
                            </button>
                            <button
                              className="chat-session-mini danger"
                              disabled={sessionBusy}
                              onClick={() => void sessionAction('delete', s.sessionId)}
                            >
                              删除
                            </button>
                          </div>
                        )}
                      </div>
                    )
                  })}
                  {sessionsLoading && <div className="chat-session-note">正在加载旁聊…</div>}
                  {sessionsError && (
                    <div className="chat-session-note error">
                      <span>{sessionsError}</span>
                      <button className="chat-session-mini" onClick={() => void refreshSessions()}>
                        重试
                      </button>
                    </div>
                  )}
                  {snap?.sessions && !sessionsLoading && !sessionsError && activeSessions.filter((x) => !x.isPrimary).length === 0 && (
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
                            disabled={sessionBusy}
                            onClick={() => void sessionAction('unarchive', s.sessionId)}
                          >
                            恢复
                          </button>
                          <button
                            className="chat-session-mini danger"
                            disabled={sessionBusy}
                            onClick={() => void sessionAction('delete', s.sessionId)}
                          >
                            删除
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <button className="chat-session-new" disabled={sessionBusy} onClick={() => void createSession()}>
                    ＋ 新建旁聊
                  </button>
                </div>
              )}
            </div>
          )}
          {hasApproval && (
            <div className="chat-approval-bar">
              <span>等待审批 · 请在 muse.ai 官方网页处理</span>
              <button
                className="chat-approval-btn"
                onClick={() => {
                  void window.panel.openOfficial(account.id).catch((e: unknown) => setActionError(String(e)))
                }}
              >
                打开官方网页处理
              </button>
            </div>
          )}
          <div className="chat-list" ref={listRef} onScroll={onScroll}>
            {visible && (
              <>
            {hiddenOlderCount > 0 && (
              <button className="chat-more" onClick={showMoreLoadedOlder}>
                显示更早的已加载消息（还有 {hiddenOlderCount} 条）
              </button>
            )}
            {snap.hasMoreHistory && (
              <button className="chat-more" onClick={() => void loadOlder()}>
                加载更早消息
              </button>
            )}
            {visibleOlder.map((m) => (
              <div key={m.messageId} className={`chat-row ${m.role} older`}>
                <div className={`chat-msg ${m.role}`} onContextMenu={(e) => openMsgMenu(e, m.text)}>
                  <MessageBody text={m.text} />
                  <AttachmentCards
                    accountId={account.id}
                    cacheIdentity={snap?.identity}
                    items={m.attachments}
                    hasAttachment={m.hasAttachment}
                    onOptionPick={(label) => void sendOption(label)}
                    onPreviewImage={setPreviewImage}
                    onToast={showToast}
                    onOfficial={() => {
                      void window.panel.openOfficial(account.id).catch((e: unknown) => setActionError(String(e)))
                    }}
                    sendLocked={sending}
                  />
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
                    <div
                      className={`chat-msg ${m.role}${m.role === 'assistant' && !m.ended && !m.text ? ' typing' : ''}`}
                      onContextMenu={(e) => openMsgMenu(e, m.text)}
                    >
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
                      <AttachmentCards
                    accountId={account.id}
                    cacheIdentity={snap?.identity}
                    items={m.attachments}
                    hasAttachment={m.hasAttachment}
                    onOptionPick={(label) => void sendOption(label)}
                    onPreviewImage={setPreviewImage}
                    onToast={showToast}
                    onOfficial={() => {
                      void window.panel.openOfficial(account.id).catch((e: unknown) => setActionError(String(e)))
                    }}
                    sendLocked={sending}
                  />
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
                  <div className="chat-msg user local" onContextMenu={(e) => openMsgMenu(e, s.text)}>
                    <MessageBody text={s.text} />
                    <AttachmentCards
                      accountId={account.id}
                      cacheIdentity={snap?.identity}
                      items={s.attachments}
                      hasAttachment={!!s.attachments?.length}
                      onOptionPick={(label) => void sendOption(label)}
                      onPreviewImage={setPreviewImage}
                      onToast={showToast}
                      onOfficial={() => {
                        void window.panel.openOfficial(account.id).catch((e: unknown) => setActionError(String(e)))
                      }}
                      sendLocked={sending}
                    />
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
              </>
            )}
          </div>
          {!follow && (
            <button className="chat-unread" onClick={scrollToBottom}>
              {unread > 0 ? `${unread} 条新消息 ↓` : '回到底部 ↓'}
            </button>
          )}
          {visible && subtasks.length > 0 && (
            <div className="chat-subtasks">
              <div className="chat-subtasks-title">子任务 / 工具进度（独立于主回复）</div>
              {subtasks.map((s) => (
                <div key={s.messageId} className="chat-subtask">
                  {s.text || '…'}
                </div>
              ))}
            </div>
          )}
          {visible && snap.active.some((w) => w.kind === 'approval') && (
            <div className="chat-active">
              {snap.active
                .filter((w) => w.kind === 'approval')
                .map((w) => (
                  <span key={`${w.turnId}:${w.workId}`} className="chat-work approval">
                    等待审批
                  </span>
                ))}
            </div>
          )}
          {(actionError ?? snap.error) && <div className="chat-error">{actionError ?? snap.error}</div>}
          <div className="chat-composer">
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
                title={`添加图片或文件（单个 ≤${Math.round(ATTACHMENT_LIMITS.maxSingleBytes / 1024 / 1024)}MB，最多 ${ATTACHMENT_LIMITS.maxFiles} 个）`}
                aria-label="添加附件"
                onClick={() => void pickAttachments()}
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
      {ctxMenu &&
        createPortal(
          <div
            className="chat-ctxmenu"
            style={{
              left: Math.max(8, Math.min(ctxMenu.x, window.innerWidth - 150)),
              top: Math.max(8, Math.min(ctxMenu.y, window.innerHeight - 96))
            }}
            onPointerDown={(e) => e.stopPropagation()}
            role="menu"
          >
            <button className="chat-ctxmenu-item" onClick={() => void copyMessage(ctxMenu.text)}>
              复制
            </button>
            <button className="chat-ctxmenu-item" onClick={() => quoteMessage(ctxMenu.text)}>
              引用
            </button>
          </div>,
          document.body
        )}
      {visible && previewImage &&
        createPortal(
          <div
            className="chat-lightbox"
            role="dialog"
            aria-label={previewImage.title}
            onClick={() => setPreviewImage(null)}
          >
            <div className="chat-lightbox-inner" onClick={(e) => e.stopPropagation()}>
              <img src={previewImage.dataUrl} alt={previewImage.title} />
              <div className="chat-lightbox-bar">
                <span className="chat-lightbox-title">{previewImage.title}</span>
                <button className="chat-lightbox-close" onClick={() => setPreviewImage(null)}>
                  关闭
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
      {toast && <div className="chat-toast">{toast}</div>}
    </div>
  )
}
