import { app, BrowserWindow, session } from 'electron'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { getConfig, updateConfig } from './config'
import { reconcileResetAnchor } from '../shared/types'
import { parseUsage, parseUsageSubscriptionAction, usageScrapeScript, type UsageStructured } from '../shared/usage-read'
import type { Usage } from '../shared/types'

// 额度在 muse.ai 的 设置 → 使用情况 里，没有可直接调用的接口（数据走加密长连接）。
//
// 三条路读同一份「使用情况」：
//   1. 账号页面已经在跑 → 渲染层让 preload 在常驻页面里读，零额外进程、亚秒级（不走这里）；
//   2. 冷路径默认 → 直接 POST 站点的 Next.js Server Action（只读「使用情况/订阅」），~1KB 响应、
//      不开窗口、几百毫秒（session.fetch 带分区 Cookie）；action id 变化导致失败时自动退回 3；
//   3. 接口不可用时的兜底 → 开同 partition 离屏窗口打开设置页，读完立刻销毁，并顺带捕获新 action id。
//
// 冷路径的所有请求进同一个队列，同一时间只跑 1 个（接口路径毫秒级，兜底窗口约 7 秒/峰值约 250MB）。

export type UsageJobState = 'queued' | 'running' | 'idle'
export interface RefreshResult {
  usage: Usage | null
  error: string | null
  ms: number
}

const queue: string[] = []
const pending = new Map<string, Promise<RefreshResult>>()
const resolvers = new Map<string, (r: RefreshResult) => void>()
let runningId: string | null = null
let onState: (id: string, state: UsageJobState) => void = () => {}

export function initUsageQueue(cb: (id: string, state: UsageJobState) => void): void {
  onState = cb
}

/** 当前队列状态（界面重载后用来恢复显示） */
export function usageQueueState(): Record<string, UsageJobState> {
  const s: Record<string, UsageJobState> = {}
  for (const id of queue) s[id] = 'queued'
  if (runningId) s[runningId] = 'running'
  return s
}

/** 加入队列；同一个账号已在队列或正在刷新时，直接复用那一次的结果 */
export function refreshUsage(accountId: string): Promise<RefreshResult> {
  const existing = pending.get(accountId)
  if (existing) return existing
  const p = new Promise<RefreshResult>((resolve) => resolvers.set(accountId, resolve))
  pending.set(accountId, p)
  queue.push(accountId)
  onState(accountId, 'queued')
  void pump()
  return p
}

async function pump(): Promise<void> {
  if (runningId) return
  const id = queue.shift()
  if (!id) return
  runningId = id
  onState(id, 'running')
  const r = await readOnce(id).catch((e) => ({ usage: null, error: friendly(String(e)), ms: 0 }))
  runningId = null
  pending.delete(id)
  resolvers.get(id)?.(r)
  resolvers.delete(id)
  onState(id, 'idle')
  void pump()
}

/** 额度读取日志（主进程两条路共用），调试时 tail ~/Library/Logs/Muse Panel/usage.log */
export function appendUsageLog(entry: Record<string, unknown>): void {
  log(entry)
}

function log(entry: Record<string, unknown>): void {
  try {
    const dir = app.getPath('logs')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'usage.log'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)
  } catch {}
}

/** 把一次读取结果写进配置并返回最新的 usage（两条路共用） */
export function saveUsage(
  accountId: string,
  raw: string | undefined,
  bars: number[] = [],
  structured?: UsageStructured
): Usage | null {
  const acc = getConfig().accounts[accountId]
  if (!acc) return null
  updateConfig((c) => {
    const a = c.accounts[accountId]
    if (!a) return
    if (raw || structured) {
      // 面板 props 读到的数值最准；缺的字段用文字解析兜底
      const parsed = raw ? parseUsage(raw, bars) : { weeklyPercent: null, extraPercent: null, resetText: null, extraText: null }
      a.usage = {
        ...parsed,
        weeklyPercent: structured?.weeklyPercent ?? parsed.weeklyPercent,
        extraPercent: structured?.extraPercent ?? parsed.extraPercent,
        resetText: (structured?.resetText ?? parsed.resetText)?.replace(/\u00a0/g, ' ') ?? null,
        extraText: (structured?.extraText ?? parsed.extraText)?.replace(/\u00a0/g, ' ') ?? null,
        extraBalance: structured?.extraBalance ?? null,
        extraTotal: structured?.extraTotal ?? null,
        raw: raw ?? null,
        updatedAt: Date.now(),
        error: null
      }
    } else {
      a.usage = { ...a.usage, error: friendly('读取失败') } // 失败不覆盖旧值
    }
  })
  // 用页面抓到的重置日期校准手填的 resetDate（页面为准，时刻仍用用户设的）
  const fresh = getConfig().accounts[accountId]
  const pageDate = fresh?.usage.resetText ?? null
  const anchor = reconcileResetAnchor(fresh?.resetDate, fresh?.resetTime, pageDate)
  if (anchor) {
    const before = fresh?.resetDate
    updateConfig((c) => {
      const a = c.accounts[accountId]
      if (a) a.resetDate = anchor
    })
    log({ account: fresh?.name, resetAlign: { from: before, to: anchor, page: pageDate } })
  }
  return getConfig().accounts[accountId]?.usage ?? null
}

/** 把底层错误转成简短的中文说明（完整错误写进日志） */
function friendly(err: string): string {
  const net = err.match(/ERR_[A-Z_]+/)
  if (net) return '网络错误'
  if (/超时/.test(err)) return '超时'
  return err.length > 20 ? `${err.slice(0, 20)}…` : err
}

