// 主进程、preload、渲染层共用的类型与默认配置。
import { DEFAULT_LIGHT_CHAT, type LightChatRules } from './chat.ts'

export interface Usage {
  weeklyPercent: number | null // 每周额度已用 %
  extraPercent: number | null // 额外额度已用 %
  resetText: string | null // "10月17日"
  extraText: string | null // 额外额度剩余，如 "20 亿个词元"
  extraBalance?: number | null // 面板给的剩余计数（≈词元数/25，仅存档，不直接展示）
  extraTotal?: number | null // 面板给的额度总量计数（同上）
  raw: string | null
  updatedAt: number | null
  error?: string | null
}

export interface Account {
  id: string
  name: string
  remark: string
  pinned?: boolean // 在轻量面板中也保留已打开的页面
  sleeping?: boolean // 手动休眠：不创建 webview
  usage: Usage
  manualUsage: string // 手填兜底
  resetDate?: string // 手填的重置日期 "YYYY-MM-DD"
  resetTime?: string // 手填的重置时刻 "HH:MM"（页面上抓不到时间，只抓得到日期）
  viewMode?: 'web' | 'chat' // 展示方式：轻量聊天（缺省）或列内嵌 Web 网页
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
    generalTabText: string // 设置里的「通用」那一项；窄布局下设置会先打开导航首页，要点它才进得去
    intervalMin: number // 定时刷新间隔（分钟），0 = 不自动刷新
  }
  layout: LayoutRule[]
  lightChat: LightChatRules
  perf: {
    pauseLoopingVideos: boolean // 头像等循环播放的装饰视频，四路同时解码很耗 GPU
    hibernateAfterMin: number // 离开某个组多少分钟后卸载该组的页面以释放内存；0 = 从不（全部常驻）
    memoryMode: number // 0 极致省内存，1 智能均衡，2 极速切换，3 轻量面板
    budgetMB: number // 工作集软上限，0 关闭
    warmPoolSize: number // -1 不保留，0 不限（兼容旧配置）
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
  uploading: boolean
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
    generalTabText: '通用',
    intervalMin: 60
  },
  lightChat: { ...DEFAULT_LIGHT_CHAT },
  perf: { pauseLoopingVideos: true, hibernateAfterMin: 10, memoryMode: 0, budgetMB: 0, warmPoolSize: -1 },
  layout: [
    { selector: '[data-testid="app-download-dock-mark"]', action: 'hide', note: '下载 Muse 应用' },
    { selector: '[data-testid="hatch-invite-friends-button"]', action: 'hide', note: '邀请' },
    { selector: '[data-testid="hatch-side-chats-panel-shell"]', action: 'hide', note: '聊天列表（需要时可删掉此条）' },
    { selector: '[data-testid="hatch-status-panel-sliding-surface"]', action: 'hide', note: '右侧状态面板（信息已搬到列头）' }
  ]
}

// 重置提示：若手填了 resetDate（YYYY-MM-DD），按 7 天为周期固定 resetTime（默认 00:00）推算下一次重置时间并倒推剩余时间；
// 否则沿用抓到的 resetText（如 "10月17日"）+ 手填的 resetTime → "10月17日14点30分重置"
/** 某个「重置发生时刻」按 7 天周期滚到未来最近一次（时刻沿用 resetTime） */
export function rollWeeklyToFuture(from: Date, resetTime?: string, now = Date.now()): Date {
  const tm = resetTime?.match(/^(\d{1,2}):(\d{2})$/)
  const h = tm ? Number(tm[1]) : 0
  const min = tm ? Number(tm[2]) : 0
  const target = new Date(from.getFullYear(), from.getMonth(), from.getDate(), h, min, 0, 0)
  if (target.getTime() <= now) {
    const weeks = Math.floor((now - target.getTime()) / (7 * 86_400_000)) + 1
    target.setDate(target.getDate() + weeks * 7)
    while (target.getTime() <= now) target.setDate(target.getDate() + 7)
    target.setHours(h, min, 0, 0)
  }
  return target
}

function nextWeeklyReset(resetDate: string, resetTime?: string, now = Date.now()): Date | null {
  const dm = resetDate.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!dm) return null
  return rollWeeklyToFuture(new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])), resetTime, now)
}

/** Date → "YYYY-MM-DD"（本地时区） */
export function isoDate(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/**
 * 把 muse 页面上的重置日期文案解析成日期（本地 00:00）。
 * 支持「12月18日」「2026年12月18日」「Dec 18」「12/18」；只有日期没有年份时取最近的未来那一天。
 */
export function parseResetDateText(text: string | null | undefined, now = Date.now()): Date | null {
  if (!text) return null
  const s = text.replace(/\u00a0/g, ' ').trim()
  if (!s) return null
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  // 页面只给「几月几日」，年份按离今天最近的年头取：偏上半年那种（如 1月3日 之于 12月30日）
  // 自动算到明年。注意不能因为"已经过去"就加一年 —— 数据可能是滞后的，滚动交给 rollWeeklyToFuture。
  const pick = (month: number, day: number): Date | null => {
    if (!(month >= 1 && month <= 12) || !(day >= 1 && day <= 31)) return null
    let d = new Date(today.getFullYear(), month - 1, day, 0, 0, 0, 0)
    if (d.getDate() !== day) return null // 2月30日之类
    const diffDays = (d.getTime() - today.getTime()) / 86_400_000
    if (diffDays < -180) d = new Date(today.getFullYear() + 1, month - 1, day, 0, 0, 0, 0)
    else if (diffDays > 180) d = new Date(today.getFullYear() - 1, month - 1, day, 0, 0, 0, 0)
    return d
  }
  let m = s.match(/(\d{4})\s*[年/-]\s*(\d{1,2})\s*[月/-]\s*(\d{1,2})/)
  if (m) return pick(Number(m[2]), Number(m[3]))
  m = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/)
  if (m) return pick(Number(m[1]), Number(m[2]))
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
  m = s.match(/([A-Za-z]{3,9})\.?\s+(\d{1,2})/)
  if (m) {
    const idx = months.indexOf(m[1].slice(0, 3).toLowerCase())
    if (idx >= 0) return pick(idx + 1, Number(m[2]))
  }
  m = s.match(/\b(\d{1,2})\/(\d{1,2})\b/)
  if (m) return pick(Number(m[1]), Number(m[2]))
  return null
}

