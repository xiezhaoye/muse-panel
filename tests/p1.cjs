// P1 UI 回归：新版聊天列（气泡/胶囊输入框/发送按钮）、停止生成、草稿持久化
// npm run build && node_modules/.bin/electron tests/p1.cjs （使用隔离数据目录与模拟通道）
const { app, BrowserWindow, clipboard } = require('electron')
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
  const bubbleBg = await run(`getComputedStyle(document.querySelector('${col} .chat-msg.assistant')).backgroundColor`)
  assert.equal(bubbleBg, 'rgb(230, 231, 233)', '助手回复气泡应使用原网页的灰色底 #e6e7e9')
  assert.equal(await run(`!!document.querySelector('${col} .chat-status')`), false, '聊天列状态栏已删除')
  assert.equal(await run(`!!document.querySelector('button[aria-label="状态总览"]')`), false, '状态总览按钮已删除')
  assert.equal(await run(`!!document.querySelector('.group-search .group-search-btn')`), true, '跨组搜索应移到分组顶部')

  // 加号只打开本列文件选择，绝不切换到完整网页/创建 webview
  const plusCheck = await run(`(() => {
    const root = document.querySelector('${col}')
    const input = root.querySelector('.chat-file-input')
    if (!input) return { ok: false, reason: 'no-file-input' }
    let clicked = false
    const h = () => { clicked = true }
    input.addEventListener('click', h)
    root.querySelector('.chat-plus').click()
    input.removeEventListener('click', h)
    return { ok: clicked, webviews: document.querySelectorAll('webview').length, stillChat: !!document.querySelector('${col}') }
  })()`)
  assert.equal(plusCheck.ok, true, '点击加号应打开文件选择')
  assert.equal(plusCheck.webviews, 0, '点击加号不得创建账号网页')
  assert.equal(plusCheck.stillChat, true, '点击加号不得切走轻量聊天列')

  // 通过轻量附件接口加入图片附件 -> 显示待发送 chip -> 发送后进入消息气泡并清空 chip
  const attachRes = await run(`window.panel.chat.attach('a0', { name: 'tiny.png', mime: 'image/png', size: 5, dataBase64: 'aGVsbG8=' })`)
  assert.equal(attachRes.ok, true)
  assert.equal(attachRes.snapshot.pendingAttachments.length, 1)
  await wait(200)
  assert.equal(await run(`document.querySelectorAll('${col} .chat-pending-chip').length`), 1, '应显示待发送附件 chip')
  await setText('带附件的消息')
  await run(`document.querySelector('${col} .chat-send').click()`)
  assert.ok(await waitFor(async () => await run(`document.querySelectorAll('${col} .chat-pending-chip').length === 0`), 3000), '发送成功后应清空待发送附件')
  assert.ok(await waitFor(async () => (await run(`document.querySelector('${col} .chat-attach-card')?.innerText || ''`)).includes('tiny.png'), 3000), '发送后的用户消息应显示附件卡片')
  await wait(1300)

  // 右键菜单：复制到剪贴板 / 引用到输入框
  const seedText = await run(`document.querySelector('${col} .chat-msg.assistant').innerText`)
  await run(`(() => {
    const el = document.querySelector('${col} .chat-msg.assistant')
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 260 }))
    return true
  })()`)
  assert.ok(await waitFor(async () => await run(`!!document.querySelector('.chat-ctxmenu')`), 2000), '右键应显示复制/引用菜单')
  const menuItems = await run("Array.from(document.querySelectorAll('.chat-ctxmenu-item')).map(b => b.textContent)")
  assert.deepEqual(menuItems, ['复制', '引用'])
  await run(`Array.from(document.querySelectorAll('.chat-ctxmenu-item')).find(b => b.textContent === '复制').click()`)
  await wait(200)
  assert.equal(await clipboard.readText(), seedText, '复制应写入剪贴板原文')
  await run(`(() => {
    const el = document.querySelector('${col} .chat-msg.assistant')
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 260 }))
    return true
  })()`)
  await waitFor(async () => await run(`!!document.querySelector('.chat-ctxmenu')`), 2000)
  await run(`Array.from(document.querySelectorAll('.chat-ctxmenu-item')).find(b => b.textContent === '引用').click()`)
  await wait(150)
  const quoted = await run(`document.querySelector('${col} .chat-input').value`)
  assert.ok(quoted.startsWith('> 引用：'), '引用应插入输入框提示')
  assert.ok(quoted.includes('模拟演练'), '引用内容包含被引用消息')
  assert.ok(quoted.includes('真实消息会通过轻量通道直接发送。'), '引用应包含整条消息（不能截断）')
  assert.equal(await run(`document.activeElement === document.querySelector('${col} .chat-input')`), true, '引用后输入框应聚焦')
  await setText('')

  // 2) 发送后进入流式，出现停止按钮；点击停止后结束气泡且不追加后续片段
  await setText('P1 流式与停止生成')
  await run(`document.querySelector('${col} .chat-send').click()`)
  assert.ok(await waitFor(async () => await run(`!!document.querySelector('${col} .chat-sent-state')`), 2500), '发送成功后应短时显示「已发送」')
  assert.ok((await run(`document.querySelector('${col} .chat-sent-state').innerText`)).includes('已发送'))
  assert.ok(await waitFor(async () => await run(`!!document.querySelector('${col} .chat-stop')`), 3000), '生成中应显示停止按钮')
  assert.ok(await waitFor(async () => await run(`document.querySelectorAll('${col} .typing-dots i').length >= 3`), 2500), 'AI 生成中应显示动态等待动效')
  assert.equal((await run(`document.querySelector('${col}').innerText`)).includes('工具运行中'), false, '不应显示技术性「工具运行中」')
  await wait(250)
  await run(`document.querySelector('${col} .chat-stop').click()`)
  assert.ok(await waitFor(async () => await run(`!document.querySelector('${col} .chat-stop')`), 3000), '停止后应恢复发送按钮')
  assert.equal(await run(`document.querySelectorAll('${col} .chat-caret').length`), 0, '停止后不应残留流式光标')
  await wait(1300)
  const lastAfterStop = await run(`Array.from(document.querySelectorAll('${col} .chat-msg.assistant')).at(-1)?.innerText || ''`)
  assert.ok(!lastAfterStop.includes('这条回复只存在于本机模拟通道'), '取消后不应继续追加最终片段')
  const textAfterStop = await run(`document.querySelector('${col}').innerText`)
  assert.ok(textAfterStop.includes('P1 流式与停止生成'), '用户消息应显示在气泡中')
  assert.equal(await run(`!!document.querySelector('${col} .chat-round-btn.chat-send')`), true)

  // Markdown 围栏代码块以卡片展示并提供复制按钮
  await setText('```js\nconst md = 123\n```')
  await run(`document.querySelector('${col} .chat-send').click()`)
  assert.ok(await waitFor(async () => await run(`!!document.querySelector('${col} .chat-md-card .chat-copy-btn')`), 3000), 'Markdown/代码块应显示为卡片')
  await run(`document.querySelector('${col} .chat-md-card .chat-copy-btn').click()`)
  await wait(150)
  assert.equal(await clipboard.readText(), 'const md = 123', 'Markdown 卡片复制按钮应复制内容')
  await wait(1200)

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
