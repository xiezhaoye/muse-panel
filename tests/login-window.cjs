// 登录窗口自动关闭回归：未登录 -> 自动打开登录窗口 -> 模拟登录成功（/api/auth/check 返回 viewer_id）-> 登录窗自动关闭返回面板
const { app, session, BrowserWindow } = require('electron')
const { mkdtempSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')

const path = mkdtempSync(join(tmpdir(), 'muse-login-'))
process.env.MUSE_PANEL_USER_DATA = path
delete process.env.ELECTRON_RENDERER_URL

let loggedIn = false
let checkCalls = 0
const loginUrlHits = []

app.whenReady().then(() => {
  const ses = session.fromPartition('persist:muse-a0')
  ses.protocol.handle('https', async (req) => {
    const u = new URL(req.url)
    if (u.pathname === '/api/auth/check') {
      checkCalls++
      return new Response(JSON.stringify(loggedIn ? { viewer_id: 'owner-a0', session_binding_id: 'bind-a0' } : { error: 'auth' }), {
        status: loggedIn ? 200 : 401,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (u.pathname === '/api/session') {
      return new Response(JSON.stringify({ error: 'not needed in login test' }), {
        status: 503,
        headers: { 'content-type': 'application/json' }
      })
    }
    loginUrlHits.push(u.pathname)
    return new Response('<!doctype html><meta charset="utf-8"><title>Fake Muse Login</title><h1>登录页</h1>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' }
    })
  })
})

writeFileSync(
  join(path, 'config.json'),
  JSON.stringify({
    window: { width: 1200, height: 900, activeTabId: 't1' },
    tabs: [{ id: 't1', name: 'T1', accountIds: ['a0'] }],
    accounts: { a0: { id: 'a0', name: 'A0', viewMode: 'chat' } },
    rules: {
      usage: { intervalMin: 0 },
      lightChat: { enabled: true, channel: 'lightweight' },
      perf: { memoryMode: 2, warmPoolSize: -1 }
    }
  })
)

require('../out/main/index.js')

app.whenReady().then(async () => {
  const waitFor = async (fn, ms = 8000, step = 100) => {
    const end = Date.now() + ms
    for (;;) {
      try {
        const v = await fn()
        if (v) return v
      } catch {}
      if (Date.now() > end) return null
      await wait(step)
    }
  }
  const mainWin = await waitFor(() => BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()), 12000)
  assert.ok(mainWin, '主窗口未创建')
  // 未登录会自动弹出登录窗口
  const loginWin = await waitFor(() => BrowserWindow.getAllWindows().find((w) => w !== mainWin && !w.isDestroyed()), 8000)
  assert.ok(loginWin, '未登录时应自动打开登录窗口')
  await waitFor(() => loginUrlHits.length > 0, 5000)
  assert.ok(loginUrlHits.includes('/'), '登录窗口应加载 Muse 首页')
  assert.ok((await waitFor(() => checkCalls > 0, 4000)), '登录窗口应轮询 /api/auth/check')
  // 模拟用户在登录窗完成登录
  loggedIn = true
  const closed = await waitFor(() => loginWin.isDestroyed() || !BrowserWindow.getAllWindows().includes(loginWin), 6000)
  assert.ok(closed, '登录成功后登录窗口应自动关闭')
  assert.equal(BrowserWindow.getAllWindows().includes(mainWin), true, '主窗口应保留')
  await wait(600) // 让面板的 retry 请求完成，避免退出竞态
  console.log('PASS')
  app.exit(0)
}).catch((e) => {
  console.error('FAIL', e)
  app.exit(1)
})
