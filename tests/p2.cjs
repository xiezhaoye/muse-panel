// npm run build && node_modules/.bin/electron tests/p2.cjs
// P2：状态总览、跨组搜索、跳转分组（模拟演练通道，隔离数据目录）
const { app, BrowserWindow } = require('electron')
const { mkdtempSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')

const path = mkdtempSync(join(tmpdir(), 'muse-p2-'))
process.env.MUSE_PANEL_USER_DATA = path
delete process.env.ELECTRON_RENDERER_URL

writeFileSync(
  join(path, 'config.json'),
  JSON.stringify({
    window: { width: 1900, height: 1000, activeTabId: 'one' },
    tabs: [
      { id: 'one', name: 'One', accountIds: ['a0', 'a1'] },
      { id: 'two', name: 'Two', accountIds: ['a2'] }
    ],
    accounts: Object.fromEntries(
      ['a0', 'a1', 'a2'].map((id, i) => [id, { id, name: '账号' + i, remark: i === 0 ? '主号' : '', viewMode: 'chat' }])
    ),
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
  const chatText = (acc) =>
    run(`(() => { const el = document.querySelector('.chat-col[data-account="${acc}"]'); return el ? el.innerText : '' })()`)
  const waitFor = async (fn, timeout = 15000, label = '') => {
    const t0 = Date.now()
    for (;;) {
      const v = await fn()
      if (v) return v
      if (Date.now() - t0 > timeout) throw new Error('timeout: ' + label)
      await wait(200)
    }
  }
  const send = async (acc, text) => {
    await run(`(() => {
      const el = document.querySelector('.chat-col[data-account="${acc}"] .chat-input')
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      set.call(el, ${JSON.stringify(text)})
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await wait(150)
    await run(`document.querySelector('.chat-col[data-account="${acc}"] .chat-send').click()`)
  }

  await waitFor(async () => (await chatText('a0')).includes('模拟演练会话'), 15000, 'a0 连接')

  // 1) 在两组各发一条消息（含搜索关键词）
  await send('a0', '跨组搜索关键词：青铜独角兽 A0')
  await waitFor(async () => (await chatText('a0')).includes('本轮回复结束'), 10000, 'a0 回复结束')
  await run("document.querySelectorAll('.tab')[1].click()")
  await waitFor(async () => (await chatText('a2')).includes('模拟演练会话'), 15000, 'a2 连接')
  await send('a2', '第二组消息：青铜独角兽 A2')
  await waitFor(async () => (await chatText('a2')).includes('本轮回复结束'), 10000, 'a2 回复结束')
  await run("document.querySelectorAll('.tab')[0].click()")
  await wait(600)

  // 2) 跨组搜索：同时命中两个分组的账号，点击结果跳转
  await run("document.querySelector('button[aria-label=\"跨组搜索\"]').click()")
  await wait(300)
  await run(`(() => {
    const el = document.querySelector('.search-input')
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(el, '青铜独角兽')
    el.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await wait(150)
  await run("document.querySelector('.search-panel .set-btn.primary').click()")
  await waitFor(async () => (await run("document.querySelectorAll('.search-hit').length")) >= 2, 8000, '搜索结果')
  const hits = await run("Array.from(document.querySelectorAll('.search-hit')).map(e => e.innerText)")
  assert.ok(hits.some((t) => t.includes('账号0') && t.includes('青铜独角兽')), '命中第一组账号')
  assert.ok(hits.some((t) => t.includes('账号2') && t.includes('青铜独角兽')), '命中第二组账号')
  assert.ok(hits[0].includes('模拟演练回复'), '按时间倒序：第二条发送（A2）的助手回复更靠前')
  // 点 A0 的命中 → 切到第一组并关闭搜索
  const clicked = await run(`(() => {
    const hit = Array.from(document.querySelectorAll('.search-hit')).find(e => e.innerText.includes('账号0') && e.innerText.includes('青铜独角兽'))
    if (!hit) return false
    hit.click()
    return true
  })()`)
  assert.equal(clicked, true)
  await wait(500)
  assert.equal(await run('document.querySelector(".search-panel")'), null)
  assert.match(await run("document.querySelector('.tab.active .tab-name').textContent"), /One/)

  // 3) 状态总览：显示账号/方式/状态/额度，并能「切到该列」
  await run("document.querySelector('button[aria-label=\"状态总览\"]').click()")
  await waitFor(async () => (await run("document.querySelectorAll('.overview-table tbody tr').length")) === 3, 8000, '总览行')
  const overview = await run("document.querySelector('.overview-panel').innerText")
  assert.match(overview, /账号0/)
  assert.match(overview, /主号/)
  assert.match(overview, /轻量聊天 · 模拟演练/)
  assert.match(overview, /在线/)
  assert.match(overview, /本轮回复结束/)
  // 切到第二组账号
  await run(`(() => {
    const row = Array.from(document.querySelectorAll('.overview-table tbody tr')).find(r => r.innerText.includes('账号2'))
    row.querySelector('button').click()
    return true
  })()`)
  await wait(500)
  assert.match(await run("document.querySelector('.tab.active .tab-name').textContent"), /Two/)
  await run("document.querySelector('.overview-panel .set-close').click()")

  console.log('PASS')
  app.exit(0)
}).catch((e) => {
  console.error(e)
  app.exit(1)
})
