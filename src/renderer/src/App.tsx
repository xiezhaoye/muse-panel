import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { closestCenter, CollisionDetection, DndContext, DragEndEvent, DragOverEvent, DragOverlay, DragStartEvent, MeasuringStrategy, Modifier, PointerSensor, pointerWithin, useSensor, useSensors } from '@dnd-kit/core'
import { getEventCoordinates } from '@dnd-kit/utilities'
import { arrayMove, horizontalListSortingStrategy, SortableContext } from '@dnd-kit/sortable'
import type { Account, AccountStatus, AppConfig, Tab, Usage } from '../../shared/types'
import { emptyUsage, resetLabel } from '../../shared/types'
import { AccountColumn, type UsageFlash } from './components/AccountColumn'
import { effectiveViewMode, type ChatSnapshot } from '../../shared/chat'
import { getDraft } from './chatDraft'
import { TabBar } from './components/TabBar'
import { usePages } from './usePages'
import { protectedPage } from './pagePolicy'
import { registry } from './webviewRegistry'
import { IconGear, IconOverview, IconSearch, IconSidebar } from './components/icons'
import { SettingsDialog, type UpdateState } from './components/SettingsDialog'
import { OverviewPanel } from './components/OverviewPanel'
import { SearchPanel } from './components/SearchPanel'

// 碰撞检测：列很宽、组名条很小，默认的矩形重叠算法几乎判不到组上。
// 拖账号时：指针落在某个组名上 → 该组；否则取指针横向所在的那一列（列是满高的，只看 x）。
// 拖组时：只在组之间判断。
// 其它组的列虽然隐藏了，仍然注册为落点且保留旧位置，所以只认当前显示的组里的列（shown()）。
const makeCollision = (shown: () => string[]): CollisionDetection => (args) => {
  const dragTab = String(args.active.id).startsWith('tab:')
  const tabs = args.droppableContainers.filter((c) => String(c.id).startsWith('tab:'))
  if (dragTab) return closestCenter({ ...args, droppableContainers: tabs })
  const hit = pointerWithin({ ...args, droppableContainers: tabs })
  if (hit.length) return hit
  const ids = shown()
  const cols = args.droppableContainers.filter((c) => ids.includes(String(c.id)))
  const px = args.pointerCoordinates?.x
  if (px != null) {
    const col = cols.find((c) => {
      const r = args.droppableRects.get(c.id)
      return r && px >= r.left && px <= r.right
    })
    if (col) return [{ id: col.id }]
  }
  return closestCenter({ ...args, droppableContainers: cols })
}

// 拖动卡片的中心对准鼠标
const snapCenter: Modifier = ({ activatorEvent, draggingNodeRect, transform }) => {
  const p = activatorEvent && getEventCoordinates(activatorEvent)
  if (!p || !draggingNodeRect) return transform
  return {
    ...transform,
    x: transform.x + p.x - draggingNodeRect.left - draggingNodeRect.width / 2,
    y: transform.y + p.y - draggingNodeRect.top - draggingNodeRect.height / 2
  }
}

// 拖动账号的过程中，分组和当前显示的组都先放在这份"预览"里，松手才写入配置；按 Esc 取消则丢弃
interface DragPreview {
  id: string
  tabs: Tab[]
  view: string
}

