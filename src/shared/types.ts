// 主进程、preload、渲染层共用的类型与默认配置。

export interface Usage {
  weeklyPercent: number | null // 每周额度已用 %
  extraPercent: number | null // 额外额度已用 %
  resetText: string | null // "10月17日"
  extraText: string | null // 额外额度剩余，如 "20 亿个词元"
  raw: string | null
  updatedAt: number | null
  error?: string | null
}

export interface Account {
  id: string
  name: string
  remark: string
  sleeping?: boolean // 手动休眠：不创建 webview
  usage: Usage
  manualUsage: string // 手填兜底
  resetDate?: string // 手填的重置日期 "YYYY-MM-DD"
  resetTime?: string // 手填的重置时刻 "HH:MM"（页面上抓不到时间，只抓得到日期）
}

export interface Tab {
  id: string
  name: string
  color?: string // 组名左侧竖条的颜色，创建时分配，排序不变
  accountIds: string[] // 顺序即列顺序
}

export interface LayoutRule {
  selector: string
  action: 'hide' | 'style'
  css?: string
  note?: string
}

export interface Rules {
  chat: {
    input: string
    sendButton: string
    stopButton: string // 出现即视为"生成中"
    assistantMessage: string
    userMessage: string
    mainChatPath: string // 主要聊天的 pathname
  }
  status: {
    panel: string
    connectedPattern: string
    activityTimePattern: string
  }
  usage: {
    // 打开设置：先发 ⌘,（与页面布局无关），不行再点按钮 → 菜单项
    openMenuButton: string // "设置" 按钮（宽屏在左侧 dock，窄屏在右下角）
    menuItemText: string // 菜单里的 "设置"
    sectionTitle: string // "使用情况"
    progressBar: string // 进度条，第 1 个是每周额度，第 2 个是额外额度
    intervalMin: number
  }
  layout: LayoutRule[]
  perf: {
    pauseLoopingVideos: boolean // 头像等循环播放的装饰视频，四路同时解码很耗 GPU
    hibernateAfterMin: number // 离开某个组多少分钟后卸载该组的页面以释放内存；0 = 从不（全部常驻）
    warmPoolSize: number // 后台最多同时保留几个非当前组的页面（最近用过的优先）；0 = 不限
  }
}

export interface AppConfig {
  version: 1
  homeUrl: string
  window: { width: number; height: number; x?: number; y?: number; activeTabId: string | null; sidebarCollapsed?: boolean; sidebarWidth?: number }
  tabs: Tab[]
  accounts: Record<string, Account>
  rules: Rules
}

// 渲染层看到的运行时状态（不落盘）
export interface AccountStatus {
  connected: boolean | null
  busy: boolean
  draft: boolean // 输入框里有用户没发出的文字
  loggedIn: boolean | null
  path: string
  lastActivity: { title: string; time: string } | null
  lastAssistant: string | null
}

// 组颜色的取色板（新组优先用还没被占用的颜色）
export const TAB_COLORS = ['#2f6fde', '#e0773b', '#2f9e6b', '#9b59d0', '#d6455d', '#1aa3b8', '#c49a1c', '#5b6b7f']

export const DEFAULT_RULES: Rules = {
  chat: {
    input: 'textarea[placeholder="消息"]',
    sendButton: 'button[aria-label="发送"]',
    stopButton: 'button[aria-label*="停止"], button[aria-label*="Stop"], button[aria-label*="stop"]',
    assistantMessage: '[data-message-role="assistant"]',
    userMessage: '[data-message-role="user"]',
    mainChatPath: '/'
  },
  status: {
    panel: '[data-testid="hatch-status-panel-sliding-surface"]',
    connectedPattern: '^(已连接|Connected)$',
    activityTimePattern: '^\\d{1,2}:\\d{2}\\s?(am|pm|AM|PM)?$'
  },
  usage: {
    openMenuButton: 'button[aria-label="设置"], button[aria-label="更多"]',
    menuItemText: '设置',
    sectionTitle: '使用情况',
    progressBar: '[role="progressbar"]',
    intervalMin: 60
  },
  perf: { pauseLoopingVideos: true, hibernateAfterMin: 10, warmPoolSize: 3 },
  layout: [
    { selector: '[data-testid="app-download-dock-mark"]', action: 'hide', note: '下载 Muse 应用' },
    { selector: '[data-testid="hatch-invite-friends-button"]', action: 'hide', note: '邀请' },
    { selector: '[data-testid="hatch-side-chats-panel-shell"]', action: 'hide', note: '聊天列表（需要时可删掉此条）' },
    { selector: '[data-testid="hatch-status-panel-sliding-surface"]', action: 'hide', note: '右侧状态面板（信息已搬到列头）' }
  ]
}

