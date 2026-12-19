// 「读额度」这件事的唯一实现：在 muse 页面里打开设置 → 读「使用情况」那一段。
//
// 写成**自包含函数**（不引用模块作用域里的任何东西），这样两种调用方式共用同一份逻辑：
//   1. 主进程对已加载的账号，直接在那一页里跑（用完即走，不开新窗口）；
//   2. 对没加载/休眠的账号开离屏窗口，用 usageScrapeScript() 拼成字符串交给 executeJavaScript。
// muse 改版时只改这里，不会出现两套选择器。
//
// 注意：函数体里只用原生 API，不要用对象展开/外部工具函数 —— 它会被 toString() 序列化。
// 必须跑在**页面主世界**：React 挂在 DOM 上的 __reactFiber$ 在隔离世界里看不到。

import { compactTokenCount, type Rules, type Usage } from './types.ts'

export interface UsageStructured {
  /** 每周额度已用 % */
  weeklyPercent?: number
  /** 额外额度已用 % */
  extraPercent?: number
  /** 额外额度文案里的「剩余 xxx」 */
  extraText?: string
  /** 额外额度剩余（面板给的计数，≈词元数/25） */
  extraBalance?: number
  /** 额外额度总量（同上） */
  extraTotal?: number
  /** 重置日期文案，如「12月18日」 */
  resetText?: string
}

export interface UsageReadOptions {
  /** 等页面就绪的上限：离屏窗口是新页面要 30 秒，常驻页面 3 秒就够 */
  readyTimeoutMs?: number
  /** 发 ⌘, 之前的等待：新页面要等它把快捷键注册好，常驻页面不用等 */
  settleMs?: number
  /** 读取期间把设置面板遮住、读完替用户关掉。用于「借常驻页面读」这条热路径 */
  invisible?: boolean
}

export interface UsageReadResult {
  /** 「使用情况」那一段的文字，交给 parseUsage 兜底解析 */
  raw?: string
  /** 进度条的 aria-valuenow，第 1 个每周额度、第 2 个额外额度 */
  bars?: number[]
  /** 从面板 props 里读到的结构化数值（拿不到就用 raw 兜底） */
  structured?: UsageStructured
  /** 面板是我们开的、但收尾时关不掉（有些布局根本没有关闭按钮） */
  leftover?: boolean
  error?: string
}

