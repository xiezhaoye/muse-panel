// npm run build && node_modules/.bin/electron tests/p2.cjs
// P2：顶部搜索框/跨组搜索、跳转分组、在线圆点（模拟演练通道，隔离数据目录）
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
  await waitFor(async () => (await chatText('a0')).includes('这条回复只存在于本机模拟通道'), 10000, 'a0 回复结束')
  await run("document.querySelectorAll('.tab')[1].click()")
  await waitFor(async () => (await chatText('a2')).includes('模拟演练会话'), 15000, 'a2 连接')
  await send('a2', '第二组消息：青铜独角兽 A2')
  await waitFor(async () => (await chatText('a2')).includes('这条回复只存在于本机模拟通道'), 10000, 'a2 回复结束')
  await run("document.querySelectorAll('.tab')[0].click()")
  await wait(600)

  // 2) 顶部搜索框（含内嵌搜索按钮）：输入关键词后点击按钮打开搜索并自动出结果
  assert.equal(await run("!!document.querySelector('button[aria-label=\"状态总览\"]')"), false, '状态总览按钮应已删除')
  const searchBox = await run(`(() => {
    const box = document.querySelector('.group-search')
    if (!box) return false
    const el = box.querySelector('.group-search-input')
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(el, '青铜独角兽')
    el.dispatchEvent(new Event('input', { bubbles: true }))
    return !!box.querySelector('.group-search-btn')
  })()`)
  assert.equal(searchBox, true, '分组最上方应有含搜索按钮的搜索框')
  await wait(100)
  await run("document.querySelector('.group-search-btn').click()")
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

  // 3) 在线/离线圆点放到列头名称右侧；聊天列内不再有在线/本轮回复结束/同步历史
  const dots = await run(`(() => {
    const cols = Array.from(document.querySelectorAll('.column')).filter((c) => c.querySelector('.chat-col[data-account="a0"]'))
    const c = document.querySelector('.chat-col[data-account="a0"]')?.closest('.column')
    return {
      online: !!c?.querySelector('.conn-dot.online'),
      hasStatusBar: !!document.querySelector('.chat-col .chat-status'),
      text: document.querySelector('.chat-col[data-account="a0"]')?.innerText || ''
    }
  })()`)
  assert.equal(dots.online, true, '列头名称右侧应显示绿色在线圆点')
  assert.equal(dots.hasStatusBar, false, '聊天列状态栏应已删除')
  assert.ok(!/本轮回复结束|同步历史/.test(dots.text), '不应再显示本轮回复结束/同步历史')
  assert.equal(await run("!!document.querySelector('.overview-panel')"), false, '状态总览面板不应再存在')

  console.log('PASS')
  app.exit(0)
}).catch((e) => {
  console.error(e)
  app.exit(1)
})