const DAY_MS = 86_400_000

/**
 * 用页面抓到的重置日期校准「重置日期」这一项，返回需要写回的新值（YYYY-MM-DD）。
 *
 * - 还没填过 → 直接用页面日期补上（顺带回填到设置里的日期输入框）
 * - 填过但不一致 → 以页面为准改掉；相差 <1 天不动，避免页面缓存导致的抖动
 * - 一致 / 页面日期解析不出来 → 返回 null，不做任何修改
 *
 * 时刻（resetTime）永远是用户自己设的，这里不碰。
 */
export function reconcileResetAnchor(
  resetDate: string | undefined,
  resetTime: string | undefined,
  scrapedText: string | null | undefined,
  now = Date.now()
): string | null {
  const page = parseResetDateText(scrapedText, now)
  if (!page) return null
  const theirs = rollWeeklyToFuture(page, resetTime, now)
  const anchor = isoDate(theirs)
  if (!resetDate) return anchor
  const mine = nextWeeklyReset(resetDate, resetTime, now)
  if (!mine) return anchor // 填的格式不对，用页面的覆盖
  if (Math.abs(theirs.getTime() - mine.getTime()) < DAY_MS) return null
  return anchor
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
      const tm = resetTime?.match(/^(\d{1,2}):(\d{2})$/)
      const hhmm = tm ? `${String(Number(tm[1])).padStart(2, '0')}:${tm[2]}` : '00:00'
      const d0 = new Date(now)
      d0.setHours(0, 0, 0, 0)
      const d1 = new Date(target)
      d1.setHours(0, 0, 0, 0)
      const days = Math.round((d1.getTime() - d0.getTime()) / DAY_MS)
      if (days <= 0) return `今天 ${hhmm} 重置`
      if (days === 1) return `明天 ${hhmm} 重置`
      if (days === 2) return `后天 ${hhmm} 重置`
      return `${target.getMonth() + 1}月${target.getDate()}日 ${hhmm} 重置`
    }
  }
  const tm = resetTime?.match(/^(\d{1,2}):(\d{2})$/)
  if (!resetText) return null
  return tm ? `${resetText}${Number(tm[1])}点${tm[2]}分重置` : `${resetText}重置`
}

/** 菜单里展示的「重置日期」：按锚点 + 重置时间滚动到下一次实际重置日期（YYYY-MM-DD） */
export function nextResetDateISO(resetDate?: string, resetTime?: string, now = Date.now()): string | null {
  if (!resetDate) return null
  const target = nextWeeklyReset(resetDate, resetTime, now)
  return target ? isoDate(target) : null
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

/** 词元数量 → 简洁整数单位（页面额度文案同款）：21000000000 → 「210亿」 */
export function compactTokenCount(n: number | null | undefined): string | null {
  if (n == null || !Number.isFinite(n) || n <= 0) return null
  if (n >= 1e8) return `${Math.round(n / 1e8)}亿`
  if (n >= 1e4) return `${Math.round(n / 1e4)}万`
  return String(Math.round(n))
}

/** 词元数量 → 紧凑写法：1240000000 → 「12.4 亿」，307000000 → 「3.07 亿」 */
export function formatTokens(n: number | null | undefined): string | null {
  if (n == null || !Number.isFinite(n)) return null
  if (n >= 1e8) return `${Number((n / 1e8).toFixed(2))} 亿`
  if (n >= 1e4) return `${Number((n / 1e4).toFixed(1))} 万`
  return String(n)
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

/** 进程内存指标：保留原始 KiB，显示/汇总时先按原始值求和再换算 MiB */
export interface ProcMetric {
  pid: number
  kind: string
  account?: string
  /** Electron app.getAppMetrics() workingSetSize，单位 KiB（原始值） */
  memKB: number
  /** memKB / 1024，仅供旧字段兼容/预算比较 */
  memMB: number
  cpu: number
}

/** 当前 App 进程指标快照（设置页每 15 秒刷新一次） */
export interface MetricsSnapshot {
  capturedAt: number
  processes: ProcMetric[]
  processCount: number
  totalMemKB: number
  totalMemMB: number
  /** 当前窗口里可见的聊天列数 */
  visibleChatColumns: number
  /** 已建立会话且在线的聊天列数 */
  onlineChatColumns: number
  /** 当前保持订阅流的账号数（含后台在途任务的列） */
  activeSubscriptions: number
  /** 已有聊天会话条目的账号数 */
  trackedAccounts: number
  /** 聊天快照合并/构建/字节/显示延迟统计（MUSE_PANEL_CHAT_STATS=1 时统计精确字节） */
  chatPerf?: import('./types').ChatPerfStats
}

export interface ChatPerfBucket {
  sec: number
  events: number
  builds: number
  bytes: number
  displayMs: number | null
}

export interface ChatPerfStats {
  totals: { events: number; builds: number; published: number; bytes: number }
  buckets: ChatPerfBucket[]
  lastDisplayLatencyMs: number | null
  maxDisplayLatencyMs: number | null
}

export interface ChatRuntimeStats {
  tracked: number
  visible: number
  online: number
  subscribed: number
}