export async function readUsageInPage(
  r: Rules['usage'],
  opts: UsageReadOptions = {}
): Promise<UsageReadResult> {
  const readyTimeoutMs = opts.readyTimeoutMs ?? 30000
  const settleMs = opts.settleMs ?? 2500
  const invisible = opts.invisible === true

  const sleep = (ms: number): Promise<void> =>
    new Promise((res) => {
      setTimeout(res, ms)
    })
  const waitFor = async (fn: () => Element | null, ms: number): Promise<Element | null> => {
    const t = Date.now()
    while (Date.now() - t < ms) {
      const v = fn()
      if (v) return v
      await sleep(300)
    }
    return null
  }
  const query = (sel: string): Element | null => {
    try {
      return document.querySelector(sel)
    } catch {
      return null
    }
  }
  const bodyText = (): string => {
    const b = document.body
    return b ? b.innerText || b.textContent || '' : ''
  }

  // 页面就绪：有输入框，或已经能看到「设置」入口
  let ready: Element | null = null
  const t0 = Date.now()
  while (Date.now() - t0 < readyTimeoutMs) {
    ready = query('textarea') || query(r.openMenuButton)
    if (ready) break
    await sleep(300)
  }
  if (!ready) return { error: /登录|Log in|Sign in/.test(bodyText()) ? '未登录' : '页面未加载' }

  const findTitle = (): Element | null => {
    const all = Array.prototype.slice.call(document.querySelectorAll('*')) as Element[]
    for (const e of all) if (e.children.length === 0 && (e.textContent || '').trim() === r.sectionTitle) return e
    return null
  }

  // 从「使用情况」标题往上找 6 层，取第一个含进度条的容器
  const findBox = (): Element | null => {
    let el: Element | null = findTitle()
    for (let i = 0; i < 6 && el; i++) {
      el = el.parentElement
      if (el && el.querySelectorAll(r.progressBar).length) return el
    }
    return null
  }

  const listDialogs = (): HTMLElement[] =>
    Array.prototype.slice.call(
      document.querySelectorAll('[role="dialog"],[data-slot="dialog-content"]')
    ) as HTMLElement[]
  // 认「设置面板」的三种长相：能看到分区标题 / 导航首页的那几个词 / 至少两个导航词。
  // 不依赖「新冒出来的那个」：残留的、上次没关干净的面板也得能用，否则会一路失败。
  const NAV_WORDS = ['浏览器', '连接器', '钱包', '设备', '法律信息', '退出']
  const looksSettings = (d: HTMLElement): boolean => {
    const t = d.innerText || ''
    return (
      t.indexOf(r.sectionTitle) >= 0 ||
      t.indexOf(r.generalTabText) >= 0 ||
      NAV_WORDS.filter((w) => t.indexOf(w) >= 0).length >= 2
    )
  }
  const settingsDialog = (): HTMLElement | null => listDialogs().filter(looksSettings).pop() ?? null

  // 面板本来是不是开着的（用户自己开的就别替他关）
  const wasOpen = !!findTitle() || !!settingsDialog()
  const prevFocus = document.activeElement as HTMLElement | null

  if (invisible && !wasOpen && !document.getElementById('muse-panel-usage-mask')) {
    // 读取期间把设置面板遮住：它确实渲染了，但用户看不见、也点不到
    const st = document.createElement('style')
    st.id = 'muse-panel-usage-mask'
    st.textContent =
      '[role="dialog"],[data-slot="dialog-content"]{opacity:0 !important;pointer-events:none !important}'
    ;(document.head || document.documentElement).appendChild(st)
  }

  // 从进度条往上找 React fiber，直接读面板组件的 props（比解析文字准，还能拿到总额度）
  const readStructured = (): UsageStructured | undefined => {
    try {
      const leaf = query(r.progressBar)
      if (!leaf) return undefined
      const fkey = Object.keys(leaf).filter((k) => k.indexOf('__reactFiber$') === 0)[0]
      if (!fkey) return undefined
      let f = (leaf as unknown as Record<string, unknown>)[fkey] as
        | { memoizedProps?: Record<string, unknown>; return?: unknown }
        | undefined
      for (let i = 0; i < 16 && f; i++) {
        const p = f.memoizedProps
        const mu = p && (p.monthlyUsage as Record<string, unknown> | undefined)
        const pu = p && (p.purchasedUsage as Record<string, unknown> | undefined)
        if (mu && pu) {
          const out: UsageStructured = {}
          if (typeof mu.usedPercent === 'number') out.weeklyPercent = mu.usedPercent
          const vl = typeof pu.valueLabel === 'string' ? pu.valueLabel : ''
          const pm = vl.match(/已使用\s*(\d+(?:\.\d+)?)\s*%/)
          if (pm) out.extraPercent = Number(pm[1])
          const rm = vl.match(/剩余\s*([^）)]+)/)
          if (rm) out.extraText = rm[1].trim()
          if (typeof pu.balance === 'number') out.extraBalance = pu.balance
          if (typeof pu.total === 'number') out.extraTotal = pu.total
          const sub = typeof p.subtext === 'string' ? p.subtext : ''
          const dm = sub.match(/重置时[间間][：:]\s*(.+)$/) ?? sub.match(/将在\s*(.+?)\s*重置/)
          if (dm) out.resetText = dm[1].trim()
          return out
        }
        f = f.return as typeof f
      }
    } catch {
      // 结构化读不到就退回文字解析
    }
    return undefined
  }

  // 收尾：面板是我们开的就替用户关掉（⌘, 与 Esc 都关不掉，只能点关闭按钮），去掉遮罩，还焦点。
  // 有些布局（窄窗口下的「设置页」）根本没有关闭按钮，这时返回 false，交给主进程兜底。
  const cleanup = (): boolean => {
    try {
      if (!wasOpen) {
        const dialogs = listDialogs()
        const dlg = dialogs.length ? dialogs[dialogs.length - 1] : null
        const btn = dlg
          ? (Array.prototype.slice
              .call(dlg.querySelectorAll('button'))
              .find((b: Element) =>
                /close|关闭/i.test((b.getAttribute('aria-label') || '') + (b.getAttribute('title') || ''))
              ) as HTMLElement | undefined)
          : undefined
        if (btn) btn.click()
      }
      const st = document.getElementById('muse-panel-usage-mask')
      if (st) st.remove()
      if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) prevFocus.focus()
      return !settingsDialog() && !findTitle()
    } catch {
      // 收尾失败不影响已经读到的数据
      return true
    }
  }

  const pressComma = (): void => {
    const ev = new KeyboardEvent('keydown', { key: ',', code: 'Comma', metaKey: true, bubbles: true })
    document.dispatchEvent(ev)
  }
  // 找「通用」那一项：文字可能被图标/角标拼在一起，所以允许后面有少量杂字符；
  // 只点看得见的元素（窄布局里那个「返回」是 hidden，点了没用）。
  const findNavItem = (text: string): HTMLElement | null => {
    const roots: Element[] = [settingsDialog() ?? document.documentElement, document.documentElement]
    for (const root of roots) {
      const els = Array.prototype.slice.call(
        root.querySelectorAll('button,a,li,div,span,[role="menuitem"],[role="tab"]')
      ) as HTMLElement[]
      const hit = els.find((e) => {
        const t = (e.textContent || '').trim()
        if (!t || t.length > text.length + 4) return false
        if (t !== text && t.indexOf(text) !== 0) return false
        const rect = e.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      })
      if (hit) return hit
    }
    return null
  }
  // 窄布局里子页左上角是「返回」（一个只有图标的按钮，和关闭按钮不同）
  const backButton = (root: HTMLElement): HTMLElement | null =>
    (Array.prototype.slice.call(root.querySelectorAll('button')) as HTMLElement[]).find(
      (b) =>
        !(b.textContent || '').trim() &&
        !/close|关闭/i.test((b.getAttribute('aria-label') || '') + (b.getAttribute('title') || '')) &&
        !!b.querySelector('svg')
    ) ?? null

  const core = async (): Promise<UsageReadResult> => {
    // ⌘, 打开设置。页面刚加载时快捷键可能还没注册，重试几次；
    // 一旦面板冒出来就别再按了（它可能停在别的子页，再按没用）。
    if (settleMs > 0) await sleep(settleMs)
    let title = findTitle()
    for (let i = 0; i < 3 && !title; i++) {
      pressComma()
      title = await waitFor(findTitle, 2500)
      if (!title && settingsDialog()) break
    }

    // 设置会记住上次停的子页：可能是「导航首页」（通用/浏览器/连接器/钱包…），也可能是某个子页。
    // 首页 → 直接点「通用」；子页 → 先点返回回到首页，再点「通用」。
    for (let round = 0; round < 4 && !title; round++) {
      const dlg = settingsDialog()
      if (!dlg) break
      const nav = findNavItem(r.generalTabText)
      if (nav) {
        ;(nav.closest('button') || nav).click()
        title = await waitFor(findTitle, 5000) // 分区是懒加载的，给它久一点
        if (title) break
      }
      const back = backButton(dlg)
      if (!back) break
      back.click()
      await sleep(900)
    }
    if (!title) return { error: '打不开设置' }

    // 标题出来了，但容器里的数据可能还在加载，最多等 15 秒
    const box: Element | null = findBox() ?? (await waitFor(findBox, 15000))
    if (!box) return { error: '用量数据未加载', structured: readStructured() }

    await sleep(300)
    const bars: number[] = []
    const nodes = box.querySelectorAll(r.progressBar)
    for (let i = 0; i < nodes.length; i++) {
      const v = nodes[i].getAttribute('aria-valuenow')
      if (v != null) bars.push(Number(v))
    }
    const el = box as HTMLElement
    const raw = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
    return { raw, bars, structured: readStructured() }
  }

  let result: UsageReadResult = { error: '读取失败' }
  try {
    result = await core()
  } catch (e) {
    result = { error: String(e) }
  }
  const closed = cleanup()
  // 只有「我们自己开的、又关不掉」才需要主进程兜底；用户自己开着的面板不动它
  if (!closed && !wasOpen) return { ...result, leftover: true }
  return result
}

