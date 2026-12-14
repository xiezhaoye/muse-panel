// 「读额度」这件事的唯一实现：在 muse 页面里打开设置 → 读「使用情况」那一段。
//
// 写成**自包含函数**（不引用模块作用域里的任何东西），这样两种调用方式共用同一份逻辑：
//   1. preload 直接调用 → 读已经在跑的那个常驻页面，零额外进程、几乎瞬时；
//   2. 主进程对未加载/休眠的账号开离屏窗口，用 usageScrapeScript() 把它拼成字符串
//      交给 executeJavaScript。
// muse 改版时只改这里，不会出现「常驻页读法」和「离屏窗口读法」两套选择器。
//
// 注意：函数体里只用原生 API，不要用对象展开/外部工具函数 —— 它会被 toString() 序列化。
// readyTimeoutMs：等页面就绪的上限。离屏窗口是新开页面，需要 30 秒；借常驻列时页面早已就绪，8 秒足够。

import type { Rules, Usage } from './types'

export interface UsageStructured {
  /** 每周额度已用 % */
  weeklyPercent?: number
  /** 额外额度已用 % */
  extraPercent?: number
  /** 额外额度文案里的「剩余 xxx」 */
  extraText?: string
  /** 额外额度剩余（词元） */
  extraBalance?: number
  /** 额外额度总量（词元） */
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

  // 面板本来是不是开着的（用户自己开的就别替他关）
  const wasOpen = !!findTitle()
  const prevFocus = document.activeElement as HTMLElement | null
  if (invisible && !wasOpen) {
    // 读取期间把设置面板遮住：它确实渲染了，但用户看不见、也点不到
    if (!document.getElementById('muse-panel-usage-mask')) {
      const st = document.createElement('style')
      st.id = 'muse-panel-usage-mask'
      st.textContent =
        '[role="dialog"],[data-slot="dialog-content"]{opacity:0 !important;pointer-events:none !important}'
      ;(document.head || document.documentElement).appendChild(st)
    }
  }

  // ⌘, 打开设置（宽屏布局下设置一打开就是「通用」页，能直接看到「使用情况」）。
  // 注意：⌘, 只能开不能关，Esc 也关不掉，收尾必须点面板上的关闭按钮。
  // 页面刚加载时快捷键可能还没注册，所以隔 3 秒重试，最多 6 次。
  if (settleMs > 0) await sleep(settleMs)
  let title = findTitle()
  for (let i = 0; i < 6 && !title; i++) {
    if (!findTitle()) {
      const ev = new KeyboardEvent('keydown', { key: ',', code: 'Comma', metaKey: true, bubbles: true })
      document.dispatchEvent(ev)
    }
    title = await waitFor(findTitle, 3000)
  }
  if (!title) {
    if (invisible && !wasOpen) {
      const st = document.getElementById('muse-panel-usage-mask')
      if (st) st.remove()
    }
    return { error: '打不开设置' }
  }

  // 从进度条往上找 React fiber，直接读面板组件的 props（比解析文字准，还能拿到总额度）
  const readStructured = (): UsageStructured | undefined => {
    try {
      const leaf = document.querySelector(r.progressBar)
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

  const cleanup = (): void => {
    try {
      if (!wasOpen) {
        // 点面板自己的关闭按钮（⌘, 与 Esc 都关不掉）
        const dialogs = document.querySelectorAll('[role="dialog"],[data-slot="dialog-content"]')
        const dlg = dialogs.length ? dialogs[dialogs.length - 1] : null
        const btn = dlg
          ? Array.prototype.slice
              .call(dlg.querySelectorAll('button'))
              .find((b: Element) => /close|关闭/i.test((b.getAttribute('aria-label') || '') + (b.getAttribute('title') || '')))
          : null
        if (btn) (btn as HTMLElement).click()
      }
      const st = document.getElementById('muse-panel-usage-mask')
      if (st) st.remove()
      if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) prevFocus.focus()
    } catch {
      // 收尾失败不影响已经读到的数据
    }
  }

  try {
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
  } finally {
    cleanup()
  }
}

/**
 * 把读额度这段逻辑拼成一段自执行代码，交给 executeJavaScript / webFrame.executeJavaScript。
 * 注意必须跑在**页面主世界**：React 挂在 DOM 上的 __reactFiber$ 在隔离世界里看不到。
 */
export function usageScrapeScript(rules: Rules['usage'], opts: UsageReadOptions = {}): string {
  const merged: UsageReadOptions = { readyTimeoutMs: 30000, settleMs: 2500, invisible: false, ...opts }
  return `(${readUsageInPage.toString()})(${JSON.stringify(rules)}, ${JSON.stringify(merged)})`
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
