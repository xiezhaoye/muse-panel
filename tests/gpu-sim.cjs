// GPU / 内存足迹分项对照（仅模拟通道 + 隔离数据目录；不联网、不含真实账号）
// 用法示例：
//   STATE=closed WIDTH=2202 HEIGHT=1266 DURATION_MS=15000 node_modules/.bin/electron tests/gpu-sim.cjs
//   STATE=open   WIDTH=2202 HEIGHT=1266 DURATION_MS=15000 node_modules/.bin/electron tests/gpu-sim.cjs
//   STATE=toggle WAIT60=1 ...            # 连续开关设置 5 次，观察关闭后 10s/60s
//   STATE=flow   ...                     # 四列模拟流式发送/滚动
//   STATE=min    ...                     # 最小化后恢复
const { app, BrowserWindow, screen } = require('electron')
const { mkdtempSync, writeFileSync, readFileSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { spawnSync } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')

const STATE = process.env.STATE || 'closed'
const WIDTH = Number(process.env.WIDTH || 2202)
const HEIGHT = Number(process.env.HEIGHT || 1266)
const DURATION_MS = Number(process.env.DURATION_MS || 15000)
const SETTLE_MS = Number(process.env.SETTLE_MS || 2000)
const SAMPLE_MS = Number(process.env.SAMPLE_MS || 500)
const WAIT60 = process.env.WAIT60 === '1'

const path = mkdtempSync(join(tmpdir(), 'muse-gpu-'))
process.env.MUSE_PANEL_USER_DATA = path
delete process.env.ELECTRON_RENDERER_URL

const N = Math.max(0, Number(process.env.N || 4))
const ids = Array.from({ length: N }, (_, i) => 'a' + i)
writeFileSync(join(path, 'config.json'), JSON.stringify({
  window: { width: WIDTH, height: HEIGHT, activeTabId: 't1' },
  tabs: [{ id: 't1', name: 'T1', accountIds: ids }],
  accounts: Object.fromEntries(ids.map((id) => [id, { id, name: id.toUpperCase(), viewMode: 'chat' }])),
  rules: { usage: { intervalMin: 0 }, lightChat: { enabled: true, channel: 'simulated' }, perf: { memoryMode: 2, warmPoolSize: -1 } }
}))

function descendants(rootPid) {
  const out = spawnSync('ps', ['-axww', '-o', 'pid=,ppid=,rss=,%cpu=,command='], { encoding: 'utf8' }).stdout || ''
  const rows = out.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = /^(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/.exec(l)
    return m ? { pid: Number(m[1]), ppid: Number(m[2]), rssKb: Number(m[3]), cpu: Number(m[4]), command: m[5] } : null
  }).filter(Boolean)
  const set = new Set([rootPid])
  let changed = true
  while (changed) {
    changed = false
    for (const r of rows) {
      if (r.command.startsWith('ps ')) continue
      if (!set.has(r.pid) && set.has(r.ppid)) { set.add(r.pid); changed = true }
    }
  }
  return rows.filter((r) => set.has(r.pid) && !r.command.startsWith('ps '))
}

function kindOf(command) {
  if (/--type=gpu-process/.test(command)) return 'GPU'
  if (/--type=renderer/.test(command)) return 'Renderer'
  if (/--type=utility/.test(command)) return 'Utility'
  if (/\sHelper(?:\.app)?\s/.test(command)) return 'Helper'
  return 'Main'
}

function windowInfo(win) {
  try {
    if (!win || win.isDestroyed()) return null
    const b = win.getBounds()
    const d = screen.getDisplayMatching(b)
    const content = win.getContentSize()
    return {
      bounds: b,
      contentSize: { width: content[0], height: content[1] },
      visible: win.isVisible(),
      minimized: win.isMinimized(),
      focused: win.isFocused(),
      scaleFactor: d?.scaleFactor ?? null,
      devicePixelRatio: win.webContents?.getZoomFactor?.() ? (win.webContents.getZoomFactor() * (d?.scaleFactor ?? 1)) : null
    }
  } catch { return null }
}

