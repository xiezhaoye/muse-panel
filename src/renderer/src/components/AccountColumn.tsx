import { useEffect, useRef, useState } from 'react'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import {
  relativeTime,
  resetExactLabel,
  resetLabel,
  usageIsStale,
  type Account,
  type AccountStatus,
  type Rules
} from '../../../shared/types'
import { registry, WebviewEl } from '../webviewRegistry'
import { effectiveViewMode, type Connection, type LightChatRules } from '../../../shared/chat'
import { ChatColumn } from './ChatColumn'
import { IconClock, IconGear, IconGrip, IconMoon, IconPencil, IconRefresh, IconTrash, IconWork } from './icons'

interface Props {
  /** 页面被卸载前留下的截图，重新加载时先顶上，避免白屏 */
  snapshot?: string | null
  account: Account
  status: AccountStatus | null
  visible: boolean
  onscreen: boolean
  onViewport: (id: string, visible: boolean) => void
  onActivate: () => void
  order: number
  mounted: boolean
  musePreload: string
  homeUrl: string
  rules: Rules
  onChange: (mut: (a: Account) => void) => void
  onDelete: () => void
  usageState: 'queued' | 'running' | undefined
  usageFlash: UsageFlash | null
  onRefreshUsage: () => void
  lightChat: LightChatRules
  /** 聊天列可见时上报已看到的最新消息（用于分组未读） */
  onChatSeen?: (accountId: string, messageId: string) => void
  /** 轻量聊天连接状态（用于名称右侧在线/离线圆点） */
  chatConnection?: Connection | null
}

export type UsageFlash = { kind: 'ok' | 'same' | 'error'; text: string }

// 头部尽量紧凑：一行"每周额度：52%已用 ↻ …… 重置日期"，下面一条进度条。
// 刷新状态由队列统一驱动：排队中 / 刷新中（转圈）/ 结果（显示 3 秒）
function WeeklyUsage(p: {
  a: Account
  state: 'queued' | 'running' | undefined
  flash: UsageFlash | null
  onRefresh: () => void
  intervalMin: number
}): React.JSX.Element {
  // 每 30 秒刷新一次「多久前」，用于「3 小时前更新」这类提示和数据陈旧判断
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [p.a.resetDate, p.a.resetTime])
  const u = p.a.usage
  const reset = resetLabel(u.resetText, p.a.resetTime, p.a.resetDate, now)
  const exact = resetExactLabel(u.resetText, p.a.resetTime, p.a.resetDate, now)
  const used = u.weeklyPercent == null ? null : Math.max(0, Math.min(100, u.weeklyPercent))
  const stale = usageIsStale(u, p.intervalMin, now)
  const ago = relativeTime(u.updatedAt, now)
  const tip = [
    exact ?? '',
    u.updatedAt ? `更新于 ${new Date(u.updatedAt).toLocaleString('zh-CN')}` : '',
    stale ? '数据已过期，建议刷新' : ''
  ]
    .filter(Boolean)
    .join('，')
  const busy = !!p.state
  return (
    <div className="weekly" title={tip}>
      <div className="weekly-line">
        {used != null ? (
          <span>
            每周额度：<b>{used}%</b>已用
          </span>
        ) : (
          <span className="muted">{u.error ? `额度：${u.error}` : '额度：点右侧按钮刷新'}</span>
        )}
        <button
          className={`icon urefresh ${p.state === 'running' ? 'spinning' : ''}`}
          title={busy ? '已在刷新队列中' : '刷新额度'}
          disabled={busy}
          onClick={p.onRefresh}
        >
          <IconRefresh size={15} />
        </button>
        {p.state === 'running' ? (
          <span className="reset">刷新中…</span>
        ) : p.state === 'queued' ? (
          <span className="reset">排队中…</span>
        ) : p.flash ? (
          <span className={`reset flash ${p.flash.kind}`}>{p.flash.text}</span>
        ) : stale ? (
          <span className="reset stale" title={tip}>{`${ago ?? ''}更新`}</span>
        ) : (
          reset && <span className="reset" title={tip}>{reset}</span>
        )}
      </div>
      {used != null && (
        <div className="ubar" role="progressbar" aria-valuenow={used} aria-valuemax={100}>
          <div className={`ufill ${used >= 80 ? 'warn' : ''}`} style={{ width: `${used}%` }} />
        </div>
      )}
    </div>
  )
}