/**
 * 把读额度这段逻辑拼成一段自执行代码，交给 executeJavaScript。
 * 注意必须跑在**页面主世界**：React 挂在 DOM 上的 __reactFiber$ 在隔离世界里看不到。
 */
export function usageScrapeScript(rules: Rules['usage'], opts: UsageReadOptions = {}): string {
  const merged: UsageReadOptions = { readyTimeoutMs: 30000, settleMs: 2500, invisible: false, ...opts }
  return `(${readUsageInPage.toString()})(${JSON.stringify(rules)}, ${JSON.stringify(merged)})`
}

/** 解析 Muse 设置「使用情况」的 Next.js Server Action 响应（text/x-component flight），提取额度结构 */
export function parseUsageSubscriptionAction(text: string): { structured: UsageStructured; raw: string } | null {
  if (!text) return null
  for (const line of text.split('\n')) {
    const sep = line.indexOf(':')
    if (sep <= 0) continue
    let obj: unknown
    try {
      obj = JSON.parse(line.slice(sep + 1))
    } catch {
      continue
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
    const sub = (obj as Record<string, unknown>).subscription
    if (!sub || typeof sub !== 'object' || Array.isArray(sub)) continue
    const s = sub as Record<string, unknown>
    const usage = s.usage && typeof s.usage === 'object' && !Array.isArray(s.usage) ? (s.usage as Record<string, unknown>) : {}
    const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
    const clean = (v: unknown): string => (typeof v === 'string' ? v.replace(/\u00a0/g, ' ').trim() : '')
    const pct = (t: string): number | undefined => {
      const m = t.match(/已使用\s*(\d+(?:\.\d+)?)\s*%/) ?? t.match(/(\d+(?:\.\d+)?)%\s*used/i)
      return m ? Number(m[1]) : undefined
    }
    const usageRowValueLabel = clean(s.usageRowValueLabel)
    const topupRowValueLabel = clean(s.topupRowValueLabel)
    const statusSubtitle = clean(s.statusSubtitle)
    const weeklyPercent = num(usage.percentUsed) ?? pct(usageRowValueLabel)
    const extraPercent = pct(topupRowValueLabel)
    const extraBalance = num(s.topupBalance)
    const extraTotal = num(s.topupTotal)
    // 额外额度剩余：优先 balance×25（两语言一致、与中文页面同款整数亿）；否则解析中/英文文案
    let extraText = ''
    if (extraBalance != null && extraBalance >= 0 && (extraBalance > 0 || (extraTotal ?? 0) > 0)) {
      const compact = compactTokenCount(extraBalance * 25)
      if (compact) extraText = `${compact}个词元`
    }
    if (!extraText) {
      const zh = topupRowValueLabel.match(/剩余\s*([^）)]+)/)
      if (zh) extraText = zh[1].trim()
      else {
        const en = topupRowValueLabel.match(/\(([^)]+)\)/)
        const mm = en ? en[1].match(/(\d+(?:\.\d+)?)\s*([KMB])?\b/i) : null
        if (mm) {
          const mult = mm[2]?.toUpperCase() === 'B' ? 1e9 : mm[2]?.toUpperCase() === 'M' ? 1e6 : mm[2]?.toUpperCase() === 'K' ? 1e3 : 1
          const compact = compactTokenCount(Number(mm[1]) * mult)
          if (compact) extraText = `${compact}个词元`
        }
      }
    }
    const resetMatch =
      statusSubtitle.match(/重置时[间間][：:]\s*(.+)$/) ?? statusSubtitle.match(/resets?\s+(?:on\s+|at\s+)?(.+)$/i)
    const structured: UsageStructured = {
      ...(weeklyPercent != null ? { weeklyPercent } : {}),
      ...(extraPercent != null ? { extraPercent } : {}),
      ...(resetMatch ? { resetText: resetMatch[1].trim() } : {}),
      ...(extraText ? { extraText } : {}),
      ...(extraBalance != null ? { extraBalance } : {}),
      ...(extraTotal != null ? { extraTotal } : {})
    }
    if (structured.weeklyPercent == null && structured.extraText == null && structured.resetText == null) continue
    const raw = [
      clean(s.usageRowLabel),
      usageRowValueLabel,
      statusSubtitle,
      clean(s.topupRowLabel),
      topupRowValueLabel
    ]
      .filter(Boolean)
      .join(' · ')
    return { structured, raw }
  }
  return null
}

