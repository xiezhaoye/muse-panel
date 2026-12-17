// npm run build && node_modules/.bin/electron tests/chat.cjs
// 轻量聊天 P0-B 端到端：单列收发、账号隔离、切组草稿、模式切换、功能开关
const { app, BrowserWindow, webContents, dialog } = require('electron')
const { mkdtempSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')

// 拦截确认框：记录文案并自动点「确定」，避免无头测试卡在原生对话框
const dialogs = []
dialog.showMessageBox = async (_win, opts) => {
  dialogs.push(opts.message)
  return { response: 1, checkboxChecked: false }
}

const path = mkdtempSync(join(tmpdir(), 'muse-chat-'))
process.env.MUSE_PANEL_USER_DATA = path
delete process.env.ELECTRON_RENDERER_URL

writeFileSync(
  join(path, 'config.json'),
  JSON.stringify({
    window: { width: 1900, height: 1000, activeTabId: 'one' },
    tabs: [
      { id: 'one', name: 'One', accountIds: ['a0', 'a1', 'a2', 'a3'] },
      { id: 'two', name: 'Two', accountIds: [] }
    ],
    accounts: Object.fromEntries(
      ['a0', 'a1', 'a2', 'a3'].map((id) => [id, { id, name: id, ...(id === 'a2' ? {} : { viewMode: 'chat' }) }])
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
  const pages = () =>
    run("Array.from(document.querySelectorAll('webview'), w => w.partition.slice(-2)).sort()")
  const chatCols = () => run("Array.from(document.querySelectorAll('.chat-col')).map(e => e.dataset.account).sort()")
  const checkPages = async (expected, delay = 2000) => {
    await wait(delay)
    const actual = await pages()
    assert.deepEqual(actual, expected)
    const views = webContents.getAllWebContents().filter((w) => w.getType() === 'webview').length
    assert.equal(views, expected.length)
  }
  const setText = (acc, text) =>
    run(`(() => {
      const el = document.querySelector('.chat-col[data-account="${acc}"] .chat-input')
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      set.call(el, ${JSON.stringify(text)})
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return el.value
    })()`)
  const chatText = (acc) =>
    run(`document.querySelector('.chat-col[data-account="${acc}"]').innerText`)
  const clickSeg = (label, text) =>
    run(`(() => {
      const row = Array.from(document.querySelectorAll('.set-row')).find(
        r => r.querySelector('.set-row-label')?.textContent === ${JSON.stringify(label)}
      )
      if (!row) throw new Error('row not found: ' + ${JSON.stringify(label)})
      const btn = Array.from(row.querySelectorAll('.set-seg-btn')).find(b => b.textContent === ${JSON.stringify(text)})
      if (!btn) throw new Error('seg not found: ' + ${JSON.stringify(text)})
      btn.click()
      return true
    })()`)
  const groupMenu = async (labelIncludes) => {
    await run(`(() => {
      const tab = document.querySelectorAll('.tab')[0]
      tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }))
      return true
    })()`)
    await wait(250)
    await run(`(() => {
      const item = Array.from(document.querySelectorAll('.ctxmenu .menu-item')).find(
        b => b.textContent.includes(${JSON.stringify(labelIncludes)})
      )
      if (!item) throw new Error('group menu item not found: ' + ${JSON.stringify(labelIncludes)})
      item.click()
      return true
    })()`)
    await wait(300)
  }
  const columnMenu = async (name, labelIncludes) => {
    const clicked = await run(`(() => {
      const col = Array.from(document.querySelectorAll('.column')).find(
        c => c.querySelector('.title')?.textContent === ${JSON.stringify(name)}
      )
      if (!col) throw new Error('column not found: ' + ${JSON.stringify(name)})
      col.querySelector('.gear').click()
      return true
    })()`)
    void clicked
    await wait(250)
    const ok = await run(`(() => {
      const col = Array.from(document.querySelectorAll('.column')).find(
        c => c.querySelector('.title')?.textContent === ${JSON.stringify(name)}
      )
      const item = Array.from(col.querySelectorAll('.menu-item')).find(
        b => b.textContent.includes(${JSON.stringify(labelIncludes)})
      )
      if (!item) throw new Error('menu item not found: ' + ${JSON.stringify(labelIncludes)})
      item.click()
      return true
    })()`)
    assert.equal(ok, true)
  }

  // 1) 只有网页模式的 a2 生成 webview，三列轻量聊天不创建账号网页
  await checkPages(['a2'], 3000)
  assert.deepEqual(await chatCols(), ['a0', 'a1', 'a3'])
  for (const acc of ['a0', 'a1', 'a3']) assert.match(await chatText(acc), /模拟演练通道/)

  // 2) 只往 a0 发一条消息：流式回复出现在 a0，不进其他列
  await setText('a0', '第一行\n```js\nconst n = 1\n```')
  await run("document.querySelector('.chat-col[data-account=\"a0\"] .chat-send').click()")
  await wait(1800)
  const a0 = await chatText('a0')
  assert.match(a0, /模拟演练回复/)
  assert.match(a0, /第一行/)
  assert.match(a0, /const n = 1/)
  assert.match(a0, /这条回复只存在于本机模拟通道/)
  assert.ok(!/本轮回复结束|同步历史|在线/.test(a0), '聊天列不应显示在线/本轮回复结束/同步历史')
  for (const acc of ['a1', 'a3']) {
    const text = await chatText(acc)
    assert.doesNotMatch(text, /第一行|模拟演练回复/)
  }

  // 3) 草稿按账号保留：切组再回来不丢，也不串号
  await setText('a1', '草稿留住我')
  await wait(200)
  await run("document.querySelectorAll('.tab')[1].click()")
  await wait(600)
  // 切到空组：没有列要显示，不保留网页
  assert.deepEqual(await pages(), [])
  await run("document.querySelectorAll('.tab')[0].click()")
  await wait(800)
  assert.deepEqual(await pages(), ['a2'])
  const draft1 = await run("document.querySelector('.chat-col[data-account=\"a1\"] .chat-input').value")
  assert.equal(draft1, '草稿留住我')
  assert.equal(await run("document.querySelector('.chat-col[data-account=\"a0\"] .chat-input').value"), '')
  // 切组回来聊天记录仍在（主进程保留会话，重新进入时同步历史）
  assert.match(await chatText('a0'), /模拟演练回复/)

  // 4) 列菜单切回完整网页：a3 生成 webview；切回轻量聊天后卸载并恢复聊天列
  await columnMenu('a3', '打开完整网页')
  await checkPages(['a2', 'a3'], 2600)
  assert.deepEqual(await chatCols(), ['a0', 'a1'])
  await columnMenu('a3', '轻量聊天')
  await checkPages(['a2'], 2600)
  assert.deepEqual(await chatCols(), ['a0', 'a1', 'a3'])

  // 5) 设置里关闭轻量聊天总开关：所有账号回到完整网页；重新开启后恢复聊天列
  win.webContents.send('ui:openSettings')
  await wait(300)
  await clickSeg('轻量聊天（试验，P0）', '关闭')
  await run("document.querySelector('.set-close').click()")
  await checkPages(['a0', 'a1', 'a2', 'a3'], 3200)
  assert.deepEqual(await chatCols(), [])

  win.webContents.send('ui:openSettings')
  await wait(300)
  await clickSeg('轻量聊天（试验，P0）', '开启')
  await run("document.querySelector('.set-close').click()")
  await checkPages(['a2'], 3200)
  assert.deepEqual(await chatCols(), ['a0', 'a1', 'a3'])

  // 6) 轻量通道选「关闭」：聊天列明确显示未启用原因，不伪造内容
  win.webContents.send('ui:openSettings')
  await wait(300)
  await clickSeg('轻量通道', '关闭')
  await run("document.querySelector('.set-close').click()")
  await wait(800)
  const off = await chatText('a0')
  assert.match(off, /当前未启用轻量聊天通道/)
  assert.doesNotMatch(off, /模拟演练会话/)

  win.webContents.send('ui:openSettings')
  await wait(300)
  await clickSeg('轻量通道', '模拟演练')
  await run("document.querySelector('.set-close').click()")
  await wait(1000)
  assert.match(await chatText('a0'), /模拟演练会话/)

  // 7) 整组批量切换：有草稿的账号默认跳过并在确认框里说明原因
  assert.equal(await run("document.querySelector('.chat-col[data-account=\"a1\"] .chat-input').value"), '草稿留住我')
  await groupMenu('本组打开完整网页')
  const skipMsg = dialogs.find((m) => m.includes('默认跳过'))
  assert.ok(skipMsg, '应弹出带跳过原因的确认')
  assert.match(skipMsg, /「a1」有未发送草稿/)
  await checkPages(['a0', 'a2', 'a3'], 2800)
  assert.deepEqual(await chatCols(), ['a1'])

  // 反向：整组切到轻量聊天（a2 原本是网页，也一并切过来），无保护内容全部切换
  await groupMenu('本组切到轻量聊天')
  await checkPages([], 2800)
  assert.deepEqual(await chatCols(), ['a0', 'a1', 'a2', 'a3'])

  // 收尾：没有残留 webview / 账号网页进程
  assert.equal(webContents.getAllWebContents().filter((w) => w.getType() === 'webview').length, 0)
  console.log('PASS')
  app.exit(0)
}).catch((e) => {
  console.error(e)
  app.exit(1)
})
