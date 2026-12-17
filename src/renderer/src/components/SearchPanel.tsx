import { useEffect, useRef, useState } from 'react'
import type { AppConfig } from '../../../shared/types'
import { relativeTime } from '../../../shared/types'
import type { ChatSearchHit } from '../../../main/chat/manager'

interface Props {
  open: boolean
  initialQuery?: string
  onClose: () => void
  cfg: AppConfig
  onJump: (accountId: string) => void
}

function Highlight({ text, query }: { text: string; query: string }): React.JSX.Element {
  const q = query.trim()
  if (!q) return <>{text}</>
  const lower = text.toLowerCase()
  const needle = q.toLowerCase()
  const parts: React.JSX.Element[] = []
  let from = 0
  let idx = lower.indexOf(needle)
  let key = 0
  while (idx >= 0) {
    if (idx > from) parts.push(<span key={key++}>{text.slice(from, idx)}</span>)
    parts.push(<mark key={key++}>{text.slice(idx, idx + q.length)}</mark>)
    from = idx + q.length
    idx = lower.indexOf(needle, from)
  }
  if (from < text.length) parts.push(<span key={key++}>{text.slice(from)}</span>)
  return <>{parts}</>
}

export function SearchPanel({ open, initialQuery, onClose, cfg, onJump }: Props): React.JSX.Element | null {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<ChatSearchHit[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const runQuery = async (raw: string): Promise<void> => {
    const q = raw.trim()
    if (!q) return
    setBusy(true)
    setError(null)
    try {
      setHits(await window.panel.chat.search(q, 50))
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (!open) return
    const seed = initialQuery ?? ''
    setQuery(seed)
    setHits(null)
    setError(null)
    setTimeout(() => inputRef.current?.focus(), 0)
    if (seed.trim()) void runQuery(seed)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialQuery, onClose])

  if (!open) return null

  const run = (): Promise<void> => runQuery(query)

  const nameOf = (id: string): string => cfg.accounts[id]?.name ?? id

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal-card search-panel" role="dialog" aria-label="跨组搜索" onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <h2>跨组搜索</h2>
          <button className="set-close" onClick={onClose} aria-label="关闭" title="关闭">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </header>
        <div className="search-body">
          <div className="search-bar">
            <input
              ref={inputRef}
              className="search-input"
              value={query}
              placeholder="搜索已连接轻量聊天列的已加载消息…"
              spellCheck={false}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void run()
              }}
            />
            <button className="set-btn primary" disabled={busy || !query.trim()} onClick={() => void run()}>
              {busy ? '搜索中…' : '搜索'}
            </button>
          </div>
          {error && <div className="chat-error">{error}</div>}
          {hits && hits.length === 0 && <div className="search-empty">没有找到匹配的消息（只搜索已连接列的实时窗口与已翻页缓存）。</div>}
          {hits && hits.length > 0 && (
            <div className="search-results">
              {hits.map((h) => (
                <button
                  key={`${h.accountId}:${h.messageId}`}
                  className="search-hit"
                  title="切到该账号所在分组"
                  onClick={() => {
                    onJump(h.accountId)
                    onClose()
                  }}
                >
                  <div className="search-hit-meta">
                    <span className="search-account">{nameOf(h.accountId)}</span>
                    <span className={`search-role ${h.role}`}>{h.role === 'user' ? '用户' : '助手'}</span>
                    <span className="search-time">{relativeTime(h.at)}</span>
                  </div>
                  <div className="search-snippet">
                    <Highlight text={h.snippet} query={query} />
                  </div>
                </button>
              ))}
            </div>
          )}
          {!hits && !busy && <div className="search-empty">按回车搜索。只返回当前主进程内存里已加载的聊天窗口和向上翻页缓存，不会去重新加载账号网页。</div>}
        </div>
      </div>
    </div>
  )
}
