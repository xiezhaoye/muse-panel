// npm run build && node_modules/.bin/electron tests/pages.cjs
const { app, BrowserWindow, webContents } = require('electron')
const { mkdtempSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')
const path = mkdtempSync(join(tmpdir(), 'muse-pages-'))
process.env.MUSE_PANEL_USER_DATA = path
delete process.env.ELECTRON_RENDERER_URL
const ids = Array.from({length: 8}, (_, i) => 'a' + i)
writeFileSync(join(path, 'config.json'), JSON.stringify({
  window: {width: 1000, height: 800, activeTabId: 'one'},
  tabs: [{id:'one', name:'One', accountIds: ids.slice(0,6)}, {id:'two', name:'Two', accountIds: ids.slice(6)}],
  accounts: Object.fromEntries(ids.map(id => [id, {id, name:id}])),
  rules: {usage: {intervalMin: 0}, perf: {memoryMode: 0, warmPoolSize: -1}}
}))
app.on('session-created', ses => {
  ses.protocol.handle('https', () => new Response('<meta charset="utf-8"><textarea placeholder="消息"></textarea>', {
    headers: {'Content-Type': 'text/html'}
  }))
})
require('../out/main/index.js')
app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0]
  const run = js => win.webContents.executeJavaScript(js)
  const pages = () => run("Array.from(document.querySelectorAll('webview'), w => w.partition.slice(-2)).sort()")
  const check = async (expected, delay = 1500) => {
    await wait(delay)
    const actual = await pages()
    console.log('pages', actual)
    assert.deepEqual(actual, expected)
    assert.equal(webContents.getAllWebContents().filter(w => w.getType() === 'webview').length, expected.length)
  }
  const tab = n => run("document.querySelectorAll('.tab')["+n+"].click()")
  await check(['a0','a1'], 3200)
  const first = webContents.fromId(await run("document.querySelector('webview').getWebContentsId()"))
  await first.executeJavaScript("document.querySelector('textarea').value='draft'")
  await tab(1)
  await check(['a0','a6','a7'])
  await first.executeJavaScript("document.querySelector('textarea').value=''")
  await first.send('muse:report')
  await check(['a6','a7'], 7500)
  await tab(0)
  await check(['a0','a1'])
  await run("document.querySelector('.columns').scrollLeft=9999")
  await check(['a4','a5'])
  win.webContents.send('ui:openSettings')
  await wait(300)
  await run("Array.from(document.querySelectorAll('.set-seg-btn')).find(b => b.textContent==='轻量面板').click()")
  await check(['a4'])
  await run("document.querySelectorAll('.visible .placeholder button')[4].click()")
  await check(['a5'])
  await tab(1)
  await tab(0)
  await tab(1)
  await check(['a6'])
  win.minimize()
  await check([], 34500)
  win.restore()
  await check(['a6'], 2000)
  console.log('PASS')
  app.exit(0)
}).catch(e => { console.error(e); app.exit(1) })
