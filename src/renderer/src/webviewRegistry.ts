import type { AccountStatus, Rules } from '../../shared/types'

// accountId → webview 的唯一映射。所有跨账号操作都走这里。

export interface WebviewEl extends HTMLElement {
  send(channel: string, ...args: unknown[]): void
  loadURL(url: string): Promise<void>
  reload(): void
  getWebContentsId(): number
  capturePage(): Promise<{
    isEmpty(): boolean
    resize(opts: { width?: number; height?: number; quality?: string }): { toDataURL(): string }
    toDataURL(): string
  }>
}

interface Entry {
  el: WebviewEl
  ready: boolean
  status: AccountStatus | null
}

const entries = new Map<string, Entry>()
const waiters = new Map<string, (r: { ok: boolean; error?: string }) => void>()
const usageWaiters = new Map<string, (r: UsageAnswer) => void>()

export interface UsageAnswer {
  raw?: string
  bars?: number[]
  error?: string
}
const statusListeners = new Set<(id: string, s: AccountStatus) => void>()
let seq = 0

export const registry = {
  register(id: string, el: WebviewEl): void {
    entries.set(id, { el, ready: false, status: null })
  },
  unregister(id: string, el: WebviewEl): void {
    if (entries.get(id)?.el === el) entries.delete(id)
  },
  get(id: string): Entry | undefined {
    return entries.get(id)
  },
  isReady(id: string): boolean {
    return !!entries.get(id)?.ready
  },
  ids(): string[] {
    return [...entries.keys()]
  },
  setReady(id: string, ready: boolean): void {
    const e = entries.get(id)
    if (e) e.ready = ready
  },
  setStatus(id: string, s: AccountStatus): void {
    const e = entries.get(id)
    if (!e) return
    e.status = s
    for (const l of statusListeners) l(id, s)
  },
  onStatus(fn: (id: string, s: AccountStatus) => void): () => void {
    statusListeners.add(fn)
    return () => statusListeners.delete(fn)
  },
  broadcast(channel: string, ...args: unknown[]): void {
    for (const e of entries.values()) if (e.ready) e.el.send(channel, ...args)
  },
  /** 往某账号输入框写入文本；send=true 时点发送。返回 webview 内的执行结果 */
  inject(id: string, text: string, send: boolean, append = false, timeoutMs = 25_000): Promise<{ ok: boolean; error?: string }> {
    const e = entries.get(id)
    if (!e || !e.ready) return Promise.resolve({ ok: false, error: '该账号页面未就绪' })
    const jobId = `j${Date.now()}-${++seq}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiters.delete(jobId)
        resolve({ ok: false, error: '注入超时' })
      }, timeoutMs)
      waiters.set(jobId, (r) => {
        clearTimeout(timer)
        resolve(r)
      })
      e.el.send('muse:inject', { id: jobId, text, send, append })
    })
  },
  /** 借这一列现成的页面读额度；页面没就绪时立刻失败，由调用方回落到离屏窗口 */
  readUsage(id: string, rules: Rules['usage'], timeoutMs = 40_000): Promise<UsageAnswer> {
    const e = entries.get(id)
    if (!e || !e.ready) return Promise.resolve({ error: '该账号页面未就绪' })
    const jobId = `u${Date.now()}-${++seq}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        usageWaiters.delete(jobId)
        resolve({ error: '读取超时' })
      }, timeoutMs)
      usageWaiters.set(jobId, (r) => {
        clearTimeout(timer)
        resolve(r)
      })
      e.el.send('muse:readUsage', { id: jobId, rules })
    })
  },
  resolveUsage(r: UsageAnswer & { id: string }): void {
    const w = usageWaiters.get(r.id)
    if (!w) return
    usageWaiters.delete(r.id)
    w({ raw: r.raw, bars: r.bars, error: r.error })
  },
  resolveInjected(r: { id: string; ok: boolean; error?: string }): void {
    const w = waiters.get(r.id)
    if (w) {
      waiters.delete(r.id)
      w(r)
    }
  }
}
