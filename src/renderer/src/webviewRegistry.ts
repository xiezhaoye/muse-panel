import type { AccountStatus, Rules } from '../../shared/types'

// accountId → webview 的唯一映射。所有跨账号操作都走这里。

export interface WebviewEl extends HTMLElement {
  send(channel: string, ...args: unknown[]): void
  loadURL(url: string): Promise<void>
  reload(): void
  getWebContentsId(): number
}

interface Entry {
  el: WebviewEl
  ready: boolean
  probe?: { token: number; finish: (s: AccountStatus | null) => void }
  status: AccountStatus | null
}

const entries = new Map<string, Entry>()
const waiters = new Map<string, (r: { ok: boolean; error?: string }) => void>()

const statusListeners = new Set<(id: string, s: AccountStatus) => void>()
let seq = 0

export const registry = {
  register(id: string, el: WebviewEl): void {
    entries.set(id, { el, ready: false, status: null })
  },
  unregister(id: string, el: WebviewEl): void {
    const e = entries.get(id)
    if (e?.el === el) {
      e.probe?.finish(null)
      entries.delete(id)
    }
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
    if (!e) return
    e.ready = ready
    if (!ready) {
      e.status = null
      e.probe?.finish(null)
    }
  },
  // 回收前向同一页面请求实时状态，导航、无响应或页面已替换时放弃回收。
  probe(id: string): Promise<AccountStatus | null> {
    const e = entries.get(id)
    if (!e?.ready || e.probe) return Promise.resolve(null)
    const token = ++seq
    return new Promise(resolve => {
      const timer = setTimeout(() => finish(null), 1500)
      const finish = (s: AccountStatus | null): void => {
        clearTimeout(timer)
        delete e.probe
        resolve(s)
      }
      e.probe = { token, finish }
      try { e.el.send('muse:probe', token) } catch { finish(null) }
    })
  },
  checked(id: string, el: WebviewEl, token: number, s: AccountStatus): void {
    const e = entries.get(id)
    if (e?.el === el && e.probe?.token === token) {
      this.setStatus(id, s)
      e.probe.finish(s)
    }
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
  resolveInjected(r: { id: string; ok: boolean; error?: string }): void {
    const w = waiters.get(r.id)
    if (w) {
      waiters.delete(r.id)
      w(r)
    }
  }
}
