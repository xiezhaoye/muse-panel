// npm run build && node_modules/.bin/electron tests/pages.cjs
// 固定轻量聊天模式：任何账号/分组都不再创建账号网页 WebView（隔离数据目录 + 模拟通道）
const { app, BrowserWindow, webContents } = require('electron')
const { mkdtempSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')
const path = mkdtempSync(join(tmpdir(), 'muse-pages-'))
process.env.MUSE_PANEL_USER_DATA = path
delete process.env.ELECTRON_RENDERER_URL
const ids = Array.from({ length: 8 }, (_, i) => 'a' + i)
writeFileSync(join(path, 'config.json'), JSON.stringify({
  window: { width: 1400, height: 900, activeTabId: 'one' },
  tabs: [{ id: 'one', name: 'One', accountIds: ids.slice(0, 6) }, { id: 'two', name: 'Two', accountIds: ids.slice(6) }],
  accounts: Object.fromEntries(ids.map(id => [id, { id, name: id }])),
  rules: { usage: { intervalMin: 0 }, lightChat: { enabled: true, channel: 'simulated' }, perf: { memoryMode: 0, warmPoolSize: -1 } }
}))
app.on('session-created', (ses) => {
  ses.protocol.handle('https', () => new Response('<meta charset="utf-8">', { headers: { 'Content-Type': 'text/html' } }))
})
require('../out/main/index.js')
app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0]
  const run = (js) => win.webContents.executeJavaScript(js)
  const state = () => run(`({
    webviews: document.querySelectorAll('webview').length,
    chatCols: Array.from(document.querySelectorAll('.chat-col')).filter(e => e.offsetParent !== null).length
  })`)
  const waitFor = async (fn, ms = 15000) => {
    const end = Date.now() + ms
    for (;;) {
      const v = await fn()
      if (v) return v
      if (Date.now() > end) throw new Error('timeout')
      await wait(200)
    }
  }
  assert.ok(await waitFor(async () => (await state()).chatCols === 6), '第一组 6 列轻量聊天')
  assert.equal((await state()).webviews, 0, '不得创建账号网页')
  await run("document.querySelectorAll('.tab')[1].click()")
  assert.ok(await waitFor(async () => (await state()).chatCols === 2), '第二组 2 列轻量聊天')
  assert.equal((await state()).webviews, 0, '切组后仍不得创建账号网页')
  assert.equal(webContents.getAllWebContents().filter(w => w.getType() === 'webview').length, 0)
  console.log('PASS')
  app.exit(0)
}).catch(e => { console.error(e); app.exit(1) })
