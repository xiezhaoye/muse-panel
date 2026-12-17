// npm run build && node_modules/.bin/electron tests/chat8.cjs
// 八账号两组装轻量聊天：反复切组 20 次不创建账号网页、不残留进程、消息不串号
const { app, BrowserWindow, webContents } = require('electron')
const { mkdtempSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')

const path = mkdtempSync(join(tmpdir(), 'muse-chat8-'))
process.env.MUSE_PANEL_USER_DATA = path
delete process.env.ELECTRON_RENDERER_URL

const ids = Array.from({ length: 8 }, (_, i) => 'a' + i)
writeFileSync(
  join(path, 'config.json'),
  JSON.stringify({
    window: { width: 1900, height: 1000, activeTabId: 'one' },
    tabs: [
      { id: 'one', name: 'One', accountIds: ids.slice(0, 4) },
      { id: 'two', name: 'Two', accountIds: ids.slice(4) }
    ],
    accounts: Object.fromEntries(ids.map((id) => [id, { id, name: id, viewMode: 'chat' }])),
    rules: {
      usage: { intervalMin: 0 },
      lightChat: { enabled: true, channel: 'simulated' },
      perf: { memoryMode: 2, warmPoolSize: -1 }
    }
  })
)

app.on('session-created', (ses) => {
  ses.protocol.handle('https', () =>
    new Response('<meta charset="utf-8"><textarea placeholder="消息"></textarea>', {
      headers: { 'Content-Type': 'text/html' }
    })
  )
})

require('../out/main/index.js')

app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0]
  const run = (js) => win.webContents.executeJavaScript(js)
  const webviews = () => webContents.getAllWebContents().filter((w) => w.getType() === 'webview').length
  const visibleChatAccounts = () =>
    run(`Array.from(document.querySelectorAll('.chat-col')).filter(e => e.offsetParent !== null).map(e => e.dataset.account).sort()`)

  await wait(2500)
  assert.equal(webviews(), 0, '轻量聊天列不应创建账号网页')
  assert.deepEqual(await visibleChatAccounts(), ['a0', 'a1', 'a2', 'a3'])

  // 逐个账号发一条消息：只进入本列
  await run(`(() => {
    const el = document.querySelector('.chat-col[data-account="a0"] .chat-input')
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    set.call(el, '八账号测试：只发给 a0')
    el.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector('.chat-col[data-account="a0"] .chat-send').click()
    return true
  })()`)
  await wait(1500)

  // 隐藏列不渲染消息/附件 DOM（只保留 ChatColumn 外壳与状态）
  const domCounts = () => run(`({
    hiddenA0Msgs: document.querySelectorAll('.chat-col[data-account="a0"] .chat-msg').length,
    hiddenA4Msgs: document.querySelectorAll('.chat-col[data-account="a4"] .chat-msg').length,
    hiddenImgs: document.querySelectorAll('.column.hidden .chat-attach-image, .column.hidden .chat-md-card').length,
    visibleGroups: Array.from(document.querySelectorAll('.column')).filter(e => e.offsetParent !== null).length,
    shells: document.querySelectorAll('.chat-col').length
  })`)
  assert.equal((await domCounts()).hiddenImgs, 0, '隐藏列不应保留图片/Markdown 预览 DOM')
  assert.ok((await domCounts()).hiddenA0Msgs > 0, '当前可见列 a0 应有消息 DOM')
  assert.equal((await domCounts()).hiddenA4Msgs, 0, '隐藏组 a4 不应渲染消息 DOM')

  // 连续切组 20 次（含流式接收期间），始终保持零账号网页
  for (let i = 0; i < 20; i++) {
    await run(`document.querySelectorAll('.tab')[${i % 2}].click()`)
    await wait(i % 2 === 0 ? 150 : 250)
    assert.equal(webviews(), 0, '第 ' + (i + 1) + ' 次切组后出现账号网页')
  }
  await wait(800)
  assert.equal(webviews(), 0)

  // 切回第一组：消息保留且不串到其他账号
  await run("document.querySelectorAll('.tab')[0].click()")
  await wait(1000)
  assert.ok((await domCounts()).shells >= 8, '隐藏列仍保留 ChatColumn 外壳以便恢复状态')
  assert.equal((await domCounts()).hiddenA4Msgs, 0, '切回第一组后第二组消息仍不渲染')
  const text = (acc) => run(`document.querySelector('.chat-col[data-account="${acc}"]').innerText`)
  assert.match(await text('a0'), /模拟演练回复/)
  assert.match(await text('a0'), /只发给 a0/)
  for (const acc of ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7']) {
    const t = await text(acc)
    assert.doesNotMatch(t, /只发给 a0|模拟演练回复/, acc + ' 不应收到 a0 的消息')
  }

  // 第二组也能正常收发
  await run("document.querySelectorAll('.tab')[1].click()")
  await wait(700)
  await run(`(() => {
    const el = document.querySelector('.chat-col[data-account="a7"] .chat-input')
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    set.call(el, '第二组只发给 a7')
    el.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector('.chat-col[data-account="a7"] .chat-send').click()
    return true
  })()`)
  await wait(1500)
  assert.match(await text('a7'), /模拟演练回复/)
  assert.match(await text('a7'), /第二组只发给 a7/)
  assert.doesNotMatch(await text('a4'), /第二组只发给 a7/)
  assert.equal(webviews(), 0)

  console.log('PASS')
  app.exit(0)
}).catch((e) => {
  console.error(e)
  app.exit(1)
})
