// 隔离数据目录下的内存采样（模拟通道 / 最小 mock 页面），不含真实账号与真实网页。
// 用法：SCENARIO=S0|S4|S8|S4MIX SETTLE_MS=5000 DURATION_MS=15000 node_modules/.bin/electron tests/memory-sim.cjs
const { app, BrowserWindow, webContents } = require('electron')
const { mkdtempSync, writeFileSync, readFileSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { spawnSync } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')

const SCENARIO = process.env.SCENARIO || 'S4'
const SETTLE_MS = Number(process.env.SETTLE_MS || 5000)
const DURATION_MS = Number(process.env.DURATION_MS || 15000)
const SAMPLE_MS = 1000
const TAIL_MS = Number(process.env.TAIL_MS || 0)

const path = mkdtempSync(join(tmpdir(), 'muse-mem-'))
process.env.MUSE_PANEL_USER_DATA = path
delete process.env.ELECTRON_RENDERER_URL

const mkAcc = (id, viewMode) => ({ id, name: id.toUpperCase(), ...(viewMode ? { viewMode } : {}) })
let accounts = {}
let tabs = [{ id: 't1', name: 'T1', accountIds: [] }]
let activeTabId = 't1'
let expectWebviews = 0
let expectChatCols = 0

if (SCENARIO === 'S0') {
  accounts = {}
  tabs = [{ id: 't1', name: 'T1', accountIds: [] }]
} else if (SCENARIO === 'S1') {
  accounts = { a0: mkAcc('a0', 'chat') }
  tabs = [{ id: 't1', name: 'T1', accountIds: ['a0'] }]
  expectChatCols = 1
} else if (SCENARIO === 'S4') {
  accounts = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`a${i}`, mkAcc(`a${i}`, 'chat')]))
  tabs = [{ id: 't1', name: 'T1', accountIds: ['a0', 'a1', 'a2', 'a3'] }]
  expectChatCols = 4
} else if (SCENARIO === 'S8') {
  accounts = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`a${i}`, mkAcc(`a${i}`, 'chat')]))
  tabs = [
    { id: 't1', name: 'T1', accountIds: ['a0', 'a1', 'a2', 'a3'] },
    { id: 't2', name: 'T2', accountIds: ['a4', 'a5', 'a6', 'a7'] }
  ]
  expectChatCols = 4
} else if (SCENARIO === 'S4MIX') {
  accounts = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`a${i}`, mkAcc(`a${i}`, i === 3 ? undefined : 'chat')]))
  tabs = [{ id: 't1', name: 'T1', accountIds: ['a0', 'a1', 'a2', 'a3'] }]
  expectChatCols = 3
  expectWebviews = 1
} else throw new Error('unknown SCENARIO ' + SCENARIO)

writeFileSync(
  join(path, 'config.json'),
  JSON.stringify({
    window: { width: 2202, height: 1266, activeTabId },
    tabs,
    accounts,
    rules: {
      usage: { intervalMin: 0 },
      lightChat: { enabled: true, channel: 'simulated' },
      perf: { memoryMode: 2, warmPoolSize: -1 }
    }
  })
)

if (SCENARIO === 'S4MIX') {
  app.on('session-created', (ses) => {
    ses.protocol.handle('https', () =>
      new Response('<meta charset="utf-8"><title>mock</title><div style="padding:20px">mock muse page</div>', {
        headers: { 'Content-Type': 'text/html' }
      })
    )
  })
}

