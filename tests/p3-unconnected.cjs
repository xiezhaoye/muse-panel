// 未连接/不可用页回归：轻量通道关闭（none）时列内明确显示「尚未连接」+ 原因 + 加载按钮
// npm run build && node_modules/.bin/electron tests/p3-unconnected.cjs（隔离数据目录与模拟通道，不触真实账号）
const { app, BrowserWindow } = require('electron')
const { mkdtempSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')

const path = mkdtempSync(join(tmpdir(), 'muse-p3-nc-'))
process.env.MUSE_PANEL_USER_DATA = path
delete process.env.ELECTRON_RENDERER_URL

writeFileSync(
  join(path, 'config.json'),
  JSON.stringify({
    window: { width: 1200, height: 900, activeTabId: 't1' },
    tabs: [{ id: 't1', name: 'T1', accountIds: ['a0'] }],
    accounts: { a0: { id: 'a0', name: 'A0', viewMode: 'chat' } },
    rules: {
      usage: { intervalMin: 0 },
      lightChat: { enabled: true, channel: 'none' },
      perf: { memoryMode: 2, warmPoolSize: -1 }
    }
  })
)

require('../out/main/index.js')

app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0]
  const run = (js) => win.webContents.executeJavaScript(js)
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
  assert.ok(await waitFor(async () => (await run(`document.querySelectorAll('.chat-col').length`)) === 1, 12000), '聊天列未加载')
  await wait(400)
  const offline = await waitFor(async () => await run(`!!document.querySelector('.chat-col[data-account="a0"] .chat-placeholder.chat-offline')`), 5000)
  assert.ok(offline, '未连接时应显示未连接占位页')
  const info = await run(`(() => {
    const el = document.querySelector('.chat-col[data-account="a0"] .chat-placeholder.chat-offline')
    return { text: el?.innerText || '', hasBtn: !!el?.querySelector('.chat-loading-btn') }
  })()`)
  assert.ok(info.text.includes('尚未连接'), '应显示「尚未连接」')
  assert.ok(/未启用|轻量/.test(info.text), '应显示不可用原因')
  assert.equal(info.hasBtn, true, '应提供加载按钮')
  await run(`document.querySelector('.chat-col[data-account="a0"] .chat-loading-btn').click()`)
  await wait(300)
  assert.equal(await run(`!!document.querySelector('.chat-col[data-account="a0"] .chat-placeholder.chat-offline')`), true, '点击加载后仍保持明确的未连接状态')
  console.log('PASS')
  app.exit(0)
}).catch((e) => {
  console.error('FAIL', e)
  app.exit(1)
})
