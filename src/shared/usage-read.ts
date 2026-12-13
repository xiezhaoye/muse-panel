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

export interface UsageReadResult {
  /** 「使用情况」那一段的文字，交给 parseUsage 解析 */
  raw?: string
  /** 进度条的 aria-valuenow，第 1 个每周额度、第 2 个额外额度 */
  bars?: number[]
  error?: string
}

export async function readUsageInPage(
  r: Rules['usage'],
  readyTimeoutMs = 30000
): Promise<UsageReadResult> {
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

  // ⌘, 打开设置（宽屏布局下设置一打开就是「通用」页，能直接看到「使用情况」）。
  // 它是开关，只在没打开时才发；页面刚加载时快捷键可能还没注册，所以隔 3 秒重试，最多 6 次。
  await sleep(2500)
  let title = findTitle()
  for (let i = 0; i < 6 && !title; i++) {
    if (!findTitle()) {
      const ev = new KeyboardEvent('keydown', { key: ',', code: 'Comma', metaKey: true, bubbles: true })
      document.dispatchEvent(ev)
    }
    title = await waitFor(findTitle, 3000)
  }
  if (!title) return { error: '打不开设置' }

  // 标题出来了，但容器里的数据可能还在加载，最多等 15 秒
  const box: Element | null = findBox() ?? (await waitFor(findBox, 15000))
  if (!box) return { error: '用量数据未加载' }

  await sleep(300)
  const bars: number[] = []
  const nodes = box.querySelectorAll(r.progressBar)
  for (let i = 0; i < nodes.length; i++) {
    const v = nodes[i].getAttribute('aria-valuenow')
    if (v != null) bars.push(Number(v))
  }
  const el = box as HTMLElement
  const raw = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
  return { raw, bars }
}

/** 给离屏窗口的 executeJavaScript 用：把同一个函数拼成一段自执行代码 */
export function usageScrapeScript(rules: Rules['usage']): string {
  return `(${readUsageInPage.toString()})(${JSON.stringify(rules)}, 30000)`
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