const t0 = Date.now()
const samples = []
function descendants(rootPid) {
  const out = spawnSync('ps', ['-axww', '-o', 'pid=,ppid=,rss=,%cpu=,command='], { encoding: 'utf8' }).stdout || ''
  const rows = out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = /^(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/.exec(l)
      return m ? { pid: Number(m[1]), ppid: Number(m[2]), rssKb: Number(m[3]), cpu: Number(m[4]), command: m[5] } : null
    })
    .filter((r) => r && !r.command.startsWith('ps '))
  const set = new Set([rootPid])
  let changed = true
  while (changed) {
    changed = false
    for (const r of rows) {
      if (!set.has(r.pid) && set.has(r.ppid)) {
        set.add(r.pid)
        changed = true
      }
    }
  }
  return rows.filter((r) => set.has(r.pid))
}
function windowState() {
  try {
    const ws = BrowserWindow.getAllWindows()
    const w = ws[0]
    if (!w || w.isDestroyed()) return null
    const bounds = w.getBounds()
    const wc = w.webContents
    return {
      pid: wc ? wc.getOSProcessId() : null,
      visible: w.isVisible(),
      minimized: w.isMinimized(),
      focused: w.isFocused(),
      bounds,
      devicePixelRatio: wc ? wc.getZoomFactor() * (require('electron').screen?.getPrimaryDisplay?.().scaleFactor ?? 1) : null
    }
  } catch {
    return null
  }
}

