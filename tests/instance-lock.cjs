// 单实例/同数据目录保护回归（隔离 userData；不触真实账号网络）
const { app, BrowserWindow } = require('electron')
const { mkdtempSync, writeFileSync, readFileSync, existsSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { spawn } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')

const path = mkdtempSync(join(tmpdir(), 'muse-inst-'))
process.env.MUSE_PANEL_USER_DATA = path
delete process.env.ELECTRON_RENDERER_URL

writeFileSync(join(path, 'config.json'), JSON.stringify({
  window: { width: 1100, height: 760, activeTabId: 't1' },
  tabs: [{ id: 't1', name: 'T1', accountIds: [] }],
  accounts: {},
  rules: { usage: { intervalMin: 0 }, lightChat: { enabled: true, channel: 'simulated' }, perf: { memoryMode: 2, warmPoolSize: -1 } }
}))

const mainPath = join(__dirname, '../out/main/index.js')
const helper = (dir) => {
  const p = join(dir, `launch-${Date.now()}-${Math.random().toString(36).slice(2)}.cjs`)
  writeFileSync(p, `require(${JSON.stringify(mainPath)})\n`)
  return p
}
const spawnElectron = (scriptPath, userData, extraEnv = {}) =>
  spawn(process.execPath, [scriptPath], {
    env: { ...process.env, ...extraEnv, MUSE_PANEL_USER_DATA: userData },
    stdio: ['ignore', 'pipe', 'pipe']
  })
const waitExit = (child, ms = 10000) =>
  Promise.race([
    new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))),
    wait(ms).then(() => ({ timeout: true }))
  ])
const waitFor = async (fn, ms = 5000, step = 80) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (await fn()) return true } catch {}
    await wait(step)
  }
  return false
}
const waitValue = async (fn, ms = 5000, step = 80) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v } catch {}
    await wait(step)
  }
  return null
}

setTimeout(() => { console.log('TIMEOUT'); app.exit(3) }, 60000)

require(mainPath)

app.whenReady().then(async () => {
  const win = await waitValue(() => BrowserWindow.getAllWindows()[0], 5000, 50)
  assert.ok(win, '主窗口未创建')

  // 1) 同目录二次启动：第二个进程应快速退出，主窗口被聚焦/从最小化恢复
  try { win.minimize() } catch {}
  await wait(250)
  const sameChild = spawnElectron(helper(path), path)
  let sameOut = ''
  sameChild.stdout.on('data', (d) => (sameOut += d))
  const sameExit = await waitExit(sameChild, 8000)
  assert.equal(sameExit.timeout, undefined, '同目录第二实例未退出')
  assert.equal(sameExit.code, 0, `同目录第二实例退出码异常: ${JSON.stringify(sameExit)} ${sameOut.slice(0, 200)}`)
  assert.ok(await waitFor(() => !win.isDestroyed() && !win.isMinimized(), 3000, 80), '主窗口应从最小化恢复/聚焦')

  // 2) 不同隔离数据目录：可以独立启动（不误报同目录冲突）
  const otherDir = mkdtempSync(join(tmpdir(), 'muse-inst-other-'))
  const otherChild = spawnElectron(helper(otherDir), otherDir)
  let otherErr = ''
  otherChild.stderr.on('data', (d) => (otherErr += d))
  await wait(1500)
  assert.equal(otherChild.exitCode, null, `不同数据目录不应被拒绝: ${otherErr.slice(0, 200)}`)
  otherChild.kill('SIGTERM')
  await waitExit(otherChild, 3000)

  // 3) 不参与新锁的同目录旧版进程：通过进程表识别冲突，提示前不读/写 config.json
  const legacyDir = mkdtempSync(join(tmpdir(), 'muse-inst-legacy-'))
  const dummy = spawn('python3', ['-c', 'import time; time.sleep(30)', `--user-data-dir=${legacyDir}`], { stdio: 'ignore' })
  await wait(250)
  const marker = join(legacyDir, 'conflict.json')
  const conflictChild = spawnElectron(helper(legacyDir), legacyDir, { MUSE_PANEL_INSTANCE_CONFLICT_MARKER: marker })
  const conflictExit = await waitExit(conflictChild, 8000)
  assert.equal(conflictExit.timeout, undefined, '同目录旧版冲突进程未退出')
  assert.ok(existsSync(marker), '应写出冲突提示标记')
  const conflict = JSON.parse(readFileSync(marker, 'utf8'))
  assert.ok(conflict.conflicts.some((c) => c.pid === dummy.pid || c.matchedPid === dummy.pid), JSON.stringify(conflict))
  assert.match(conflict.message, /同一数据目录/)
  assert.equal(existsSync(join(legacyDir, 'config.json')), false, '冲突路径不得初始化/改写 config.json')
  dummy.kill('SIGKILL')
  await waitExit(dummy, 2000)
  await wait(300)

  // 4) 异常退出（SIGKILL）后重开：陈旧锁不影响再次启动
  const crashDir = mkdtempSync(join(tmpdir(), 'muse-inst-crash-'))
  const first = spawnElectron(helper(crashDir), crashDir)
  await wait(1500)
  assert.equal(first.exitCode, null, '首次启动应存活')
  first.kill('SIGKILL')
  await waitExit(first, 2000)
  await wait(200)
  const reopen = spawnElectron(helper(crashDir), crashDir)
  let reopenErr = ''
  reopen.stderr.on('data', (d) => (reopenErr += d))
  await wait(1500)
  assert.equal(reopen.exitCode, null, `异常退出后重开失败: ${reopenErr.slice(0, 200)}`)
  reopen.kill('SIGTERM')
  await waitExit(reopen, 3000)

  console.log('PASS')
  app.exit(0)
}).catch((e) => {
  console.error('FAIL', e)
  app.exit(1)
})
