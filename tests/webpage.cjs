// npm run build && node_modules/.bin/electron tests/webpage.cjs
// 网页兼容通道（真实账号形态）端到端：用本地假 Muse 页面验证 DOM 观察、流式增量、核对与释放
const { app, BrowserWindow, webContents, session } = require('electron')
const { mkdtempSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')

const path = mkdtempSync(join(tmpdir(), 'muse-webpage-'))
process.env.MUSE_PANEL_USER_DATA = path
delete process.env.ELECTRON_RENDERER_URL

writeFileSync(
  join(path, 'config.json'),
  JSON.stringify({
    window: { width: 1400, height: 900, activeTabId: 'one' },
    tabs: [
      { id: 'one', name: 'One', accountIds: ['a0'] },
      { id: 'two', name: 'Two', accountIds: [] }
    ],
    accounts: { a0: { id: 'a0', name: 'a0', viewMode: 'chat' } },
    rules: {
      usage: { intervalMin: 0 },
      lightChat: { enabled: true, channel: 'webpage' },
      perf: { memoryMode: 0, warmPoolSize: -1 }
    }
  })
)

const FAKE_MUSE = `<!doctype html><meta charset="utf-8"><title>聊天 — Fake</title>
<style>body{font:14px sans-serif}.txt{white-space:pre-wrap}.hatch-chat-groupable-bubble p{white-space:pre-wrap}</style>
<div data-testid="hatch-status-panel-sliding-surface"><span>已连接</span></div>
<div id="feed"></div>
<div data-hatch-composer-chrome="true">
  <textarea aria-label="消息" placeholder="消息"></textarea>
  <button aria-label="发送" disabled>send</button>
</div>
<script>
  const feed = document.getElementById('feed')
  const ta = document.querySelector('textarea')
  const sendBtn = document.querySelector('button[aria-label="发送"]')
  let seq = 0
  ta.addEventListener('input', () => { sendBtn.disabled = !ta.value.trim() })
  function addMsg(role, text, presentation) {
    const item = document.createElement('div')
    item.setAttribute('data-message-item', 'true')
    item.setAttribute('data-message-role', role)
    item.setAttribute('data-message-id', (role === 'assistant' ? 'assistant-msg-' : 'u-') + (++seq))
    item.setAttribute('data-message-turn-id', 'turn-' + seq)
    if (presentation) item.setAttribute('data-message-has-presentation', 'true')
    const bubble = document.createElement('div')
    bubble.className = 'hatch-chat-groupable-bubble'
    if (role === 'user') {
      const label = document.createElement('span')
      label.className = 'sr-only'
      label.textContent = '你：'
      const p = document.createElement('p')
      p.className = 'txt'
      p.textContent = text
      bubble.appendChild(label)
      bubble.appendChild(p)
    } else {
      const body = document.createElement('div')
      body.className = 'txt'
      body.textContent = text
      bubble.appendChild(body)
    }
    item.appendChild(bubble)
    feed.appendChild(item)
    return item
  }
  // 初始历史
  addMsg('assistant', '历史消息：已经在主聊天里', true)
  sendBtn.addEventListener('click', () => {
    const text = ta.value
    ta.value = ''
    sendBtn.disabled = true
    addMsg('user', text)
    const stop = document.createElement('button')
    stop.setAttribute('aria-label', '停止')
    document.body.appendChild(stop)
    const item = addMsg('assistant', '')
    const body = item.querySelector('.txt')
    const full = '收到：' + text + '（假页面流式回复）'
    let i = 0
    const timer = setInterval(() => {
      i = Math.min(full.length, i + 3)
      body.textContent = full.slice(0, i)
      if (i >= full.length) {
        clearInterval(timer)
        setTimeout(() => stop.remove(), 400)
      }
    }, 150)
  })
</script>`

app.on('session-created', (ses) => {
  ses.protocol.handle('https', () => new Response(FAKE_MUSE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }))
})

require('../out/main/index.js')

app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0]
  const run = (js) => win.webContents.executeJavaScript(js)
  const chatText = () =>
    run("(() => { const el = document.querySelector('.chat-col[data-account=\"a0\"]'); return el ? el.innerText : '' })()")
  const waitFor = async (fn, timeout = 15000, label = '') => {
    const t0 = Date.now()
    for (;;) {
      const v = await fn()
      if (v) return v
      if (Date.now() - t0 > timeout) throw new Error('timeout: ' + label)
      await wait(200)
    }
  }

  // 1) 网页兼容通道连接：明确横幅（非轻量），并同步到初始历史
  await waitFor(async () => (await chatText()).includes('历史消息：已经在主聊天里'), 20000, '初始历史')
  assert.match(await chatText(), /网页兼容通道/)
  assert.match(await run("document.querySelector('.chat-col .chat-attach')?.textContent || ''"), /在完整网页查看/)
  assert.match(await chatText(), /非轻量/)
  assert.equal(await run("document.querySelectorAll('webview').length"), 0, '聊天列本身不创建 webview')
  // 后台有一个隐藏账号网页窗口（主窗口 + 兼容页）
  assert.equal(BrowserWindow.getAllWindows().length, 2)

  // 2) 发送真实形态消息：等待页面流式文本进入聊天列
  await run(`(() => {
    const el = document.querySelector('.chat-col[data-account="a0"] .chat-input')
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    set.call(el, '你好\\n\\n第一段')
    el.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await wait(200)
  await run("document.querySelector('.chat-col[data-account=\"a0\"] .chat-send').click()")
  await waitFor(async () => (await chatText()).includes('收到：你好'), 15000, '流式回复开始')
  const mid = await chatText()
  assert.doesNotMatch(mid, /投递结果未知/, '发送被页面读回核对，不应停在未知')
  assert.match(mid, /收到：你好/, '用户消息与流式回复都已进入本列')
  await waitFor(async () => (await chatText()).includes('本轮回复结束'), 15000, '回复结束')
  const done = await chatText()
  assert.match(done, /假页面流式回复/)
  assert.match(done, /收到：你好\n\n第一段（假页面流式回复）/, '换行保留')
  assert.equal(await run("document.querySelector('.chat-col[data-account=\"a0\"] .chat-input').value"), '', '发送成功后清空草稿')

  // 3) 切到空组：空闲后释放后台账号网页，只留主窗口
  await run("document.querySelectorAll('.tab')[1].click()")
  await waitFor(async () => BrowserWindow.getAllWindows().length === 1, 8000, '释放后台网页')
  assert.equal(webContents.getAllWebContents().filter((w) => w.getType() === 'webview').length, 0)

  // 4) 切回：重新连接并同步到刚才的真实历史（不重不漏）
  await run("document.querySelectorAll('.tab')[0].click()")
  await waitFor(async () => (await chatText()).includes('假页面流式回复'), 20000, '恢复历史')
  const again = await chatText()
  assert.equal((again.match(/收到：你好/g) || []).length, 1, '历史不重复')
  assert.match(again, /历史消息：已经在主聊天里/)
  assert.equal(await run("document.querySelectorAll('.chat-col .chat-caret').length"), 0, '历史消息都标记为已结束')

  console.log('PASS')
  app.exit(0)
}).catch((e) => {
  console.error(e)
  app.exit(1)
})
