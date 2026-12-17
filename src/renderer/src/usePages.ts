import { useCallback, useEffect, useRef, useState } from 'react'
import type { AppConfig, MetricsSnapshot } from '../../shared/types'
import { registry } from './webviewRegistry'
import { planPages, protectedPage } from './pagePolicy'
import { effectiveViewMode } from '../../shared/chat'

export function usePages(cfg: AppConfig | null, dragging: boolean, refreshing: Record<string, string>, settingsOpen: boolean) {
  const [mounted, setMounted] = useState(new Set<string>())
  const [visible, setVisible] = useState(new Set<string>())
  const [selected, select] = useState<string>()
  const [hiddenSince, setHidden] = useState<number | null>(null)
  const [metricsSnapshot, setMetricsSnapshot] = useState<MetricsSnapshot>({
    capturedAt: 0,
    processes: [],
    processCount: 0,
    totalMemKB: 0,
    totalMemMB: 0,
    visibleChatColumns: 0,
    onlineChatColumns: 0,
    activeSubscriptions: 0,
    trackedAccounts: 0
  })
  const [snapshots, setSnapshots] = useState<Record<string, string>>({})
  const [tick, wake] = useState(0)
  const lastSeen = useRef(new Map<string, number>())
  const retry = useRef(new Map<string, number>())
  const previous = useRef<string[]>([])
  const eligible = useRef(new Set<string>())
  const nextLoad = useRef(0)
  const perf = cfg?.rules.perf
  const pressure = !!perf?.budgetMB && metricsSnapshot.totalMemMB > perf.budgetMB
  const observe = useCallback((id: string, shown: boolean) => {
    setVisible(old => {
      if (old.has(id) === shown) return old
      const next = new Set(old)
      if (shown) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  useEffect(() => window.panel.on('window:minimized', flag => setHidden(flag ? Date.now() : null)), [])

  const monitor = settingsOpen || !!perf?.budgetMB
  useEffect(() => {
    if (!monitor) return
    const sample = async (): Promise<void> => setMetricsSnapshot(await window.panel.metrics())
    void sample()
    const timer = setInterval(sample, 15000)
    return () => clearInterval(timer)
  }, [monitor])

  useEffect(() => {
    if (!cfg || dragging) return
    const lightChat = cfg.rules.lightChat
    const valid = (id: string): boolean => !!cfg.accounts[id] && !cfg.accounts[id].sleeping
    // 轻量聊天的账号不交给网页挂载调度（固定页面也只对网页生效）
    const web = (id: string): boolean => valid(id) && effectiveViewMode(cfg.accounts[id], lightChat) === 'web'
    const active = cfg.tabs.find(t => t.id === cfg.window.activeTabId)?.accountIds.filter(web) ?? []
    const pinned = new Set(Object.keys(cfg.accounts).filter(id => web(id) && cfg.accounts[id].pinned))
    const now = Date.now()
    for (const id of previous.current) if (mounted.has(id)) lastSeen.current.set(id, now)
    const { wanted, drop } = planPages(cfg.rules.perf, active, visible, pinned, mounted,
      selected, lastSeen.current, now, hiddenSince, pressure)
    previous.current = wanted
    for (const id of wanted) {
      lastSeen.current.set(id, now)
      retry.current.delete(id)
    }
    const remove = (id: string): void => {
      lastSeen.current.delete(id)
      retry.current.delete(id)
      setMounted(old => {
        const next = new Set(old)
        next.delete(id)
        return next
      })
    }
    for (const id of mounted) if (!web(id)) remove(id)
    // 每次只排下一个页面。视口、分组或配置变动时，取消旧计划。
    const load = wanted.find(id => !mounted.has(id))
    const timer = load && setTimeout(() => {
      nextLoad.current = Date.now() + 400
      setMounted(old => new Set(old).add(load))
    }, Math.max(0, nextLoad.current - now))

    eligible.current = new Set(drop.filter(id => valid(id) && !refreshing[id]))
    for (const id of drop) {
      if (!eligible.current.has(id) || now < (retry.current.get(id) ?? 0)) continue
      const entry = registry.get(id)
      if (!entry?.ready || entry.probe || protectedPage(entry.status)) continue
      void registry.probe(id).then(status => {
        if (!eligible.current.has(id) || registry.get(id) !== entry) return
        if (protectedPage(status)) retry.current.set(id, Date.now() + 5000)
        else remove(id)
      })
    }
    // 只有存在后台页时才需检查宽限期及任务结束。每次调度重新核对保护状态。
    const waiting = [...mounted].some(id => !wanted.includes(id) && !pinned.has(id))
    const check = waiting && setTimeout(() => wake(n => n + 1), 2000)
    return () => {
      eligible.current.clear()
      if (timer) clearTimeout(timer)
      if (check) clearTimeout(check)
    }
  }, [cfg, dragging, visible, mounted, selected, hiddenSince, pressure, tick, refreshing])

  const previews = !pressure && (perf?.memoryMode === 1 || perf?.memoryMode === 2)
  const current = useRef(cfg)
  useEffect(() => {
    current.current = previews ? cfg : null
    setSnapshots(old => Object.fromEntries(Object.entries(old).filter(([id]) =>
      previews && cfg?.accounts[id] && !cfg.accounts[id].sleeping)))
  }, [cfg, previews])

  // 切组前发起一次尽力而为的截图，不等待截图完成。由主进程限制并发并编码 JPEG。
  const capture = (): void => {
    if (!previews) return
    const id = [...visible].find(id => mounted.has(id) && registry.isReady(id))
    if (!id) return

    void window.panel.preview(id).then(data => {
      if (!data || !current.current?.accounts[id] || current.current.accounts[id].sleeping) return
      setSnapshots(old => {
        const cache = new Map(Object.entries(old))
        cache.delete(id)
        cache.set(id, data)
        let bytes = [...cache.values()].reduce((n, s) => n + s.length * 2, 0)
        for (const [key, value] of cache) {
          if (cache.size <= 6 && bytes <= 5 * 1024 * 1024) break
          cache.delete(key)
          bytes -= value.length * 2
        }
        return Object.fromEntries(cache)
      })
    })
  }
  return { mounted, visible, observe, select, metrics: metricsSnapshot.processes, metricsSnapshot, snapshots, capture, pressure, hiddenSince }
}