async function readOnce(accountId: string): Promise<RefreshResult> {
  const t0 = Date.now()
  let r = await readAttempt(accountId)
  // 网络瞬断（如代理抖动）自动重试一次
  if (r.error && /ERR_[A-Z_]+/.test(r.error)) {
    log({ account: getConfig().accounts[accountId]?.name, retry: true, error: r.error })
    await new Promise((res) => setTimeout(res, 2000))
    r = await readAttempt(accountId)
  }
  const usage = saveUsage(accountId, r.raw, r.bars, r.structured)
  const ms = Date.now() - t0
  const ok = !!(r.raw || r.structured)
  log({ account: getConfig().accounts[accountId]?.name, ok, error: ok ? null : (r.error ?? null), ms, via: r.via ?? 'offscreen' })
  return { usage, error: ok ? null : friendly(r.error ?? '未知错误'), ms }
}

// 站点「使用情况/订阅」的 Next.js Server Action id（随站点发布变化；兜底页面读取成功时会自动更新）
let usageAction: { action: string; deployment?: string } = { action: '40b8543b16fd341fb0eabb78dda06647b09e0e8472' }

async function readActionAttempt(accountId: string): Promise<{ raw?: string; structured?: UsageStructured; error?: string; via?: 'api' }> {
  const ses = session.fromPartition(`persist:muse-${accountId}`)
  try {
    const res = await ses.fetch('https://muse.ai/', {
      method: 'POST',
      headers: {
        'Next-Action': usageAction.action,
        'Content-Type': 'text/plain;charset=UTF-8',
        Accept: 'text/x-component',
        Origin: 'https://muse.ai',
        Referer: 'https://muse.ai/'
      },
      body: '[{"includeAgreement":true}]',
      cache: 'no-store',
      signal: AbortSignal.timeout(4000)
    })
    const text = await res.text()
    if (res.status < 200 || res.status >= 300) return { error: `HTTP ${res.status}` }
    const parsed = parseUsageSubscriptionAction(text)
    if (!parsed) return { error: '响应解析失败' }
    return { ...parsed, via: 'api' }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

async function readAttempt(accountId: string): Promise<{ raw?: string; bars?: number[]; structured?: UsageStructured; error?: string; via?: 'api' | 'offscreen' }> {
  const cfg = getConfig()
  if (!cfg.accounts[accountId]) return { error: '账号不存在' }
  const viaApi = await readActionAttempt(accountId)
  if (viaApi.structured || viaApi.raw) return viaApi
  appendUsageLog({ account: cfg.accounts[accountId]?.name, via: 'api-failed', error: String(viaApi.error ?? '未知错误').slice(0, 160) })
  return readPageAttempt(accountId, cfg)
}

async function readPageAttempt(
  accountId: string,
  cfg: ReturnType<typeof getConfig>
): Promise<{ raw?: string; bars?: number[]; structured?: UsageStructured; error?: string; via?: 'offscreen' }> {
  // 离屏渲染 + 每秒 1 帧：页面照常渲染（设置弹窗需要渲染才会打开），但只在内存里画、不走 GPU 合成
  const w = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: {
      offscreen: true,
      partition: `persist:muse-${accountId}`,
      backgroundThrottling: false,
      sandbox: true,
      spellcheck: false
    }
  })
  // 兜底页面读取时顺带捕获站点当前的 Next-Action（若站点重新发布，下次即可回到轻量接口）
  const ses = session.fromPartition(`persist:muse-${accountId}`)
  const actionPending = new Map<number, boolean>()
  const onReq = (details: Electron.OnBeforeRequestListenerDetails, cb: (r: Electron.BeforeRequestResponse) => void): void => {
    try {
      if (details.url === 'https://muse.ai/' && details.method === 'POST') {
        const body = details.uploadData?.map((x) => (x.bytes ? Buffer.from(x.bytes).toString('utf8') : '')).join('') ?? ''
        if (body.includes('includeAgreement')) actionPending.set(details.id, true)
      }
    } catch {}
    cb({})
  }
  const onHdr = (details: Electron.OnBeforeSendHeadersListenerDetails, cb: (r: Electron.BeforeSendResponse) => void): void => {
    try {
      if (actionPending.delete(details.id)) {
        let action = ''
        let deployment = ''
        for (const [k, v] of Object.entries(details.requestHeaders ?? {})) {
          const lk = String(k).toLowerCase()
          if (lk === 'next-action') action = String(v)
          else if (lk === 'x-deployment-id') deployment = String(v)
        }
        if (action && action !== usageAction.action) {
          usageAction = { action, ...(deployment ? { deployment } : {}) }
          appendUsageLog({ via: 'action-updated', action: action.slice(0, 12), deployment })
        }
      }
    } catch {}
    cb({})
  }
  ses.webRequest.onBeforeRequest({ urls: ['https://muse.ai/*'] }, onReq)
  ses.webRequest.onBeforeSendHeaders({ urls: ['https://muse.ai/*'] }, onHdr)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    w.webContents.setFrameRate(1)
    w.webContents.setAudioMuted(true)
    // 导航卡住也必须释放窗口，不能阻塞后续账号。
    const r = await Promise.race([
      w.loadURL(cfg.homeUrl).then(() => w.webContents.executeJavaScript(usageScrapeScript(cfg.rules.usage))),
      new Promise<{ error: string }>((res) => {
        timer = setTimeout(() => res({ error: '超时' }), 20000)
      })
    ])
    return { ...r, via: 'offscreen' }
  } catch (e) {
    return { error: String(e), via: 'offscreen' }
  } finally {
    clearTimeout(timer)
    if (!w.isDestroyed()) w.destroy()
    try {
      ses.webRequest.onBeforeRequest(null)
      ses.webRequest.onBeforeSendHeaders(null)
    } catch {}
  }
}
