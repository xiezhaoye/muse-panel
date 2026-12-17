// P3 UI 回归：生成物预览/下载（模拟演练合成资源）、选项点击、审批条独立官方网页入口
// npm run build && node_modules/.bin/electron tests/p3.cjs（隔离数据目录与模拟通道，不触真实账号）
const { app, BrowserWindow, clipboard, dialog } = require('electron')
const { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')

const path = mkdtempSync(join(tmpdir(), 'muse-p3-'))
const savePath = join(path, 'saved-demo.md')
process.env.MUSE_PANEL_USER_DATA = path
delete process.env.ELECTRON_RENDERER_URL

dialog.showSaveDialog = async () => ({ canceled: false, filePath: savePath })

writeFileSync(
  join(path, 'config.json'),
  JSON.stringify({
    window: { width: 1400, height: 950, activeTabId: 't1' },
    tabs: [{ id: 't1', name: 'T1', accountIds: ['a0'] }],
    accounts: { a0: { id: 'a0', name: 'A0', viewMode: 'chat' } },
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
  const waitFor = async (fn, ms = 8000, step = 100) => {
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
  const send = async (text) => {
    await setText(text)
    await run(`document.querySelector('${col} .chat-send').click()`)
  }

  assert.ok(await waitFor(async () => (await run(`document.querySelectorAll('.chat-col').length`)) === 1, 12000), '聊天列未加载')
  await wait(400)

  // 1) 生成物资源：Markdown 正文预览 + 复制、图片预览灯箱、下载保存
  await send('演示资源')
  assert.ok(await waitFor(async () => (await run(`document.querySelector('${col} .chat-md-card')?.innerText || ''`)).includes('演练说明'), 5000), 'Markdown 资源预览未加载')
  assert.ok(await waitFor(async () => await run(`!!document.querySelector('${col} .chat-attach-image img')`), 5000), '图片资源预览未加载')
  const imgSrc = await run(`document.querySelector('${col} .chat-attach-image img').src`)
  assert.ok(imgSrc.startsWith('data:image/png;base64,'), '图片应以 data URL 预览')
  // Markdown 复制
  await run(`Array.from(document.querySelectorAll('${col} .chat-md-card .chat-copy-btn')).find(b => b.textContent === '复制').click()`)
  await wait(150)
  assert.ok((await clipboard.readText()).includes('演练说明'), 'Markdown 复制按钮应复制正文')
  // 图片灯箱
  await run(`document.querySelector('${col} .chat-attach-imgbtn').click()`)
  assert.ok(await waitFor(async () => await run(`!!document.querySelector('.chat-lightbox')`), 2000), '点击图片应打开灯箱')
  await run(`document.querySelector('.chat-lightbox-close').click()`)
  assert.ok(await waitFor(async () => await run(`!document.querySelector('.chat-lightbox')`), 2000), '关闭灯箱')
  // 下载
  await run(`Array.from(document.querySelectorAll('${col} .chat-md-card .chat-copy-btn')).find(b => b.textContent === '下载').click()`)
  assert.ok(await waitFor(async () => existsSync(savePath), 4000), '下载应写出文件')
  assert.ok(readFileSync(savePath, 'utf8').includes('演练说明'), '下载内容应与预览一致')
  rmSync(savePath, { force: true })
  await wait(1300)

  // 2) 选项卡片：点击选项按选项文字发送普通消息
  await send('选项')
  assert.ok(await waitFor(async () => (await run(`document.querySelectorAll('${col} .chat-option-btn').length`)) >= 2, 5000), '选项卡片未渲染')
  const labels = await run(`Array.from(document.querySelectorAll('${col} .chat-option-btn')).map(b => b.innerText.trim())`)
  assert.deepEqual(labels.slice(0, 2), ['方案甲', '方案乙'])
  await run(`Array.from(document.querySelectorAll('${col} .chat-option-btn')).find(b => b.innerText.includes('方案甲')).click()`)
  assert.ok(await waitFor(async () => (await run(`Array.from(document.querySelectorAll('${col} .chat-msg.user')).some(e => e.innerText.includes('方案甲'))`)), 4000), '点击选项应作为用户消息发送')
  await wait(1300)

  // 3) 卡片链接与复杂交互降级提示（不点击打开外链/官方窗口）
  await send('链接')
  assert.ok(await waitFor(async () => await run(`!!document.querySelector('${col} .chat-attach-link')`), 5000), '卡片链接列表未渲染')
  const linkText = await run(`document.querySelector('${col} .chat-attach-link').innerText`)
  assert.ok(linkText.includes('示例链接') && linkText.includes('example.com'), '应显示链接标题与域名')
  const complexText = await run(`document.querySelector('${col} .chat-attach-complex')?.innerText || ''`)
  assert.ok(complexText.includes('复杂交互卡片'), '复杂卡片应显示降级说明')
  assert.ok(complexText.includes('打开官方网页'), '复杂卡片应提供官方网页入口')
  await wait(1300)

  // 4) 审批条：显示等待审批与独立官方网页入口按钮（不自动审批）
  await send('审批')
  assert.ok(await waitFor(async () => await run(`!!document.querySelector('${col} .chat-approval-bar')`), 5000), '审批条未显示')
  const approvalText = await run(`document.querySelector('${col} .chat-approval-bar').innerText`)
  assert.ok(approvalText.includes('等待审批'), '应显示等待审批')
  assert.ok(approvalText.includes('打开官方网页处理'), '应提供独立官方网页入口')
  assert.equal(await run(`!!document.querySelector('${col} .chat-approval-bar .chat-approval-btn')`), true)

  // 5) 组名右键菜单：点击主界面（背景遮罩）应收起菜单
  await run(`document.querySelector('.tab').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 90, clientY: 160 }))`)
  assert.ok(await waitFor(async () => await run(`!!document.querySelector('.ctxmenu')`), 2500), '组名右键菜单未弹出')
  await run(`document.querySelector('.ctx-backdrop').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`)
  assert.ok(await waitFor(async () => await run(`!document.querySelector('.ctxmenu')`), 2500), '点击主界面后组名右键菜单应收起')

  console.log('PASS')
  app.exit(0)
}).catch((e) => {
  console.error('FAIL', e)
  app.exit(1)
})