export function App(): React.JSX.Element {
  const [cfg, setCfg] = useState<AppConfig | null>(null)
  const [musePreload, setMusePreload] = useState('')
  const [statuses, setStatuses] = useState<Record<string, AccountStatus>>({})
  const [liveWidth, setLiveWidth] = useState<number | null>(null)
  const cfgRef = useRef<AppConfig | null>(null)
  cfgRef.current = cfg
  const [drag, setDrag] = useState<DragPreview | null>(null)
  const dragRef = useRef<DragPreview | null>(null)
  dragRef.current = drag
  // ---------- 更新进度 ----------
  const [updateState, setUpdateState] = useState<UpdateState>({ phase: 'idle' })
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [overviewOpen, setOverviewOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const updateErrTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () =>
      window.panel.on('update:progress', (p) => {
        const msg = (p ?? {}) as { phase?: string; received?: number; total?: number; version?: string; message?: string }
        if (updateErrTimer.current) clearTimeout(updateErrTimer.current)
        if (msg.phase === 'downloading') setUpdateState({ phase: 'downloading', received: msg.received ?? 0, total: msg.total ?? 0 })
        else if (msg.phase === 'ready') setUpdateState({ phase: 'ready', version: msg.version ?? '' })
        else if (msg.phase === 'error') {
          setUpdateState({ phase: 'error', message: msg.message ?? '更新失败' })
          updateErrTimer.current = setTimeout(() => setUpdateState({ phase: 'idle' }), 5000)
        }
      }),
    []
  )
  const shownRef = useRef<string[]>([])
  const collision = useMemo(() => makeCollision(() => shownRef.current), [])

  // ---------- 轻量聊天：快照、已读锚点与分组提醒 ----------
  const [chatSnaps, setChatSnaps] = useState<Record<string, ChatSnapshot>>({})
  const [chatSeen, setChatSeen] = useState<Record<string, string>>({})
  useEffect(() => window.panel.chat.onSnapshot((id, snap) => setChatSnaps((m) => ({ ...m, [id]: snap }))), [])
  const markChatSeen = useCallback((id: string, messageId: string) => {
    setChatSeen((s) => (s[id] === messageId ? s : { ...s, [id]: messageId }))
  }, [])
  // 打开状态总览时拉一次所有聊天类账号的当前快照（未连接的会返回不可用原因）
  useEffect(() => {
    if (!overviewOpen || !cfg) return
    let alive = true
    const ids = Object.values(cfg.accounts)
      .filter((a) => effectiveViewMode(a, cfg.rules.lightChat) === 'chat')
      .map((a) => a.id)
    for (const id of ids) {
      void window.panel.chat
        .snapshot(id)
        .then((snap) => {
          if (alive) setChatSnaps((m) => ({ ...m, [id]: snap }))
        })
        .catch(() => {})
    }
    return () => {
      alive = false
    }
  }, [overviewOpen, cfg])
  const chatUnread = useMemo(() => {
    const m: Record<string, number> = {}
    for (const [id, snap] of Object.entries(chatSnaps)) {
      const seen = chatSeen[id]
      if (!seen || !snap.available) continue
      const idx = snap.messages.findIndex((x) => x.messageId === seen)
      if (idx >= 0) m[id] = snap.messages.slice(idx + 1).filter((x) => x.role === 'assistant').length
    }
    return m
  }, [chatSnaps, chatSeen])

  // ---------- 初始化 ----------
  useEffect(() => {
    void (async () => {
      const [c, pre] = await Promise.all([window.panel.getConfig(), window.panel.musePreload()])
      setCfg(c)
      setMusePreload(pre)
    })()
    const offs = [
      window.panel.on('config:changed', (c) => setCfg(c as AppConfig)),
      // 系统菜单栏「设置…」（⌘,）也从这里进来
      window.panel.on('ui:openSettings', () => setSettingsOpen(true))
    ]
    const offStatus = registry.onStatus((id, s) => setStatuses((m) => ({ ...m, [id]: s })))
    return () => {
      offs.forEach((f) => f())
      offStatus()
    }
  }, [])

  const [usageState, setUsageState] = useState<Record<string, 'queued' | 'running'>>({})
  const pages = usePages(cfg, !!drag, usageState, settingsOpen)
  const { mounted, snapshots } = pages
  const [usageFlash, setUsageFlash] = useState<Record<string, UsageFlash>>({})
  const flashTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({})
  useEffect(() => {
    void window.panel.usageQueueState().then((st) => {
      const m: Record<string, 'queued' | 'running'> = {}
      for (const [id, v] of Object.entries(st)) if (v !== 'idle') m[id] = v
      setUsageState(m)
    })
    return window.panel.on('usage:state', (id, state) =>
      setUsageState((m) => {
        const n = { ...m }
        if (state === 'idle') delete n[id as string]
        else n[id as string] = state as 'queued' | 'running'
        return n
      })
    )
  }, [])
  // 刷新额度：账号页面已经加载 → 借这一列现成的页面读（亚秒级、不开窗）；
  // 没加载/休眠中 → 交回主进程开离屏窗口（约 7 秒，全局串行）。
  const refreshUsage = useCallback(async (id: string, automatic = false): Promise<void> => {
    const before = cfgRef.current?.accounts[id]?.usage
    let after: Usage | null = null
    let error: string | null = null
    // 页面在跑就借它读；真读不到（正在导航、页面卡住）主进程会报错，下面自动退回离屏窗口
    const account = cfgRef.current?.accounts[id]
    const live = registry.isReady(id) && !account?.sleeping
    const chatMode = !!account && effectiveViewMode(account, cfgRef.current?.rules.lightChat) === 'chat'
    if (automatic) {
      if (live) {
        if (protectedPage(registry.get(id)?.status ?? null)) return
      } else if (!chatMode) {
        // 网页模式的账号没加载时不自动唤醒；轻量聊天列没有网页，允许冷路径离屏读取额度
        return
      }
    }
    if (live) {
      setUsageState((m) => ({ ...m, [id]: 'running' }))
      try {
        const r = await window.panel.readUsageLive(id)
        if (r.raw || r.structured) {
          after = await window.panel.saveUsage(id, r.raw, r.bars, r.structured)
        } else {
          if (automatic) return
          // 页面里读不到（设置打不开 / 页面卡住）→ 退回离屏窗口，慢一点但一定读得到
          const fb = await window.panel.refreshUsage(id)
          after = fb.usage
          error = fb.error
        }
      } finally {
        setUsageState((m) => {
          const n = { ...m }
          delete n[id]
          return n
        })
      }
    } else {
      ;({ usage: after, error } = await window.panel.refreshUsage(id))
    }
    let flash: UsageFlash
    if (error || !after) flash = { kind: 'error', text: `刷新失败：${error ?? '读取失败'}` }
    else if (before?.weeklyPercent === after.weeklyPercent && before?.extraText === after.extraText && before?.resetText === after.resetText) flash = { kind: 'same', text: '已是最新' }
    else {
      const from = before?.weeklyPercent
      flash = { kind: 'ok', text: from != null && after.weeklyPercent != null ? `已更新 ${from}% → ${after.weeklyPercent}%` : '已更新' }
    }
    setUsageFlash((m) => ({ ...m, [id]: flash }))
    clearTimeout(flashTimers.current[id])
    flashTimers.current[id] = setTimeout(
      () =>
        setUsageFlash((m) => {
          const n = { ...m }
          delete n[id]
          return n
        }),
      3000
    )
  }, [])
  // 刷新整组：按列的顺序依次加入队列（串行执行）
  const refreshGroup = useCallback(
    (tabId: string) => {
      const t = cfgRef.current?.tabs.find((x) => x.id === tabId)
      t?.accountIds.forEach((id) => void refreshUsage(id))
    },
    [refreshUsage]
  )

  // ---------- 定时刷新 ----------
  // 间隔在设置里配（rules.usage.intervalMin，0 = 关闭），不再写死「每小时、5:00–22:00」。
  // 定时刷新只复用已加载的页面，避免重新唤醒已回收的账号。
  const refreshStaleAccounts = useCallback(
    async (olderThanMs: number | null) => {
      const now = Date.now()
      const lightChat = cfgRef.current?.rules.lightChat
      const ids = Object.values(cfgRef.current?.accounts ?? {})
        .filter((a) => !a.sleeping && (registry.isReady(a.id) || effectiveViewMode(a, lightChat) === 'chat'))
        .filter((a) => (olderThanMs == null ? true : !a.usage?.updatedAt || now - a.usage.updatedAt > olderThanMs))
        .map((a) => a.id)
      if (!ids.length) return
      for (const id of ids) {
        if (!cfgRef.current?.rules.usage.intervalMin) break
        await refreshUsage(id, true)
      }
    },
    [refreshUsage]
  )

  const autoRefreshMin = cfg?.rules.usage.intervalMin ?? 0
  useEffect(() => {
    if (!autoRefreshMin) return
    const periodMs = autoRefreshMin * 60_000
    let timer: ReturnType<typeof setTimeout> | null = null
    let cancelled = false
    // 用「一次跑完再排下一次」代替 setInterval：读一轮可能要十几秒，
    // 间隔短的时候不会重叠。启动后先等页面加载，最多 1 分钟补一次过期的，之后整轮刷新。
    const schedule = (delay: number, staleOnly: boolean): void => {
      timer = setTimeout(async () => {
        if (cancelled) return
        try {
          await refreshStaleAccounts(staleOnly ? periodMs : null)
        } finally {
          if (!cancelled) schedule(periodMs, false)
        }
      }, delay)
    }
    schedule(Math.min(60_000, periodMs), true)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [autoRefreshMin, refreshStaleAccounts])

  const activeTabId = drag?.view ?? cfg?.window.activeTabId ?? null

  // ---------- 配置修改 ----------
  const update = useCallback((mut: (c: AppConfig) => void) => {
    const cur = cfgRef.current
    if (!cur) return
    const next = structuredClone(cur)
    mut(next)
    cfgRef.current = next
    setCfg(next)
    void window.panel.setConfig(next)
  }, [])

  const switchTab = (id: string): void => {
    if (cfg?.window.activeTabId === id) return
    pages.capture()
    update(c => (c.window.activeTabId = id))
  }

  // 组工作 / 组休眠：按组内顺序逐个切换账号的 sleeping，每一步都重新读最新配置
  const groupBusy = useRef<Set<string>>(new Set())
  const sleepGroup = useCallback(
    async (tabId: string): Promise<void> => {
      if (groupBusy.current.has(tabId)) return
      const c0 = cfgRef.current
      const t0 = c0?.tabs.find((x) => x.id === tabId)
      if (!c0 || !t0) return
      const targets = t0.accountIds.filter((id) => c0.accounts[id] && !c0.accounts[id].sleeping)
      if (!targets.length) return
      groupBusy.current.add(tabId)
      try {
        const ok = await window.panel.confirm(
          `让组「${t0.name}」的 ${targets.length} 个账号休眠？\n页面会被关闭以释放内存，之后可在组右键菜单里选「组工作」恢复。`
        )
        if (!ok) return
        for (const id of targets) {
          const c = cfgRef.current
          const t = c?.tabs.find((x) => x.id === tabId)
          if (!c || !t || !t.accountIds.includes(id) || !c.accounts[id] || c.accounts[id].sleeping) continue
          update((cfg) => {
            const a = cfg.accounts[id]
            if (a) a.sleeping = true
          })
          await new Promise((r) => setTimeout(r, 300))
        }
      } finally {
        groupBusy.current.delete(tabId)
      }
    },
    [update]
  )
  const wakeGroup = useCallback(
    async (tabId: string): Promise<void> => {
      if (groupBusy.current.has(tabId)) return
      const c0 = cfgRef.current
      const t0 = c0?.tabs.find((x) => x.id === tabId)
      if (!c0 || !t0) return
      const targets = t0.accountIds.filter((id) => c0.accounts[id]?.sleeping)
      if (!targets.length) return
      groupBusy.current.add(tabId)
      try {
        for (const id of targets) {
          const c = cfgRef.current
          const t = c?.tabs.find((x) => x.id === tabId)
          if (!c || !t || !t.accountIds.includes(id) || !c.accounts[id] || !c.accounts[id].sleeping) continue
          update((cfg) => {
            const a = cfg.accounts[id]
            if (a) a.sleeping = false
          })
          await new Promise((r) => setTimeout(r, 1500))
        }
      } finally {
        groupBusy.current.delete(tabId)
      }
    },
    [update]
  )

  // 拖动中显示预览里的分组和组，否则显示配置里的
  const tabs = drag?.tabs ?? cfg?.tabs
  const activeTab = tabs?.find((t) => t.id === activeTabId) ?? tabs?.[0]
  const tabOf = useMemo(() => {
    const m: Record<string, string> = {}
    tabs?.forEach((t) => t.accountIds.forEach((id) => (m[id] = t.id)))
    return m
  }, [tabs])

  const busyCount = useMemo(() => {
    const m: Record<string, number> = {}
    for (const [id, s] of Object.entries(statuses)) if (mounted.has(id) && s.busy && tabOf[id]) m[tabOf[id]] = (m[tabOf[id]] ?? 0) + 1
    return m
  }, [statuses, tabOf, mounted])

  // 分组提醒：等待审批 / 未读新消息 / 进行中（只根据已有快照，不读取正文到通知）
  const chatAlerts = useMemo(() => {
    const m: Record<string, { approval: number; unread: number; busy: number }> = {}
    if (!cfg) return m
    for (const [id, snap] of Object.entries(chatSnaps)) {
      const acc = cfg.accounts[id]
      const tabId = tabOf[id]
      if (!acc || !tabId || !snap.available) continue
      if (effectiveViewMode(acc, cfg.rules.lightChat) !== 'chat') continue
      const a = (m[tabId] ??= { approval: 0, unread: 0, busy: 0 })
      if (snap.active.some((w) => w.kind === 'approval') || Object.values(snap.turns).includes('等待审批')) a.approval++
      if (
        snap.active.length > 0 ||
        snap.local.some((x) => x.phase === 'observed' || x.phase === 'submitted')
      ) {
        a.busy++
      }
      const seen = chatSeen[id]
      if (seen) {
        const idx = snap.messages.findIndex((x) => x.messageId === seen)
        if (idx >= 0) a.unread += snap.messages.slice(idx + 1).filter((x) => x.role === 'assistant').length
      }
    }
    return m
  }, [chatSnaps, chatSeen, cfg, tabOf])

  // 审批后台通知：只在应用不聚焦时提示，按账号+工作项去重；不展示聊天正文
  const approvalNotifiedRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const activeKeys = new Set<string>()
    for (const [id, snap] of Object.entries(chatSnaps)) {
      if (!snap.available) continue
      const acc = cfg?.accounts[id]
      if (!acc) continue
      for (const w of snap.active) {
        if (w.kind !== 'approval') continue
        const key = `${id}:${w.workId}`
        activeKeys.add(key)
        if (!approvalNotifiedRef.current.has(key)) {
          approvalNotifiedRef.current.add(key)
          if (document.hidden || !document.hasFocus()) {
            window.panel.notify('等待审批', `「${acc.name}」有新的审批需要处理，请打开完整网页查看。`)
          }
        }
      }
    }
    for (const key of [...approvalNotifiedRef.current]) if (!activeKeys.has(key)) approvalNotifiedRef.current.delete(key)
  }, [chatSnaps, cfg])

  // 整组切换展示方式：有草稿/上传/生成中/待审批/未确认发送的账号默认跳过并说明原因
  const switchGroupView = useCallback(
    async (tabId: string, mode: 'chat' | 'web'): Promise<void> => {
      const c = cfgRef.current
      const t = c?.tabs.find((x) => x.id === tabId)
      if (!c || !t) return
      const eligible: string[] = []
      const skipped: string[] = []
      for (const id of t.accountIds) {
        const a = c.accounts[id]
        if (!a || a.sleeping) continue
        if (effectiveViewMode(a, c.rules.lightChat) === mode) continue
        if (mode === 'chat') {
          const fresh = registry.isReady(id) ? await registry.probe(id) : null
          const st = fresh ?? registry.get(id)?.status ?? null
          if (st && (st.busy || st.uploading))
            skipped.push(`「${a.name}」完整网页${st.busy ? '正在生成回复' : '正在上传'}，不会关闭`)
          else if (st?.draft) skipped.push(`「${a.name}」完整网页有未发送草稿`)
          else if (fresh === null && registry.isReady(id)) skipped.push(`「${a.name}」完整网页未响应状态检查`)
          else eligible.push(id)
        } else {
          const snap = await window.panel.chat.snapshot(id)
          if (getDraft(id)) skipped.push(`「${a.name}」有未发送草稿`)
          else if (
            snap.available &&
            (snap.active.some((w) => w.kind === 'approval') || Object.values(snap.turns).includes('等待审批'))
          )
            skipped.push(`「${a.name}」等待审批`)
          else if (
            snap.available &&
            snap.sends.some((x) => x.phase === 'observed' || x.phase === 'submitted' || x.phase === 'unknown')
          )
            skipped.push(`「${a.name}」有未确认的发送`)
          else eligible.push(id)
        }
      }
      if (!eligible.length) {
        await window.panel.confirm(
          `没有可切换的账号。${skipped.length ? `\n${skipped.join('\n')}` : '这个组的账号已经是目标模式。'}`
        )
        return
      }
      const label = mode === 'chat' ? (c.rules.lightChat.channel === 'simulated' ? '轻量聊天（模拟演练）' : '轻量聊天') : '完整网页'
      const msg =
        `把组「${t.name}」的 ${eligible.length} 个账号切到${label}？` +
        (skipped.length ? `\n\n以下 ${skipped.length} 个账号默认跳过：\n${skipped.join('\n')}` : '')
      if (!(await window.panel.confirm(msg))) return
      update((cfg2) => {
        for (const id of eligible) if (cfg2.accounts[id]) cfg2.accounts[id].viewMode = mode === 'chat' ? 'chat' : 'web'
      })
    },
    [update]
  )

  // 从总览/搜索跳到某个账号所在的分组
  const jumpToAccount = useCallback(
    (accountId: string) => {
      const c = cfgRef.current
      if (!c) return
      const tab = c.tabs.find((t) => t.accountIds.includes(accountId))
      if (tab && c.window.activeTabId !== tab.id) {
        pages.capture()
        update((c2) => (c2.window.activeTabId = tab.id))
      }
      pages.select(accountId)
    },
    [pages, update]
  )

  const collapsedFlag = !!cfg?.window.sidebarCollapsed
  useEffect(() => window.panel.setTrafficLights(!collapsedFlag), [collapsedFlag])

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }))

  if (!cfg || !tabs || !activeTab) return <div className="loading">加载中…</div>

  const updatePercent = updateState.phase === 'downloading' && updateState.total > 0 ? Math.min(100, Math.floor((updateState.received / updateState.total) * 100)) : null

  shownRef.current = activeTab.accountIds
  const accountsInTab = activeTab.accountIds.map((id) => cfg.accounts[id]).filter(Boolean)
  const collapsed = !!cfg.window.sidebarCollapsed
  const setCollapsed = (v: boolean): void => update((c) => (c.window.sidebarCollapsed = v))
  const sidebarWidth = liveWidth ?? cfg.window.sidebarWidth ?? 168
  // 拖动分组栏右边缘调宽：拖动中只改本地状态，松手时写入配置
  const startResize = (e: React.PointerEvent): void => {
    e.preventDefault()
    const x0 = e.clientX
    const w0 = sidebarWidth
    let w = w0
    document.body.classList.add('dnd-active', 'resizing')
    const move = (ev: PointerEvent): void => {
      w = Math.max(120, Math.min(360, w0 + ev.clientX - x0))
      setLiveWidth(w)
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      document.body.classList.remove('dnd-active', 'resizing')
      update((c) => (c.window.sidebarWidth = Math.round(w)))
      setLiveWidth(null)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const addAccount = (): void => {
    const id = `a${Date.now().toString(36)}`
    const n = Object.keys(cfg.accounts).length + 1
    const acc: Account = { id, name: `账号${n}`, remark: '', usage: emptyUsage(), manualUsage: '' }
    update((c) => {
      c.accounts[id] = acc
      c.tabs.find((t) => t.id === activeTab.id)!.accountIds.push(id)
    })
    pages.select(id)
    requestAnimationFrame(() => document.querySelector('.columns')?.scrollTo({ left: Number.MAX_SAFE_INTEGER }))
  }

  const deleteAccount = async (id: string): Promise<void> => {
    const a = cfg.accounts[id]
    if (!(await window.panel.confirm(`删除账号「${a.name}」？\n会同时清除该账号在本机的登录态，之后需要重新登录。`))) return
    update((c) => {
      delete c.accounts[id]
      c.tabs.forEach((t) => (t.accountIds = t.accountIds.filter((x) => x !== id)))
    })
    await window.panel.clearAccountData(id)
  }

  const deleteTab = async (tabId: string): Promise<void> => {
    if (cfg.tabs.length <= 1) {
      await window.panel.confirm('至少要保留一个组，不能删除最后一个。')
      return
    }
    const t = cfg.tabs.find((x) => x.id === tabId)!
    const tip = t.accountIds.length ? `组内 ${t.accountIds.length} 个账号会移到第一个组，不会被删除。` : '这是一个空组。'
    if (!(await window.panel.confirm(`删除组「${t.name}」？\n${tip}`))) return
    update((c) => {
      const idx = c.tabs.findIndex((x) => x.id === tabId)
      const [removed] = c.tabs.splice(idx, 1)
      c.tabs[0].accountIds.push(...removed.accountIds)
      if (c.window.activeTabId === tabId) c.window.activeTabId = c.tabs[0].id
    })
  }

  const endDrag = (): void => {
    document.body.classList.remove('dnd-active')
    setDrag(null)
  }

  const onDragStart = (e: DragStartEvent): void => {
    document.body.classList.add('dnd-active')
    const id = String(e.active.id)
    if (!id.startsWith('tab:')) setDrag({ id, tabs: structuredClone(cfg.tabs), view: activeTab.id })
  }

  // 拖账号经过某个组名：立刻切过去显示该组，并把这一列先放进该组末尾；
  // 之后在该组的列上移动，由排序动画实时让出位置
  const onDragOver = (e: DragOverEvent): void => {
    const d = dragRef.current
    const over = e.over ? String(e.over.id) : null
    if (!d || !over?.startsWith('tab:')) return
    const target = over.slice(4)
    if (target === d.view) return
    const next = structuredClone(d.tabs)
    next.forEach((t) => (t.accountIds = t.accountIds.filter((x) => x !== d.id)))
    next.find((t) => t.id === target)!.accountIds.push(d.id)
    setDrag({ ...d, tabs: next, view: target })
  }

  const onDragEnd = (e: DragEndEvent): void => {
    const id = String(e.active.id)
    const over = e.over ? String(e.over.id) : null
    const d = dragRef.current
    endDrag()
    // 拖的是组：只在组之间排序
    if (id.startsWith('tab:')) {
      if (!over?.startsWith('tab:') || over === id) return
      update((c) => {
        const from = c.tabs.findIndex((t) => `tab:${t.id}` === id)
        const to = c.tabs.findIndex((t) => `tab:${t.id}` === over)
        if (from >= 0 && to >= 0) c.tabs = arrayMove(c.tabs, from, to)
      })
      return
    }
    if (!d) return
    // 拖的是账号：以预览为准，再按落点列排一下顺序；松手后停在这一列所在的组
    const next = structuredClone(d.tabs)
    const t = next.find((x) => x.id === d.view)!
    if (over && !over.startsWith('tab:') && over !== id) {
      const from = t.accountIds.indexOf(id)
      const to = t.accountIds.indexOf(over)
      if (from >= 0 && to >= 0) t.accountIds = arrayMove(t.accountIds, from, to)
    }
    update((c) => {
      c.tabs = c.tabs.map((x) => ({ ...x, accountIds: next.find((y) => y.id === x.id)?.accountIds ?? x.accountIds }))
      c.window.activeTabId = d.view
    })
  }

  const dragged = drag ? cfg.accounts[drag.id] : null

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collision}
      measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onDragCancel={endDrag}
    >
      <div className="app">
        {collapsed ? (
          <div className="sidebar-strip" title="展开分组栏" onClick={() => setCollapsed(false)}>
            <span className="strip-arrow">›</span>
          </div>
        ) : (
        <aside className="sidebar" style={{ width: sidebarWidth }}>
          <div className="sidebar-resizer" title="拖动调节宽度" onPointerDown={startResize} />
          <div className="brand">Muse Panel</div>
          <TabBar
            tabs={tabs}
            activeId={activeTab.id}
            busyCount={busyCount}
            chatAlerts={chatAlerts}
            lightChatEnabled={cfg.rules.lightChat.enabled}
            onSwitchGroupView={(id, mode) => void switchGroupView(id, mode)}
            onSelect={(id) => void switchTab(id)}
            onRename={(id, name) => update((c) => (c.tabs.find((t) => t.id === id)!.name = name))}
            onAdd={() =>
              update((c) => {
                const id = `t${Date.now().toString(36)}`
                c.tabs.push({ id, name: `新组${c.tabs.length + 1}`, accountIds: [] })
                c.window.activeTabId = id
              })
            }
            onDelete={(id) => void deleteTab(id)}
            onRefreshGroup={refreshGroup}
            onWakeGroup={(id) => void wakeGroup(id)}
            onSleepGroup={(id) => void sleepGroup(id)}
          />
          {/* 添加账号：紧跟在「新建组」下方，左右居中 */}
          <div className="add-zone">
            <button className="add-account" title="添加账号" aria-label="添加账号" onClick={addAccount}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
          </div>
          <div className="sidebar-foot">
            <button className="collapse-btn" title="状态总览" aria-label="状态总览" onClick={() => setOverviewOpen(true)}>
              <IconOverview size={24} />
            </button>
            <button className="collapse-btn" title="跨组搜索" aria-label="跨组搜索" onClick={() => setSearchOpen(true)}>
              <IconSearch size={24} />
            </button>
            <button className="collapse-btn" title="设置" aria-label="设置" onClick={() => setSettingsOpen(true)}>
              <IconGear size={24} />
            </button>
            <button className="collapse-btn" title="收拢分组栏" onClick={() => setCollapsed(true)}>
              <IconSidebar size={24} />
            </button>
          </div>
        </aside>
        )}
        <main className="main">
          <SortableContext items={activeTab.accountIds} strategy={horizontalListSortingStrategy}>
            <div className="columns">
              {accountsInTab.length === 0 && (
                <div className="empty">
                  这个组还没有账号。点左侧分组栏里的灰色圆形 ＋ 按钮，在新出现的列里亲手登录 muse.ai；之后会话会一直保存在本机。
                </div>
              )}
              {/* 按稳定顺序渲染全部账号，用 CSS order 排列，切组/排序都不移动 webview 的 DOM */}
              {Object.values(cfg.accounts).map((a) => (
                <AccountColumn
                  key={a.id}
                  account={a}
                  status={statuses[a.id] ?? null}
                  visible={tabOf[a.id] === activeTab.id}
                  snapshot={snapshots[a.id] ?? null}
                  onViewport={pages.observe}
                  onscreen={pages.visible.has(a.id) && pages.hiddenSince === null}
                  onActivate={() => pages.select(a.id)}
                  order={activeTab.accountIds.indexOf(a.id)}
                  mounted={mounted.has(a.id)}
                  musePreload={musePreload}
                  homeUrl={cfg.homeUrl}
                  rules={cfg.rules}
                  onChange={(mut) => update((c) => mut(c.accounts[a.id]))}
                  onDelete={() => void deleteAccount(a.id)}
                  usageState={usageState[a.id]}
                  usageFlash={usageFlash[a.id] ?? null}
                  onRefreshUsage={() => void refreshUsage(a.id)}
                  lightChat={cfg.rules.lightChat}
                  onChatSeen={markChatSeen}
                />
              ))}
            </div>
          </SortableContext>
        </main>
        <OverviewPanel
          open={overviewOpen}
          onClose={() => setOverviewOpen(false)}
          cfg={cfg}
          statuses={statuses}
          chats={chatSnaps}
          unread={chatUnread}
          onJump={jumpToAccount}
        />
        <SearchPanel open={searchOpen} onClose={() => setSearchOpen(false)} cfg={cfg} onJump={jumpToAccount} />
        <SettingsDialog
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          updateState={updateState}
          perf={cfg.rules.perf}
          metrics={pages.metrics}
          accounts={cfg.accounts}
          running={mounted.size}
          pressure={pages.pressure}
          onPerf={patch => update(c => Object.assign(c.rules.perf, patch))}
          warmPoolSize={cfg.rules.perf.warmPoolSize}
          onWarmPoolSize={(n) => update((c) => (c.rules.perf.warmPoolSize = n))}
          lightChat={cfg.rules.lightChat}
          onLightChat={(patch) => update((c) => Object.assign(c.rules.lightChat, patch))}
          autoRefreshMin={cfg?.rules.usage.intervalMin ?? 0}
          onAutoRefreshMin={(n) => update((c) => (c.rules.usage.intervalMin = n))}
          accountCount={Object.keys(cfg?.accounts ?? {}).length}
        />
        {updateState.phase !== 'idle' && (
          <div
            style={{
              position: 'fixed',
              left: 0,
              right: 0,
              bottom: 0,
              zIndex: 50,
              background: 'var(--panel, #fff)',
              borderTop: '1px solid var(--line, #e2e2dd)',
              padding: '5px 12px 7px',
              fontSize: 12,
              color: updateState.phase === 'error' ? 'var(--danger, #c93a3a)' : 'var(--muted, #8a8a84)',
              pointerEvents: 'none'
            }}
          >
            {updateState.phase === 'downloading' && (
              <>
                <div style={{ marginBottom: 4 }}>正在下载更新 {updatePercent == null ? '' : `${updatePercent}%`}</div>
                <div style={{ height: 3, borderRadius: 2, background: 'var(--line, #e2e2dd)', overflow: 'hidden' }}>
                  <div
                    style={{
                      height: '100%',
                      width: `${updatePercent ?? 15}%`,
                      background: 'var(--accent, #2f6fde)',
                      transition: 'width 120ms linear'
                    }}
                  />
                </div>
              </>
            )}
            {updateState.phase === 'ready' && <div>更新已下载，重启以完成安装</div>}
            {updateState.phase === 'error' && <div>更新失败：{updateState.message}</div>}
          </div>
        )}
      </div>
      <DragOverlay modifiers={[snapCenter]} dropAnimation={null}>
        {dragged && (
          <div className="drag-card">
            <div className="drag-card-name">{dragged.name}</div>
            <div className="drag-card-sub">
              {dragged.usage.weeklyPercent != null ? `每周额度 ${dragged.usage.weeklyPercent}% 已用` : '额度未知'}
              {resetLabel(dragged.usage.resetText, dragged.resetTime, dragged.resetDate) && ` · ${resetLabel(dragged.usage.resetText, dragged.resetTime, dragged.resetDate)}`}
            </div>
          </div>
        )}
      </DragOverlay>
    </DndContext>
  )
}