/** 「使用情况」那段文字 → 结构化额度字段。进度条的 aria-valuenow 更准，优先用 */
export function parseUsage(
  raw: string,
  bars: number[] = []
): Pick<Usage, 'weeklyPercent' | 'extraPercent' | 'resetText' | 'extraText'> {
  const pcts = [...raw.matchAll(/(?:已使用|已用)\s*(\d+(?:\.\d+)?)\s*%/g)].map((m) => Number(m[1]))
  const reset =
    raw.match(/将在\s*(.+?)\s*重置/) ??
    raw.match(/重置时间[：:]\s*(.+?)(?=\s*(?:已使用|已用|\d+(?:\.\d+)?%|$))/) ??
    raw.match(/resets?\s+(?:on\s+|at\s+)?(.+?)(?=\s*(?:used|\d+(?:\.\d+)?%|$))/i)
  const extra = raw.match(/剩余\s*([^）)]+)/)
  const num = (v: number | undefined): number | null => (v != null && Number.isFinite(v) ? v : null)
  return {
    weeklyPercent: num(bars[0]) ?? num(pcts[0]),
    extraPercent: num(bars[1]) ?? num(pcts[1]),
    resetText: reset ? reset[1].trim() : null,
    extraText: extra ? extra[1].trim() : null
  }
}