const t0 = Date.now()
function capture(label, win) {
  const procs = descendants(process.pid)
  const fpFile = join(path, `fp-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  let fpStatus = 'unavailable'
  let fpRows = procs.map((p) => ({ pid: p.pid, kind: kindOf(p.command), command: p.command.slice(0, 180), rssMiB: +(p.rssKb / 1024).toFixed(1), cpu: +p.cpu.toFixed(1), footprintMiB: null }))
  try {
    const r = spawnSync('footprint', ['-j', fpFile, ...procs.map((p) => String(p.pid))], { encoding: 'utf8' })
    if (r.status === 0) {
      const d = JSON.parse(readFileSync(fpFile, 'utf8'))
      const byPid = new Map((d.processes || []).map((p) => [Number(p.pid), Number(p.footprint) || 0]))
      let known = 0
      fpRows = fpRows.map((row) => {
        const bytes = byPid.get(row.pid)
        if (bytes == null) return row
        known++
        return { ...row, footprintMiB: +(bytes / (1024 * 1024)).toFixed(1) }
      })
      fpStatus = known === fpRows.length && known > 0 ? 'ok' : known > 0 ? 'partial' : 'unavailable'
    }
  } catch {}
  try { rmSync(fpFile) } catch {}
  const totalFp = fpRows.every((p) => typeof p.footprintMiB === 'number') ? fpRows.reduce((a, p) => a + p.footprintMiB, 0) : null
  const gpuFp = fpRows.filter((p) => p.kind === 'GPU').map((p) => p.footprintMiB).filter((x) => typeof x === 'number')
  return {
    t: Date.now() - t0,
    label,
    footprintStatus: fpStatus,
    totalFootprintMiB: totalFp == null ? null : +totalFp.toFixed(1),
    gpuFootprintMiB: gpuFp.length ? +Math.max(...gpuFp).toFixed(1) : null,
    totalRssMiB: +fpRows.reduce((a, p) => a + p.rssMiB, 0).toFixed(1),
    totalCpu: +fpRows.reduce((a, p) => a + p.cpu, 0).toFixed(1),
    processCount: fpRows.length,
    processes: fpRows,
    window: windowInfo(win)
  }
}

const samples = []
const take = (label, win) => { try { samples.push(capture(label, win)) } catch {} }

require('../out/main/index.js')

setTimeout(() => { console.log('GPU HARD TIMEOUT'); app.exit(3) }, 180000)

app.whenReady().then(async () => {
  const win = await new Promise((resolve) => {
    const check = () => {
      const w = BrowserWindow.getAllWindows()[0]
      if (w) return resolve(w)
      setTimeout(check, 50)
    }
    check()
  })
  const run = (js) => win.webContents.executeJavaScript(js)
  const waitFor = async (fn, ms = 10000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      try { if (await fn()) return true } catch {}
      await wait(100)
    }
    return false
  }
  if (N > 0) await waitFor(async () => (await run("document.querySelectorAll('.chat-col .chat-msg').length")) >= N, 15000)
  await wait(SETTLE_MS)
  const visibleCols = await run("Array.from(document.querySelectorAll('.chat-col')).filter(e => e.offsetParent !== null).length")
  const openSettings = async () => {
    await run("document.querySelector('.collapse-btn[title=\"设置\"]').click()")
    await waitFor(async () => await run("!!document.querySelector('.set-mask')"), 3000)
  }
  const closeSettings = async () => {
    await run("document.querySelector('.set-close')?.click()")
    await waitFor(async () => await run("!document.querySelector('.set-mask')"), 3000)
  }
  let activeTimer = null
  const begin = (label) => {
    stop()
    take(label, win)
    activeTimer = setInterval(() => take(label, win), SAMPLE_MS)
  }
  const stop = () => { if (activeTimer) { clearInterval(activeTimer); activeTimer = null } }

  if (STATE === 'closed') {
    begin('closed')
    await wait(DURATION_MS)
  } else if (STATE === 'open') {
    await openSettings()
    await wait(300)
    begin('open')
    await wait(DURATION_MS)
  } else if (STATE === 'toggle') {
    for (let i = 0; i < 5; i++) {
      await openSettings()
      await wait(500)
      if (i === 2) take('open-cycle3', win)
      await closeSettings()
      await wait(500)
    }
    await wait(1000)
    begin('after-close-10s')
    await wait(10000)
    stop()
    take('after-close-10s-end', win)
    if (WAIT60) {
      begin('after-close-60s')
      await wait(50000)
      stop()
      take('after-close-60s-end', win)
    }
  } else if (STATE === 'flow') {
    begin('flow')
    const flowStart = Date.now()
    let seq = 0
    while (Date.now() - flowStart < DURATION_MS) {
      for (const id of ids) {
        await run(`(() => {
          const root = document.querySelector('.chat-col[data-account="${id}"]')
          const el = root?.querySelector('.chat-input')
          if (!el) return false
          const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
          set.call(el, '流式滚动采样 ${seq} ' + '内容'.repeat(40))
          el.dispatchEvent(new Event('input', { bubbles: true }))
          root.querySelector('.chat-send')?.click()
          return true
        })()`)
      }
      seq++
      await wait(1200)
    }
  } else if (STATE === 'image') {
    await run(`(async () => {
      const c = document.createElement('canvas'); c.width = 1024; c.height = 1024
      const ctx = c.getContext('2d')
      const g = ctx.createLinearGradient(0, 0, 1024, 1024); g.addColorStop(0, '#4b7df0'); g.addColorStop(1, '#e0773b')
      ctx.fillStyle = g; ctx.fillRect(0, 0, 1024, 1024)
      for (let i = 0; i < 80; i++) {
        ctx.fillStyle = 'rgba(255,255,255,' + (0.05 + (i % 7) * 0.03) + ')'
        ctx.beginPath(); ctx.arc((i * 137) % 1024, (i * 251) % 1024, 30 + (i % 50), 0, Math.PI * 2); ctx.fill()
      }
      const url = c.toDataURL('image/png')
      for (const list of document.querySelectorAll('.chat-col .chat-list')) {
        const row = document.createElement('div'); row.className = 'chat-row assistant'
        const img = new Image(); img.src = url; img.style.width = '320px'; img.style.height = '320px'; img.style.borderRadius = '8px'
        row.appendChild(img); list.appendChild(row)
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      return true
    })()`)
    await wait(1200)
    begin('image')
    await wait(DURATION_MS)
  } else if (STATE === 'min') {
    begin('before-min')
    await wait(1000)
    win.minimize()
    await wait(500)
    take('minimized', win)
    await wait(2000)
    win.restore()
    await wait(1000)
    stop()
    begin('restored')
    await wait(DURATION_MS)
  } else {
    throw new Error('unknown STATE ' + STATE)
  }
  stop()
  take('final', win)
  const fpComplete = samples.filter((s) => s.footprintStatus === 'ok' && typeof s.totalFootprintMiB === 'number')
  const med = (arr) => { if (!arr.length) return null; const a = [...arr].sort((x, y) => x - y); return a[Math.floor(a.length / 2)] }
  const summarize = (label) => {
    const rows = samples.filter((s) => s.label === label)
    const complete = rows.filter((s) => s.footprintStatus === 'ok')
    const gpu = complete.map((s) => s.gpuFootprintMiB).filter((x) => typeof x === 'number')
    const total = complete.map((s) => s.totalFootprintMiB).filter((x) => typeof x === 'number')
    return {
      label,
      n: rows.length,
      footprintStatuses: [...new Set(rows.map((s) => s.footprintStatus))],
      totalFootprintMedianMiB: med(total),
      totalFootprintPeakMiB: total.length ? Math.max(...total) : null,
      totalFootprintEndMiB: total.length ? total.at(-1) : null,
      gpuFootprintMedianMiB: med(gpu),
      gpuFootprintPeakMiB: gpu.length ? Math.max(...gpu) : null,
      gpuFootprintEndMiB: gpu.length ? gpu.at(-1) : null
    }
  }
  const labels = [...new Set(samples.map((s) => s.label))]
  const result = {
    state: STATE,
    requested: { width: WIDTH, height: HEIGHT },
    actual: samples.at(-1)?.window ?? null,
    visibleColumns: visibleCols,
    sampleMs: SAMPLE_MS,
    phases: labels.map(summarize),
    finalProcesses: samples.at(-1)?.processes ?? [],
    chatStats: await run(`window.panel.metrics().then(m => ({ chatPerf: m.chatPerf, totalMemMB: m.totalMemMB, processCount: m.processCount }))`).catch(() => null),
    samples: samples.map((s) => ({ ...s, processes: undefined }))
  }
  console.log('GPURESULT ' + JSON.stringify(result))
  app.exit(0)
}).catch((e) => { console.error('GPUERR', e); app.exit(1) })