export function AccountColumn(p: Props): React.JSX.Element {
  const { account: a, status: s } = p
  const holder = useRef<HTMLDivElement>(null)
  const sectionRef = useRef<HTMLElement>(null)
  // 轻量聊天模式：不创建账号网页，只显示聊天列（休眠优先于模式）
  const chatMode = effectiveViewMode(a, p.lightChat) === 'chat' && !a.sleeping
  const [menuOpen, setMenuOpen] = useState(false)
  // 页面还没 dom-ready 时先显示上次的截图
  const [loaded, setLoaded] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  // 下拉菜单：点菜单外、按 Esc、或焦点进到网页（点了 webview）时收起
  useEffect(() => {
    if (!menuOpen) return
    const close = (e: Event): void => {
      if (e.type === 'keydown' && (e as KeyboardEvent).key !== 'Escape') return
      if (e.type === 'pointerdown') {
        const t = e.target as Element
        if (menuRef.current?.contains(t) || t.closest?.('.tools')) return
      }
      setMenuOpen(false)
    }
    window.addEventListener('pointerdown', close, true)
    window.addEventListener('keydown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('pointerdown', close, true)
      window.removeEventListener('keydown', close)
      window.removeEventListener('blur', close)
    }
  }, [menuOpen])
  const [editing, setEditing] = useState(false)
  // 改过名字（不再是默认的「账号N」）就用大字号显示，一眼认出是哪个号
  const named = !/^账号\d+$/.test(a.name)
  const sortable = useSortable({ id: a.id, disabled: !p.visible })
  const rulesRef = useRef(p.rules)
  useEffect(() => {
    rulesRef.current = p.rules
    const e = registry.get(a.id)
    if (e?.ready) e.el.send('muse:rules', p.rules)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(p.rules), a.id])

  useEffect(() => {
    if (!sectionRef.current || !p.visible) return
    const observer = new IntersectionObserver(([entry]) => {
      p.onViewport(a.id, entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0)
    }, { threshold: [0, 0.001] })
    observer.observe(sectionRef.current)
    return () => {
      observer.disconnect()
      p.onViewport(a.id, false)
    }
  }, [a.id, p.visible, p.onViewport])

  // 可见性同步给页面：隐藏的列把轮询降到 20 秒一次（省 CPU），切回来立刻补一次
  const visibleRef = useRef(p.onscreen)
  useEffect(() => {
    visibleRef.current = p.onscreen
    const e = registry.get(a.id)
    if (e?.ready) e.el.send('muse:visibility', p.onscreen)
  }, [p.onscreen, a.id])


  // webview 只创建一次，之后不随排序/切组移动 DOM（移动会导致页面重载）
  useEffect(() => {
    if (!p.mounted || a.sleeping || chatMode || !holder.current || !p.musePreload) return
    const wv = document.createElement('webview') as WebviewEl
    wv.setAttribute('partition', `persist:muse-${a.id}`)
    wv.setAttribute('preload', p.musePreload)
    wv.setAttribute('allowpopups', 'true')
    wv.setAttribute('src', p.homeUrl)
    wv.className = 'webview'
    const onIpc = (e: Event): void => {
      const { channel, args } = e as unknown as { channel: string; args: unknown[] }
      if (registry.get(a.id)?.el !== wv) return
      if (channel === 'muse:checked') registry.checked(a.id, wv, args[0] as number, args[1] as AccountStatus)
      else if (channel === 'muse:ready') {
        registry.setReady(a.id, true)
        wv.send('muse:rules', rulesRef.current)
        wv.send('muse:visibility', visibleRef.current)
      } else if (channel === 'muse:status') registry.setStatus(a.id, args[0] as AccountStatus)
      else if (channel === 'muse:injected') registry.resolveInjected(args[0] as { id: string; ok: boolean; error?: string })
    }
    const onDomReady = (): void => {
      registry.setReady(a.id, true)
      wv.send('muse:rules', rulesRef.current)
      setLoaded(true)
    }
    // 只有主框架导航才把页面标记为「未就绪」；页面里的 iframe（广告/埋点）一直在跳转，
    // 之前没区分会导致就绪状态被反复打回 false，额度刷新一直落到离屏窗口那条慢路径。
    const onStart = (e: Event): void => {
      const d = e as unknown as { isMainFrame?: boolean }
      if (d.isMainFrame === false) return
      registry.setReady(a.id, false)
      setLoaded(false)
    }
    wv.addEventListener('ipc-message', onIpc)
    wv.addEventListener('dom-ready', onDomReady)
    wv.addEventListener('did-start-navigation', onStart as EventListener)
    registry.register(a.id, wv)
    holder.current.appendChild(wv)
    // 兜底：8 秒还没 dom-ready 也把截图撤掉，避免一直盖着真实页面
    const snapshotTimer = setTimeout(() => setLoaded(true), 8000)
    // 把 webContentsId 报给主进程，开发模式的内存表才能认出这是哪个账号
    wv.addEventListener('dom-ready', () => {
      try {
        window.panel.reportWebContentsId(a.id, wv.getWebContentsId())
      } catch {}
    })
    return () => {
      clearTimeout(snapshotTimer)
      setLoaded(false)
      registry.unregister(a.id, wv)
      try {
        window.panel.reportWebContentsId(a.id, -1)
      } catch {}
      wv.remove()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.mounted, a.sleeping, p.musePreload, chatMode])

  const style: React.CSSProperties = p.visible
    ? { order: p.order, transform: CSS.Translate.toString(sortable.transform), transition: sortable.transition }
    : {}

  const extra = a.usage.extraText ? a.usage.extraText.replace(/个(词元|口令)$/, ' $1') : null

  // 切到轻量聊天：若完整网页里有未提交内容，先确认再切（不能安全关闭就保留原因）
  const openChat = async (): Promise<void> => {
    setMenuOpen(false)
    if (chatMode || a.sleeping) return
    if (p.mounted) {
      // 切走前向页面要一次实时状态（草稿/上传/生成中），拿不到就按已知状态判断
      const fresh = registry.isReady(a.id) ? await registry.probe(a.id) : null
      const st = fresh ?? registry.get(a.id)?.status ?? null
      if (st && (st.busy || st.draft || st.uploading)) {
        const ok = await window.panel.confirm(
          '完整网页里还有未发送草稿、上传或正在生成的回复。\n切到轻量聊天会关闭该网页，未提交的内容会丢失。仍要切换？'
        )
        if (!ok) return
      }
    }
    p.onChange((x) => (x.viewMode = 'chat'))
  }

  const openWeb = (): void => {
    setMenuOpen(false)
    if (!chatMode) return
    p.onChange((x) => (x.viewMode = 'web'))
  }

  const confirmSleep = async (): Promise<void> => {
    setMenuOpen(false)
    if (a.sleeping) return
    if (await window.panel.confirm(`让「${a.name}」休眠？\n页面会被关闭以释放内存，切回「工作」时重新加载（不用重新登录）。`)) p.onChange((x) => (x.sleeping = true))
  }


  return (
    <section
      ref={(node) => {
        sectionRef.current = node
        sortable.setNodeRef(node)
      }}
      className={`column ${p.visible ? 'visible' : 'hidden'} ${sortable.isDragging ? 'dragging' : ''}`}
      style={style}
    >
      <header className="infobar">
        <div className="row1">
          <span className="handle" title="拖动排序；拖到左侧组名上可移组" {...sortable.attributes} {...sortable.listeners}>
            <IconGrip size={18} />
          </span>
          <div className="titlebox">
            {editing ? (
              <input
                className={`title-input ${named ? 'named' : ''}`}
                autoFocus
                defaultValue={a.name}
                spellCheck={false}
                onBlur={(e) => {
                  setEditing(false)
                  const v = e.target.value.trim()
                  if (v && v !== a.name) p.onChange((x) => (x.name = v))
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                  if (e.key === 'Escape') setEditing(false)
                }}
              />
            ) : (
              <span className={`title ${named ? 'named' : ''}`} onDoubleClick={() => setEditing(true)}>
                {a.name}
              </span>
            )}
            {!editing && (
              <button className="icon edit" title="编辑名称" onClick={() => setEditing(true)}>
                <IconPencil size={17} />
              </button>
            )}
            {!editing && extra && (
              <span className="extra" title="不过期额度剩余">
                {extra}
              </span>
            )}
            {!editing && chatMode && !a.sleeping && (
              <span
                className={`conn-dot ${p.chatConnection === 'online' ? 'online' : 'offline'}`}
                title={p.chatConnection === 'online' ? '在线' : '不在线'}
                aria-label={p.chatConnection === 'online' ? '在线' : '不在线'}
              />
            )}
          </div>
          <div className="tools">
            <button className={`icon gear ${menuOpen ? 'on' : ''}`} title="设置" onClick={() => setMenuOpen((v) => !v)}>
              <IconGear size={20} />
            </button>
          </div>
        </div>
        <WeeklyUsage
          a={a}
          state={p.usageState}
          flash={p.usageFlash}
          onRefresh={p.onRefreshUsage}
          intervalMin={p.rules.usage.intervalMin}
        />
        {s?.lastActivity && (
          <div className="row4">
            <span className="activity" title="右侧状态面板的最新动态">
              {s.lastActivity.time} {s.lastActivity.title}
            </span>
          </div>
        )}
        {menuOpen && (
          <div className="menu" ref={menuRef} onClick={(e) => e.stopPropagation()}>
            <button
              className="menu-item"
              onClick={() => {
                if (p.mounted) registry.get(a.id)?.el.reload()
                else if (!a.sleeping) p.onActivate()
                setMenuOpen(false)
              }}
            >
              <span className="mi-icon"><IconRefresh size={17} /></span>
              <span className="mi-main">刷新</span>
              <span className="mi-note">重新加载这一列</span>
            </button>
            {!a.sleeping && (
              chatMode ? (
                <button className="menu-item" onClick={openWeb}>
                  <span className="mi-main">打开完整网页</span>
                  <span className="mi-note">回到真实账号页面</span>
                </button>
              ) : (
                <button className="menu-item" onClick={() => void openChat()}>
                  <span className="mi-main">轻量聊天{p.lightChat.channel === 'simulated' ? '（模拟演练）' : ''}</span>
                  <span className="mi-note">不加载完整网页</span>
                </button>
              )
            )}
            <label className="menu-field" title="设置重置日期后将按日期时间倒推显示剩余时间；留空则沿用抓取到的日期">
              <span className="mi-icon"><IconClock size={17} /></span>
              <span className="mi-main">重置日期</span>
              <input
                type="date"
                key={a.resetDate ?? ''}
                defaultValue={a.resetDate ?? ''}
                onBlur={(e) => {
                  const v = e.target.value
                  if (v !== (a.resetDate ?? '')) p.onChange((x) => (v ? (x.resetDate = v) : delete x.resetDate))
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                }}
              />
            </label>
            <label className="menu-field" title="配合重置日期倒推显示；若未设日期则与抓取到的日期拼接">
              <span className="mi-icon"><IconClock size={17} /></span>
              <span className="mi-main">重置时间</span>
              <input
                type="time"
                key={a.resetTime ?? ''}
                defaultValue={a.resetTime ?? ''}
                onBlur={(e) => {
                  const v = e.target.value
                  if (v !== (a.resetTime ?? '')) p.onChange((x) => (v ? (x.resetTime = v) : delete x.resetTime))
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                }}
              />
            </label>
            <div className="menu-sep" />
            <button
              className={`menu-item ${!a.sleeping ? 'checked' : ''}`}
              onClick={() => {
                if (a.sleeping) p.onChange((x) => (x.sleeping = false))
                p.onActivate()
                setMenuOpen(false)
              }}
            >
              <span className="mi-icon"><IconWork size={17} /></span>
              <span className="mi-main">工作</span>
              <span className="mi-note">开机正常使用</span>
            </button>
            {!a.sleeping && (
              <button className={`menu-item ${a.pinned ? 'checked' : ''}`} onClick={() => {
                p.onChange(x => (x.pinned = !x.pinned))
                setMenuOpen(false)
              }}>
                <span className="mi-main">{a.pinned ? '取消固定' : '固定页面'}</span>
                <span className="mi-note">禁止自动回收</span>
              </button>
            )}
            <button className={`menu-item ${a.sleeping ? 'checked' : ''}`} onClick={() => void confirmSleep()}>
              <span className="mi-icon"><IconMoon size={17} /></span>
              <span className="mi-main">休眠</span>
              <span className="mi-note">释放内存</span>
            </button>
            <button
              className="menu-item danger"
              onClick={() => {
                setMenuOpen(false)
                p.onDelete()
              }}
            >
              <span className="mi-icon"><IconTrash size={17} /></span>
              <span className="mi-main">删除</span>
              <span className="mi-note">从面板里面删掉</span>
            </button>
          </div>
        )}
      </header>
      {chatMode ? (
        <ChatColumn
          account={a}
          visible={p.visible && p.onscreen}
          lightChat={p.lightChat}
          onOpenWeb={openWeb}
          onSeen={p.onChatSeen ? (mid) => p.onChatSeen!(a.id, mid) : undefined}
        />
      ) : (
        <div className="webview-holder" ref={holder}>
          {p.mounted && p.onscreen && p.snapshot && !loaded && <img className="snapshot" src={p.snapshot} alt="" />}
          {!a.sleeping && !p.mounted && p.visible && (
            <div className="placeholder">
              {p.rules.perf.memoryMode === 3 ? <>
                {s?.lastAssistant && <p>上次回复 · {s.lastAssistant}</p>}
                <button className="set-btn" onClick={p.onActivate}>激活页面</button>
              </> : '等待加载…'}
            </div>
          )}
          {a.sleeping && <div className="placeholder">已休眠。在 ⚙ 菜单里选「工作」恢复</div>}
        </div>
      )}
    </section>
  )
}