// 重置提示：若手填了 resetDate（YYYY-MM-DD），按 7 天为周期固定 resetTime（默认 00:00）推算下一次重置时间并倒推剩余时间；
// 否则沿用抓到的 resetText（如 "10月17日"）+ 手填的 resetTime → "10月17日14点30分重置"
function nextWeeklyReset(resetDate: string, resetTime?: string, now = Date.now()): Date | null {
  const dm = resetDate.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!dm) return null
  const tm = resetTime?.match(/^(\d{1,2}):(\d{2})$/)
  const h = tm ? Number(tm[1]) : 0
  const min = tm ? Number(tm[2]) : 0
  const target = new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), h, min, 0, 0)
  if (target.getTime() <= now) {
    const weeks = Math.floor((now - target.getTime()) / (7 * 86_400_000)) + 1
    target.setDate(target.getDate() + weeks * 7)
    while (target.getTime() <= now) target.setDate(target.getDate() + 7)
    target.setHours(h, min, 0, 0)
  }
  return target
}

export function resetLabel(
  resetText: string | null,
  resetTime?: string,
  resetDate?: string,
  now = Date.now()
): string | null {
  if (resetDate) {
    const target = nextWeeklyReset(resetDate, resetTime, now)
    if (target) {
      const diffMs = target.getTime() - now
      const totalMin = Math.floor(diffMs / 60_000)
      const days = Math.floor(totalMin / 1440)
      const hours = Math.floor((totalMin % 1440) / 60)
      const mins = totalMin % 60
      if (days > 0) return hours > 0 ? `${days}天${hours}小时后重置` : `${days}天后重置`
      if (hours > 0) return mins > 0 ? `${hours}小时${mins}分后重置` : `${hours}小时后重置`
      return mins > 0 ? `${mins}分后重置` : '即将重置'
    }
  }
  const tm = resetTime?.match(/^(\d{1,2}):(\d{2})$/)
  if (!resetText) return null
  return tm ? `${resetText}${Number(tm[1])}点${tm[2]}分重置` : `${resetText}重置`
}

export function resetExactLabel(resetText: string | null, resetTime?: string, resetDate?: string, now = Date.now()): string | null {
  if (resetDate) {
    const target = nextWeeklyReset(resetDate, resetTime, now)
    if (target) {
      const tm = resetTime?.match(/^(\d{1,2}):(\d{2})$/)
      const d = `${target.getMonth() + 1}月${target.getDate()}日`
      return tm ? `${d}${Number(tm[1])}点${tm[2]}分重置` : `${d}重置`
    }
  }
  const tm = resetTime?.match(/^(\d{1,2}):(\d{2})$/)
  if (!resetText) return null
  return tm ? `${resetText}${Number(tm[1])}点${tm[2]}分重置` : `${resetText}重置`
}

export function emptyUsage(): Usage {
  return { weeklyPercent: null, extraPercent: null, resetText: null, extraText: null, raw: null, updatedAt: null, error: null }
}

export function defaultConfig(): AppConfig {
  return {
    version: 1,
    homeUrl: 'https://muse.ai/',
    window: { width: 1600, height: 1000, activeTabId: 't1' },
    tabs: [{ id: 't1', name: '默认组', accountIds: [] }],
    accounts: {},
    rules: DEFAULT_RULES
  }
}

/** 「3 小时前」这类相对时间，用来提示额度数据的陈旧程度 */
export function relativeTime(ts: number | null | undefined, now = Date.now()): string | null {
  if (!ts) return null
  const min = Math.floor((now - ts) / 60_000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hours = Math.floor(min / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

/** 额度数据算不算陈旧：超过 intervalMin 的两倍且至少 6 小时没更新 */
export function usageIsStale(usage: { updatedAt: number | null }, intervalMin: number, now = Date.now()): boolean {
  if (!usage.updatedAt) return false
  const limit = Math.max(6 * 60, intervalMin * 2) * 60_000
  return now - usage.updatedAt > limit
}

/** 开发模式的内存面板：一个进程一行 */
export interface ProcMetric {
  pid: number
  kind: string
  account?: string
  memMB: number
  cpu: number
}
