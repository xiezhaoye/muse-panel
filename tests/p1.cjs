// P1 UI 回归：新版聊天列（气泡/胶囊输入框/发送按钮）、停止生成、草稿持久化
// npm run build && node_modules/.bin/electron tests/p1.cjs （使用隔离数据目录与模拟通道）
const { app, BrowserWindow } = require('electron')
const { mkdtempSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')

const path = mkdtempSync(join(tmpdir(), 'muse-p1-'))
process.env.MUSE_PANEL_USER_DATA = path
delete process.env.ELECTRON_RENDERER_URL

writeFileSync(
  join(path, 'config.json'),
  JSON.stringify({
    window: { width: 1600, height: 950, activeTabId: 't1' },
    tabs: [{ id: 't1', name: 'T1', accountIds: ['a0', 'a1'] }],
    accounts: {
      a0: { id: 'a0', name: 'A0', viewMode: 'chat' },
      a1: { id: 'a1', name: 'A1', viewMode: 'chat' }
    },
    rules: {
      usage: { intervalMin: 0 },
      lightChat: { enabled: true, channel: 'simulated' },
      perf: { memoryMode: 2, warmPoolSize: -1 }
    }
  })
)

require('../out/main/index.js')

app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0]
  const run = (js) => win.webContents.executeJavaScript(js)
  const waitFor = async (fn, ms = 6000, step = 100) => {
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
  const col = '.chat-col[data-account="a0"]'
  const setText = (text) =>
    run(`(() => {
      const el = document.querySelector('${col} .chat-input')
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      set.call(el, ${JSON.stringify(text)})
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return el.value
    })()`)

  assert.ok(await waitFor(async () => (await run(`document.querySelectorAll('.chat-col').length`)) === 2, 12000), '聊天列未加载')
  await wait(600)

  // 1) 新版界面结构：胶囊输入框 + 左侧加号 + 圆形发送按钮 + 气泡消息
  const structure = await run(`(() => {
    const root = document.querySelector('${col}')
    const pill = root.querySelector('.chat-compose-pill')
    const input = root.querySelector('.chat-input')
    const plus = root.querySelector('.chat-plus')
    const send = root.querySelector('.chat-round-btn.chat-send')
    const seed = root.querySelector('.chat-msg.assistant')
    const cs = pill ? getComputedStyle(pill) : null
    const bs = seed ? getComputedStyle(seed) : null
    return {
      hasPill: !!pill, hasPlus: !!plus, hasInput: !!input, hasSend: !!send, hasBubble: !!seed,
      pillRadius: cs ? parseFloat(cs.borderTopLeftRadius) : 0,
      bubbleRadius: bs ? parseFloat(bs.borderTopLeftRadius) : 0,
      placeholder: input?.getAttribute('placeholder') || ''
    }
  })()`)
  assert.equal(structure.hasPill, true, '缺少胶囊输入框')
  assert.equal(structure.hasPlus, true, '缺少左侧加号按钮')
  assert.equal(structure.hasInput, true, '缺少输入框')
  assert.equal(structure.hasSend, true, '缺少圆形发送按钮')
  assert.equal(structure.hasBubble, true, '缺少消息气泡')
  assert.ok(structure.pillRadius >= 18, `输入框应为胶囊圆角，实际 ${structure.pillRadius}`)
  assert.ok(structure.bubbleRadius >= 12, `消息应为圆角气泡，实际 ${structure.bubbleRadius}`)
  assert.ok(structure.placeholder.length > 0, '输入框缺少占位文案')

  // 2) 发送后进入流式，出现停止按钮；点击停止后结束气泡且不追加后续片段
  await setText('P1 流式与停止生成')
  await run(`document.querySelector('${col} .chat-send').click()`)
  assert.ok(await waitFor(async () => await run(`!!document.querySelector('${col} .chat-stop')`), 3000), '生成中应显示停止按钮')
  await wait(250)
  await run(`document.querySelector('${col} .chat-stop').click()`)
  assert.ok(await waitFor(async () => await run(`!document.querySelector('${col} .chat-stop')`), 3000), '停止后应恢复发送按钮')
  assert.equal(await run(`document.querySelectorAll('${col} .chat-caret').length`), 0, '停止后不应残留流式光标')
  await wait(1300)
  const textAfterStop = await run(`document.querySelector('${col}').innerText`)
  assert.ok(!textAfterStop.includes('这条回复只存在于本机模拟通道'), '取消后不应继续追加最终片段')
  assert.ok(textAfterStop.includes('P1 流式与停止生成'), '用户消息应显示在气泡中')
  assert.equal(await run(`!!document.querySelector('${col} .chat-round-btn.chat-send')`), true)

  // 3) 草稿本地持久化：重载渲染层后草稿仍在
  await setText('草稿持久化测试-不应丢失')
  await wait(200)
  win.webContents.reload()
  await wait(1800)
  assert.ok(await waitFor(async () => (await run(`document.querySelectorAll('.chat-col').length`)) === 2, 12000), '重载后聊天列未恢复')
  await wait(400)
  const draftAfter = await run(`document.querySelector('${col} .chat-input')?.value || ''`)
  assert.equal(draftAfter, '草稿持久化测试-不应丢失', '草稿应在界面重载后保留')
  console.log('PASS')
  app.exit(0)
}).catch((e) => {
  console.error('FAIL', e)
  app.exit(1)
})
