// 轻量登录态保活：定期对全部账号调用 /api/auth/check，让站点轮换 hatch_sess（30 天）与 hatch_gw（365 天）。
// 不发消息、不连网关、不开窗口；复用各账号 persist:muse-<id> 分区 Cookie（Chromium 自动保存响应 Set-Cookie）。
import { app, session } from 'electron'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { AppConfig } from '../shared/types'

const INTERVAL_MS = 6 * 3600_000
const FIRST_DELAY_MS = 15_000
const CONCURRENCY = 4
const TIMEOUT_MS = 10_000

let timer: ReturnType<typeof setInterval> | null = null
let firstTimer: ReturnType<typeof setTimeout> | null = null
let running = false

interface CheckResult {
  ok: boolean
  status: number
  rotated: string[]
}

async function checkAccount(accountId: string): Promise<CheckResult> {
  const ses = session.fromPartition(`persist:muse-${accountId}`)
  try {
    const res = await ses.fetch('https://muse.ai/api/auth/check', {
      method: 'POST',
      headers: { Origin: 'https://muse.ai', Referer: 'https://muse.ai/' },
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
    let text = ''
    try {
      text = await res.text()
    } catch {}
    let rotated: string[] = []
    try {
      rotated = res.headers.getSetCookie ? res.headers.getSetCookie().map((x) => String(x).split('=')[0] ?? '') : []
    } catch {}
    let viewer = ''
    try {
      const j = JSON.parse(text) as Record<string, unknown>
      viewer = typeof j.viewer_id === 'string' ? j.viewer_id : typeof j.viewerId === 'string' ? (j.viewerId as string) : ''
    } catch {}
    return { ok: res.status >= 200 && res.status < 300 && !!viewer, status: res.status, rotated }
  } catch {
    return { ok: false, status: 0, rotated: [] }
  }
}

function log(entry: Record<string, unknown>): void {
  try {
    const dir = app.getPath('logs')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'auth-keepalive.log'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 })
  } catch {}
}

async function runOnce(getConfig: () => AppConfig): Promise<void> {
  if (running) return
  running = true
  try {
    const cfg = getConfig()
    const entries = Object.entries(cfg.accounts)
    if (!entries.length) return
    let idx = 0
    let ok = 0
    let failed = 0
    const failures: Array<{ account: string; status: number }> = []
    const workers = Array.from({ length: Math.min(CONCURRENCY, entries.length) }, async () => {
      for (;;) {
        const i = idx++
        if (i >= entries.length) return
        const [id, acc] = entries[i]!
        const r = await checkAccount(id)
        if (r.ok) {
          ok++
        } else {
          failed++
          failures.push({ account: acc.name, status: r.status })
        }
      }
    })
    await Promise.all(workers)
    log({ event: 'run', total: entries.length, ok, failed, ...(failures.length ? { failures: failures.slice(0, 10) } : {}) })
  } finally {
    running = false
  }
}

export function startAuthKeepalive(getConfig: () => AppConfig): void {
  if (timer || firstTimer) return
  const tick = (): void => {
    void runOnce(getConfig).catch(() => {})
  }
  firstTimer = setTimeout(() => {
    firstTimer = null
    tick()
    timer = setInterval(tick, INTERVAL_MS)
  }, FIRST_DELAY_MS)
}

export function stopAuthKeepalive(): void {
  if (firstTimer) {
    clearTimeout(firstTimer)
    firstTimer = null
  }
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}