function measure() {
  // 每次采样动态按本实例根 PID 发现全部子进程（含新起/退出的 helper）
  const procs = descendants(process.pid)
  const rssMiB = procs.reduce((a, p) => a + p.rssKb, 0) / 1024
  const cpu = procs.reduce((a, p) => a + p.cpu, 0)
  let footprintMiB = null
  let footprintStatus = 'unavailable'
  let footprintError = null
  let procsOut = procs.map((p) => ({
    pid: p.pid,
    ppid: p.ppid,
    rssMiB: +(p.rssKb / 1024).toFixed(1),
    cpu: +p.cpu.toFixed(1),
    footprintMiB: null
  }))
  try {
    const fpFile = join(path, `fp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
    const r = spawnSync('footprint', ['-j', fpFile, ...procs.map((p) => String(p.pid))], { encoding: 'utf8' })
    if (r.status === 0 && r.stdout !== undefined) {
      const d = JSON.parse(readFileSync(fpFile, 'utf8'))
      const byPid = new Map((d.processes || []).map((p) => [Number(p.pid), Number(p.footprint) || 0]))
      let known = 0
      procsOut = procsOut.map((p) => {
        const bytes = byPid.get(p.pid)
        if (bytes == null) return p
        known++
        return { ...p, footprintMiB: +(bytes / (1024 * 1024)).toFixed(1) }
      })
      if (known === procsOut.length && procsOut.length > 0) {
        const totalBytes = procsOut.reduce((a, p) => a + (p.footprintMiB || 0) * 1024 * 1024, 0)
        footprintMiB = totalBytes / (1024 * 1024)
        footprintStatus = 'ok'
      } else if (known > 0) {
        footprintStatus = 'partial'
        footprintError = 'footprint 未覆盖全部进程（见 processes 中 null）'
      } else {
        footprintError = 'footprint 未返回任何进程数据'
      }
    } else {
      footprintError = (r.stderr || '').trim().slice(0, 120) || `footprint exit ${r.status}`
    }
    try { rmSync(fpFile) } catch {}
  } catch (e) {
    footprintError = String(e?.message || e).slice(0, 120)
  }
  return {
    t: Date.now() - t0,
    rssMiB: +rssMiB.toFixed(1),
    footprintMiB: footprintStatus === 'ok' ? +footprintMiB.toFixed(1) : null,
    footprintStatus,
    ...(footprintError ? { footprintError } : {}),
    cpu: +cpu.toFixed(1),
    procs: procs.length,
    processes: procsOut,
    window: windowState()
  }
}
const sampler = setInterval(() => { try { samples.push(measure()) } catch {} }, SAMPLE_MS)
setTimeout(() => { console.log('MEM HARD TIMEOUT'); app.exit(3) }, SETTLE_MS + DURATION_MS + TAIL_MS + 60000)

require('../out/main/index.js')

app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0]
  const run = (js) => win.webContents.executeJavaScript(js)
  // 启动期也持续采样
  await wait(1200)
  // 发起一条模拟消息，确认流式/发送路径也纳入采样
  if (expectChatCols > 0) {
    const ok = await run(`(() => {
      const el = Array.from(document.querySelectorAll('.chat-col')).find(e => e.offsetParent !== null)?.querySelector('.chat-input') || document.querySelector('.chat-col .chat-input')
      if (!el) return false
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      set.call(el, '内存采样模拟消息')
      el.dispatchEvent(new Event('input', { bubbles: true }))
      const btn = el.closest('.chat-col').querySelector('.chat-send')
      if (btn) btn.click()
      return true
    })()`)
    assert.equal(ok, true, '找不到聊天输入框')
  }
  if (SCENARIO === 'S8') {
    for (let i = 0; i < 10; i++) {
      await run(`document.querySelectorAll('.tab')[${i % 2}].click()`)
      await wait(250)
    }
  }
  await wait(SETTLE_MS)
  const stableStart = Date.now()
  let switchIdx = 0
  let nextSwitch = Date.now() + 1000
  while (Date.now() - stableStart < DURATION_MS) {
    if (SCENARIO === 'S8' && Date.now() >= nextSwitch) {
      await run(`document.querySelectorAll('.tab')[${switchIdx++ % 2}].click()`)
      nextSwitch = Date.now() + 1000
    }
    await wait(200)
  }
  if (TAIL_MS > 0) await wait(TAIL_MS)
  clearInterval(sampler)
  const views = webContents.getAllWebContents().filter((w) => w.getType() === 'webview').length
  const cols = await run("Array.from(document.querySelectorAll('.chat-col')).filter(e => e.offsetParent !== null).length")
  if (expectWebviews >= 0) assert.equal(views, expectWebviews, `webview 数量不符: ${views} vs ${expectWebviews}`)
  if (expectChatCols >= 0) assert.equal(cols, expectChatCols, `聊天列数量不符: ${cols} vs ${expectChatCols}`)
  const settled = samples.filter((s) => s.t >= (SETTLE_MS + 1200))
  const val = (list, key) => list.map((s) => s[key]).filter((x) => typeof x === 'number').sort((a, b) => a - b)
  const median = (arr) => (arr.length ? arr[Math.floor(arr.length / 2)] : null)
  const fpAll = val(samples, 'footprintMiB')
  const fpStable = val(settled, 'footprintMiB')
  const rssStable = val(settled, 'rssMiB')
  const cpuStable = val(settled, 'cpu')
  const last = samples.at(-1)
  const chatStats = await run(`window.panel.metrics().then(m => ({ visibleChatColumns: m.visibleChatColumns, onlineChatColumns: m.onlineChatColumns, activeSubscriptions: m.activeSubscriptions, processCount: m.processCount, totalMemKB: m.totalMemKB, totalMemMB: m.totalMemMB }))`)
  const result = {
    scenario: SCENARIO,
    note: SCENARIO === 'S4MIX' ? '3 轻量模拟 + 1 最小 mock 网页（非真实 muse 页面）' : '模拟通道，无真实账号/网页',
    settleMs: SETTLE_MS,
    durationMs: DURATION_MS,
    tailMs: TAIL_MS,
    samples: samples.length,
    startupPeakFootprintMiB: fpAll.length ? Math.max(...fpAll) : null,
    stableFootprintMedianMiB: median(fpStable),
    stableFootprintPeakMiB: fpStable.length ? Math.max(...fpStable) : null,
    stableRssMedianMiB: median(rssStable),
    stableRssPeakMiB: rssStable.length ? Math.max(...rssStable) : null,
    idleCpuMedianPct: median(cpuStable),
    footprintStatuses: [...new Set(samples.map((s) => s.footprintStatus))],
    last,
    webviews: views,
    chatColumns: cols,
    chatStats,
    perProcess: last?.processes ?? [],
    window: last?.window ?? null
  }
  console.log('MEMRESULT ' + JSON.stringify(result))
  app.exit(0)
}).catch((e) => { console.error('MEMERR', e); app.exit(2) })
