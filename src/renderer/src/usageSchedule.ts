// 定时刷新额度的纯调度选择：只选当前组、视口内可见、未休眠且数据过期的账号；
// 最小化/页面隐藏时暂停，切组不会触发后台整批冷加载。
import type { AppConfig } from '../../shared/types.ts'
import { effectiveViewMode } from '../../shared/chat.ts'

export interface AutoRefreshSelectionArgs {
  cfg: AppConfig | null
  visibleIds: Set<string>
  hiddenSince: number | null
  documentHidden: boolean
  now: number
  olderThanMs: number | null
  liveReady: (id: string) => boolean
}

export function selectStaleAutoRefreshIds(args: AutoRefreshSelectionArgs): string[] {
  const { cfg, visibleIds, hiddenSince, documentHidden, now, olderThanMs, liveReady } = args
  if (!cfg || documentHidden || hiddenSince !== null) return []
  const activeTabId = cfg.window.activeTabId
  const activeTab = cfg.tabs.find((t) => t.id === activeTabId)
  const activeIds = new Set(activeTab?.accountIds ?? [])
  const lightChat = cfg.rules.lightChat
  return Object.values(cfg.accounts)
    .filter((a) => !a.sleeping && activeIds.has(a.id) && visibleIds.has(a.id))
    .filter((a) => liveReady(a.id) || effectiveViewMode(a, lightChat) === 'chat')
    .filter((a) => (olderThanMs == null ? true : !a.usage?.updatedAt || now - a.usage.updatedAt > olderThanMs))
    .map((a) => a.id)
}
