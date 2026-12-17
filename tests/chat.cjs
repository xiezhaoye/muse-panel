// npm run build && node_modules/.bin/electron tests/chat.cjs
// 固定轻量聊天模式端到端：全部账号默认轻量、无网页 WebView、草稿、休眠/工作、设置项精简、菜单无网页模式
const { app, BrowserWindow, webContents, dialog } = require('electron')
const { mkdtempSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')

const dialogs = []
dialog.showMessageBox = async (_win, opts) => {
  dialogs.push(opts.message)
  return { response: 1, checkboxChecked: false }
}

const path = mkdtempSync(join(tmpdir(), 'muse-chat-'))
process.env.MUSE_PANEL_USER_DATA = path
delete process.env.ELECTRON_RENDERER_URL

writeFileSync(join(path, 'config.json'), JSON.stringify({
  window: { width: 1900, height: 1000, activeTabId: 'one' },
  tabs: [
    { id: 'one', name: 'One', accountIds: ['a0', 'a1', 'a2', 'a3'] },
    { id: 'two', name: 'Two', accountIds: [] }
  ],
  accounts: Object.fromEntries(['a0', 'a1', 'a2', 'a3'].map((id) => [id, { id, name: id }])),
  rules: {
    usage: { intervalMin: 0 },
    lightChat: { enabled: true, channel: 'simulated' },
    perf: { memoryMode: 2, warmPoolSize: -1 }
  }
}))

app.on('session-created', (ses) => {
  ses.protocol.handle('https', () => new Response('<meta charset="utf-8">', { headers: { 'Content-Type': 'text/html' } }))
})

require('../out/main/index.js')

app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0]
  const run = (js) => win.webContents.executeJavaScript(js)
  const visibleChatCols = () => run("Array.from(document.querySelectorAll('.chat-col')).filter(e => e.offsetParent !== null).map(e => e.dataset.account).sort()")
  const webviewCount = () => webContents.getAllWebContents().filter((w) => w.getType() === 'webview').length
  const waitFor = async (fn, ms = 12000, label = '') => {
    const end = Date.now() + ms
    for (;;) {
      const v = await fn()
      if (v) return v
      if (Date.now() > end) throw new Error('timeout: ' + label)
      await wait(150)
    }
  }
  const setText = (acc, text) => run(`(() => {
    const el = document.querySelector('.chat-col[data-account="${acc}"] .chat-input')
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    set.call(el, ${JSON.stringify(text)})
    el.dispatchEvent(new Event('input', { bubbles: true }))
    return el.value
  })()`)
  const chatText = (acc) => run(`document.querySelector('.chat-col[data-account="${acc}"]')?.innerText || ''`)
  const columnMenu = async (name, labelIncludes) => {
    await run(`(() => {
      const col = Array.from(document.querySelectorAll('.column')).find(c => c.querySelector('.title')?.textContent === ${JSON.stringify(name)})
      col.querySelector('.gear').click()
      return true
    })()`)
    await wait(200)
    const labels = await run(`Array.from(document.querySelectorAll('.column .menu .menu-item')).map(b => b.innerText)`)
    if (labelIncludes === null) return labels
    const ok = await run(`(() => {
      const col = Array.from(document.querySelectorAll('.column')).find(c => c.querySelector('.title')?.textContent === ${JSON.stringify(name)})
      const item = Array.from(col.querySelectorAll('.menu-item')).find(b => b.innerText.includes(${JSON.stringify(labelIncludes)}))
      if (!item) return false
      item.click()
      return true
    })()`)
    assert.equal(ok, true, 'menu item not found: ' + labelIncludes)
  }

  // 1) 旧配置没有 viewMode 也全部默认轻量聊天，不创建任何账号网页
  assert.ok(await waitFor(async () => JSON.stringify(await visibleChatCols()) === JSON.stringify(['a0', 'a1', 'a2', 'a3']), 15000, '4 列聊天'))
  await wait(500)
  assert.equal(webviewCount(), 0, '不得创建账号网页')
  for (const acc of ['a0', 'a1', 'a3']) assert.match(await chatText(acc), /模拟演练通道/)

  // 2) 发送只进入本账号列；聊天列不再显示在线/本轮回复结束/同步历史
  await setText('a0', '第一行\n```js\nconst n = 1\n```')
  await run("document.querySelector('.chat-col[data-account=\"a0\"] .chat-send').click()")
  await wait(1800)
  const a0 = await chatText('a0')
  assert.match(a0, /模拟演练回复/)
  assert.match(a0, /const n = 1/)
  assert.ok(!/本轮回复结束|同步历史|在线/.test(a0), '聊天列不应显示在线/本轮回复结束/同步历史')
  for (const acc of ['a1', 'a3']) assert.doesNotMatch(await chatText(acc), /第一行|模拟演练回复/)

  // 3) 草稿切组不丢，切组始终没有网页
  await setText('a1', '草稿留住我')
  await wait(150)
  await run("document.querySelectorAll('.tab')[1].click()")
  await wait(400)
  assert.equal(webviewCount(), 0)
  await run("document.querySelectorAll('.tab')[0].click()")
  await wait(500)
  assert.equal(webviewCount(), 0)
  assert.equal(await run("document.querySelector('.chat-col[data-account=\"a1\"] .chat-input').value"), '草稿留住我')
  assert.equal(await run("document.querySelector('.chat-col[data-account=\"a0\"] .chat-input').value"), '')
  assert.match(await chatText('a0'), /模拟演练回复/)

  // 4) 列菜单：已无网页/轻量切换与固定页面；有登录入口；菜单更宽更大气
  const menuInfo = await run(`(() => {
    const col = Array.from(document.querySelectorAll('.column')).find(c => c.querySelector('.title')?.textContent === 'a2')
    col.querySelector('.gear').click()
    return true
  })()`)
  void menuInfo
  await wait(200)
  const menuLabels = await run("Array.from(document.querySelectorAll('.column .menu .menu-item')).map(b => b.innerText)")
  assert.ok(!menuLabels.some((t) => t.includes('打开完整网页') || t.includes('轻量聊天')), '列菜单不应再有网页/轻量模式切换')
  assert.ok(!menuLabels.some((t) => t.includes('固定页面') || t.includes('取消固定')), '固定页面已移除')
  assert.ok(!menuLabels.some((t) => t.includes('登录 Muse 账号')), '已登录账号菜单不再显示登录入口')
  assert.equal(await run("!!document.querySelector('.column .menu input[type=date]')"), false, '重置日期应为显示栏而非输入框')
  assert.equal(await run("!!document.querySelector('.column .menu .menu-value')"), true, '重置日期显示栏存在')
  const menuWidth = await run("document.querySelector('.column .menu').getBoundingClientRect().width")
  assert.ok(menuWidth >= 280, `单列菜单应加宽，实际 ${menuWidth}`)
  await run("document.querySelector('.column .gear.on').click()")
  // 休眠 → 工作恢复；全程不产生网页
  await columnMenu('a3', '休眠')
  await wait(400)
  await columnMenu('a3', '工作')
  await wait(600)
  assert.equal(webviewCount(), 0)
  assert.ok(await waitFor(async () => (await visibleChatCols()).includes('a3'), 5000, '工作后恢复聊天列'))

  // 5) 设置通用：内存模式/后台保留/内存预算/轻量聊天/轻量通道 已删除，定时刷新额度保留
  win.webContents.send('ui:openSettings')
  await wait(300)
  const settingLabels = await run("Array.from(document.querySelectorAll('.set-row-label')).map(e => e.textContent || '')")
  for (const removed of ['内存模式', '后台保留页面', '内存预算', '轻量聊天', '轻量通道']) {
    assert.ok(!settingLabels.some((t) => t.includes(removed)), `设置里应删除：${removed}`)
  }
  assert.ok(settingLabels.some((t) => t.includes('定时刷新额度')))
  assert.ok(settingLabels.some((t) => t.includes('当前 App 内存占用')), '通用中应列出当前 App 内存占用')
  assert.ok(await waitFor(async () => (await run("document.querySelector('.set-main').innerText")).includes('主进程'), 5000, '内存进程列表'), '应列出进程内存明细')
  const settingsText = await run("document.querySelector('.set-main').innerText")
  assert.ok(settingsText.includes('进程工作集合计（MiB）'), '设置页应标注进程工作集合计（MiB）')
  assert.ok(/更新时间 \d{2}:\d{2}:\d{2}/.test(settingsText), '设置页应显示采样更新时间')
  assert.ok(settingsText.includes('可见列') && settingsText.includes('在线') && settingsText.includes('订阅'), '设置页应区分可见列/在线/订阅数')
  assert.ok(!/\n\d+ MB\b/.test(settingsText), '设置页进程值应使用 MiB')
  const settingsWidth = await run("document.querySelector('.set-window').getBoundingClientRect().width")
  assert.ok(settingsWidth >= 820, `设置窗口应更宽，实际 ${settingsWidth}`)
  await run("document.querySelector('.set-close').click()")

  // 6) 分组右键不再有「本组切到轻量聊天/本组打开完整网页」
  await run("(() => { const tab = document.querySelectorAll('.tab')[0]; tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 })); })()")
  await wait(200)
  const groupMenu = await run("Array.from(document.querySelectorAll('.ctxmenu .menu-item')).map(b => b.innerText)")
  assert.ok(!groupMenu.some((t) => t.includes('本组切到轻量聊天') || t.includes('本组打开完整网页')), '分组右键不应再有网页/轻量切换')
  await run("document.body.click()")

  // 7) 新增账号：自动弹出独立登录窗口（不产生账号网页列），关闭后轻量列自动接线
  await run("document.querySelector('.add-account').click()")
  const loginWin = await waitFor(() => BrowserWindow.getAllWindows().find((w) => w !== win), 6000, '新增账号登录窗口')
  assert.ok(loginWin, '应打开独立登录窗口')
  assert.equal(webviewCount(), 0, '登录窗口不是列内账号网页 WebView')
  loginWin.close()
  await wait(600)
  assert.equal(webviewCount(), 0)
  assert.ok(await waitFor(async () => (await visibleChatCols()).length === 5, 6000, '新增账号轻量列'))

  assert.equal(webviewCount(), 0)
  console.log('PASS')
  app.exit(0)
}).catch((e) => { console.error(e); app.exit(1) })
