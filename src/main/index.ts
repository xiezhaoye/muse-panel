import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  session,
  shell,
  webContents
} from 'electron'
import { basename, extname, join } from 'node:path'
import { appendFileSync, mkdirSync } from 'node:fs'
import { stat, writeFile } from 'node:fs/promises'
import {
  configPath,
  flushConfig,
  getConfig,
  loadConfig,
  onConfigChange,
  reloadFromDisk,
  setConfig,
  updateConfig
} from './config'
import { appendUsageLog, initUsageQueue, refreshUsage, saveUsage, usageQueueState } from './usage'
import { ChatManager } from './chat/manager'
import { SimulatedChatTransport } from './chat/simulated'
import { LightweightChatTransport } from './chat/lightweight/transport'
import { findOtherUserDataInstances } from './instanceLock'
import { createFileIdentityStore } from './chat/identityStore'
import { RESOURCE_LIMITS, sanitizeFileName } from './chat/lightweight/media'
import { effectiveViewMode } from '../shared/chat'
import { checkForUpdates, initUpdater, installUpdate, pendingUpdateVersion } from './updater'
import { startAuthKeepalive, stopAuthKeepalive } from './authKeepalive'
import type { AppConfig, MetricsSnapshot, ProcMetric } from '../shared/types'
import { usageScrapeScript, type UsageReadResult, type UsageStructured } from '../shared/usage-read'

// UA 归一化：去掉 Electron/x.y.z 和应用名，网站看到的就是普通 Chrome。
// 对所有 session（包括每个 persist:muse-* partition）生效。
app.userAgentFallback = app.userAgentFallback.replace(/\s(Electron|MusePanel|muse-panel)\/\S+/gi, '')

// 测试用：MUSE_PANEL_USER_DATA 指定独立的数据目录，不碰正式配置和登录态
if (process.env.MUSE_PANEL_USER_DATA) app.setPath('userData', process.env.MUSE_PANEL_USER_DATA)

const ALLOWED_POPUP_HOSTS = /(^|\.)(muse\.ai|meta\.com|facebook\.com|metaaivm\.com|accountscenter\.meta\.com)$/i

let win: BrowserWindow | null = null
// 轻量聊天（P0-B）：主进程会话管理器，渲染层只通过受限 IPC 交互
let chat: ChatManager | null = null
const loginWindows = new Map<string, BrowserWindow>()
const loginPromises = new Map<string, Promise<void>>()

function musePreloadPath(): string {
  return join(__dirname, '../preload/muse.js')
}

function createWindow(cfg: AppConfig): void {
  win = new BrowserWindow({
    width: cfg.window.width,
    height: cfg.window.height,
    x: cfg.window.x,
    y: cfg.window.y,
    minWidth: 900,
    minHeight: 600,
    title: 'Muse Panel',
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#f6f6f4',
    webPreferences: {
      preload: join(__dirname, '../preload/panel.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true
    }
  })

  // 只允许本应用创建 muse 账号 webview，并强制安全参数
  win.webContents.on('will-attach-webview', (event, prefs, params) => {
    const partition = params.partition ?? ''
    if (!partition.startsWith('persist:muse-') || !/^https:\/\/([a-z0-9-]+\.)*muse\.ai\//.test(params.src)) {
      event.preventDefault()
      return
    }
    prefs.preload = musePreloadPath()
    prefs.contextIsolation = true
    prefs.nodeIntegration = false
    prefs.sandbox = true
    delete (prefs as Record<string, unknown>).preloadURL
  })

  win.webContents.on('did-attach-webview', (_e, wc) => {
    wc.setWindowOpenHandler(({ url }) => {
      try {
        const host = new URL(url).hostname
        if (ALLOWED_POPUP_HOSTS.test(host)) return { action: 'allow' } // 登录弹窗与同站链接，沿用同一 partition
      } catch {}
      shell.openExternal(url)
      return { action: 'deny' }
    })
  })

  const saveBounds = (): void => {
    if (!win) return
    const b = win.getBounds()
    updateConfig((c) => {
      c.window.width = b.width
      c.window.height = b.height
      c.window.x = b.x
      c.window.y = b.y
    })
  }
  win.on('resized', saveBounds)
  win.on('moved', saveBounds)
  win.on('minimize', () => send('window:minimized', true))
  win.on('restore', () => send('window:minimized', false))
  win.on('closed', () => {
    win = null
    // #7：macOS 关窗后进程常驻，释放轻量聊天的订阅与连接（窗口重开后按需重新绑定）
    chat?.suspendAll()
  })

  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else win.loadFile(join(__dirname, '../renderer/index.html'))
}

function buildMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: 'about', label: `关于 ${app.name}` },
        { type: 'separator' },
        // 设置入口放在标准位置（应用菜单里，⌘,）
        { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => send('ui:openSettings') },
        { type: 'separator' },
        { role: 'hide', label: `隐藏 ${app.name}` },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: `退出 ${app.name}` }
      ]
    },
    { role: 'editMenu' }, // 没有它，webview 里 ⌘C/⌘V 不可用
    {
      label: '面板',
      submenu: [
        // 下载完成后这里会变成「重启并安装更新（x.y.z）」，点击即安装
        { label: '检查更新…', click: () => void checkForUpdates(true) },
        ...(pendingUpdateVersion()
          ? [{ label: `重启并安装更新（${pendingUpdateVersion()}）`, click: () => void installUpdate() }]
          : []),
        { type: 'separator' as const },
        { label: '打开配置文件', click: () => shell.openPath(configPath()) },
        { label: '在 Finder 中显示配置', click: () => shell.showItemInFolder(configPath()) },
        {
          label: '重新加载配置（改完 JSON 后）',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: () => {
            try {
              reloadFromDisk()
            } catch (e) {
              dialog.showErrorBox('配置文件有误', String(e))
            }
          }
        },
        { type: 'separator' },
        { role: 'reload', label: '重载面板界面' },
        { role: 'toggleDevTools' }
      ]
    },
    { role: 'windowMenu' }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}


function send(channel: string, ...args: unknown[]): void {
  win?.webContents.send(channel, ...args)
}

// webContentsId → 账号名，只用于开发者内存面板（app.getAppMetrics 只给 pid）
const wcIdToAccount = new Map<number, string>()

// 这些账号的页面读完之后关不掉设置面板，改用离屏窗口读（重启应用后重试热路径）
const liveBlocked = new Set<string>()

function collectMetrics(): MetricsSnapshot {
  const byPid = new Map<number, string>()
  for (const [wcId, accountId] of wcIdToAccount) {
    const pid = webContents.fromId(wcId)?.getOSProcessId()
    if (pid) byPid.set(pid, accountId)
  }
  // 保留原始 KiB 值，先求和再换算 MiB；不要先四舍五入每个进程再加总
  const processes: ProcMetric[] = app
    .getAppMetrics()
    .map((m) => {
      const memKB = Math.max(0, Math.round(m.memory?.workingSetSize ?? 0))
      return {
        pid: m.pid,
        kind: m.type,
        ...(byPid.get(m.pid) ? { account: byPid.get(m.pid) } : {}),
        memKB,
        memMB: memKB / 1024,
        cpu: Math.round(m.cpu?.percentCPUUsage ?? 0)
      }
    })
    .sort((a, b) => b.memKB - a.memKB)
  const totalMemKB = processes.reduce((s, r) => s + r.memKB, 0)
  const stats = chat?.stats() ?? { tracked: 0, visible: 0, online: 0, subscribed: 0 }
  return {
    capturedAt: Date.now(),
    processes,
    processCount: processes.length,
    totalMemKB,
    totalMemMB: totalMemKB / 1024,
    visibleChatColumns: stats.visible,
    onlineChatColumns: stats.online,
    activeSubscriptions: stats.subscribed,
    trackedAccounts: stats.tracked,
    ...(chat ? { chatPerf: chat.perfStats() } : {})
  }
}

/** 开发模式下每 15 秒在终端打一张内存表：谁在吃内存，一眼可见 */
function startDevMetrics(): void {
  setInterval(() => {
    const m = collectMetrics()
    const pages = m.processes.filter((r) => r.account)
    console.log(
      `[diag] 进程工作集合计 ${m.totalMemMB.toFixed(1)} MiB · ${m.processCount} 个进程 · 页面 ${pages.length} 个 ${(
        pages.reduce((s, r) => s + r.memKB, 0) / 1024
      ).toFixed(1)} MiB · 可见列 ${m.visibleChatColumns} · 在线 ${m.onlineChatColumns} · 订阅 ${m.activeSubscriptions} · CPU ${m.processes.reduce((s, r) => s + r.cpu, 0)}%`
    )
    console.table(m.processes.map((r) => ({ who: r.account ?? r.kind, pid: r.pid, MiB: +(r.memKB / 1024).toFixed(1), cpu: r.cpu })))
  }, 15_000)
}


// 更新器需要：给界面发进度、按待安装状态重建菜单、拿到窗口设进度条

function registerIpc(): void {
  // 侧栏收拢时隐藏左上角红绿灯，避免压在第一列列头上
  ipcMain.on('window:trafficLights', (_e, visible: boolean) => win?.setWindowButtonVisibility(visible))
  ipcMain.handle('config:get', () => getConfig())
  ipcMain.handle('config:set', (_e, next: AppConfig) => setConfig(next))
  ipcMain.handle('config:path', () => configPath())
  ipcMain.handle('paths:musePreload', () => `file://${musePreloadPath()}`)
  // 设置窗口用：当前版本 / 检查更新 / 安装已下载的更新 / 查询是否有待安装版本
  ipcMain.handle('app:version', () => app.getVersion())
  ipcMain.handle('update:check', () => checkForUpdates(true))
  ipcMain.handle('update:install', () => installUpdate())
  ipcMain.handle('update:pending', () => pendingUpdateVersion())
  // 冷路径：账号页面没在跑时，开离屏窗口读
  ipcMain.handle('usage:refresh', (_e, id: string) => refreshUsage(id))
  // 热路径：渲染层让 preload 在常驻页面里读完了，交回来落盘
  ipcMain.handle(
    'usage:save',
    (_e, id: string, raw: string | undefined, bars: number[] | undefined, structured: UsageStructured | undefined) =>
      saveUsage(id, raw, bars ?? [], structured)
  )
  ipcMain.handle('usage:queueState', () => usageQueueState())
  // 热路径：在已加载的账号页面里直接读（主世界执行，能读 React fiber；读完自己把面板遮着关掉）
  ipcMain.handle('usage:readLive', async (_e, accountId: string): Promise<UsageReadResult> => {
    const wcId = [...wcIdToAccount].find(([, acc]) => acc === accountId)?.[0]
    const wc = wcId ? webContents.fromId(wcId) : null
    if (!wc) {
      appendUsageLog({ account: getConfig().accounts[accountId]?.name, via: 'live-skip', reason: 'no-webcontents', wcId: wcId ?? null, known: wcIdToAccount.size })
      return { error: '该账号页面未就绪' }
    }
    if (liveBlocked.has(accountId)) {
      appendUsageLog({ account: getConfig().accounts[accountId]?.name, via: 'live-skip', reason: 'blocked' })
      return { error: '改用离屏窗口' }
    }
    const code = usageScrapeScript(getConfig().rules.usage, {
      readyTimeoutMs: 3000,
      settleMs: 0,
      invisible: true
    })
    const t0 = Date.now()
    try {
      const r = (await wc.executeJavaScript(code)) as UsageReadResult
      appendUsageLog({
        account: getConfig().accounts[accountId]?.name,
        ok: !!(r.raw || r.structured),
        error: r.error ?? null,
        ms: Date.now() - t0,
        via: 'live',
        ...(r.leftover ? { leftover: true } : {})
      })
      // 有些布局里 muse 的设置页没有关闭按钮：先把这一页恢复成聊天，之后这个账号改走离屏窗口
      if (r.leftover) {
        liveBlocked.add(accountId)
        wc.reload()
      }
      return r
    } catch (e) {
      appendUsageLog({
        account: getConfig().accounts[accountId]?.name,
        ok: false,
        error: String(e),
        ms: Date.now() - t0,
        via: 'live'
      })
      return { error: String(e) }
    }
  })
  // 开发者面板：每个页面实际占了多少内存
  ipcMain.on('diag:wcId', (_e, accountId: string, wcId: number) => {
    if (wcId > 0) wcIdToAccount.set(wcId, accountId)
    else for (const [id, acc] of wcIdToAccount) if (acc === accountId) wcIdToAccount.delete(id)
  })
  let capturing = false
  ipcMain.handle('page:preview', async (event, id: string) => {
    if (capturing || event.sender !== win?.webContents) return null
    const wcId = [...wcIdToAccount].find(([, account]) => account === id)?.[0]
    const wc = wcId && webContents.fromId(wcId)
    if (!wc || wc.hostWebContents !== event.sender) return null
    capturing = true
    try {
      const img = await wc.capturePage()
      return img.isEmpty() ? null : 'data:image/jpeg;base64,' + img.resize({ width: 360 }).toJPEG(55).toString('base64')
    } catch {
      return null
    } finally {
      capturing = false
    }
  })
  ipcMain.handle('diag:metrics', () => collectMetrics())
  ipcMain.handle('account:clearData', async (_e, id: string) => {
    chat?.remove(id)
    await session.fromPartition(`persist:muse-${id}`).clearStorageData()
    return true
  })
  // 独立登录窗口：用该账号的 persist:muse-<id> 分区登录 Muse；不是网页聊天模式，关闭后由轻量通道接管
  ipcMain.handle('account:openLogin', (e, rawId) => {
    if (e.sender !== win?.webContents) throw new Error('FORBIDDEN')
    const id = knownAccount(rawId)
    const existing = loginWindows.get(id)
    if (existing && !existing.isDestroyed()) {
      existing.show()
      existing.focus()
      return loginPromises.get(id) ?? Promise.resolve()
    }
    const acc = getConfig().accounts[id]
    const w = new BrowserWindow({
      width: 1080,
      height: 780,
      minWidth: 720,
      minHeight: 520,
      title: `登录 ${acc?.name ?? id}（完成后自动关闭返回面板）`,
      parent: win ?? undefined,
      webPreferences: {
        partition: `persist:muse-${id}`,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    })
    w.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const host = new URL(url).hostname
        if (ALLOWED_POPUP_HOSTS.test(host)) {
          return {
            action: 'allow',
            overrideBrowserWindowOptions: {
              width: 720,
              height: 760,
              parent: w,
              webPreferences: { partition: `persist:muse-${id}`, sandbox: true, contextIsolation: true, nodeIntegration: false }
            }
          }
        }
      } catch {}
      shell.openExternal(url)
      return { action: 'deny' }
    })
    loginWindows.set(id, w)
    const ses = session.fromPartition(`persist:muse-${id}`)
    let authTimer: ReturnType<typeof setInterval> | null = null
    let checking = false
    let closing = false
    const stopAuthWatch = (): void => {
      if (authTimer) {
        clearInterval(authTimer)
        authTimer = null
      }
    }
    const checkLoggedIn = async (): Promise<boolean> => {
      try {
        const res = await ses.fetch('https://muse.ai/api/auth/check', {
          method: 'POST',
          headers: { Origin: 'https://muse.ai', Referer: 'https://muse.ai/' },
          cache: 'no-store',
          signal: AbortSignal.timeout(5000)
        })
        if (res.status < 200 || res.status >= 300) return false
        const text = await res.text()
        let j: Record<string, unknown> | null = null
        try {
          j = JSON.parse(text) as Record<string, unknown>
        } catch {}
        const vid = j && (typeof j.viewer_id === 'string' ? j.viewer_id : typeof j.viewerId === 'string' ? j.viewerId : '')
        return !!(vid && vid.trim())
      } catch {
        return false
      }
    }
    // 登录完成后自动关闭登录窗口，回到 Panel（随后列会强制重新连接）
    authTimer = setInterval(() => {
      if (w.isDestroyed() || closing) {
        stopAuthWatch()
        return
      }
      if (checking) return
      checking = true
      void checkLoggedIn().then((ok) => {
        checking = false
        if (!ok || closing || w.isDestroyed()) return
        closing = true
        stopAuthWatch()
        setTimeout(() => {
          if (!w.isDestroyed()) w.close()
        }, 300)
      })
    }, 500)
    const promise = new Promise<void>((resolve) => {
      w.on('closed', () => {
        stopAuthWatch()
        if (loginWindows.get(id) === w) loginWindows.delete(id)
        loginPromises.delete(id)
        resolve()
      })
    })
    loginPromises.set(id, promise)
    void w.loadURL(getConfig().homeUrl || 'https://muse.ai/')
    return promise
  })
  // 独立的官方网页窗口（供登录、审批、核对等人工操作使用；不嵌入聊天列、不注入脚本、不自动审批）
  const officialWindows = new Map<string, BrowserWindow>()
  const openOfficialWindow = (id: string): void => {
    if (!getConfig().accounts[id]) throw new Error('UNKNOWN_ACCOUNT')
    const existing = officialWindows.get(id)
    if (existing && !existing.isDestroyed()) {
      existing.show()
      existing.focus()
      return
    }
    const w = new BrowserWindow({
      width: 1080,
      height: 860,
      title: `${getConfig().accounts[id]?.name ?? id} · 官方网页`,
      webPreferences: {
        partition: `persist:muse-${id}`,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    })
    w.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const host = new URL(url).hostname
        if (ALLOWED_POPUP_HOSTS.test(host)) {
          return {
            action: 'allow',
            overrideBrowserWindowOptions: {
              width: 720,
              height: 760,
              parent: w,
              webPreferences: { partition: `persist:muse-${id}`, sandbox: true, contextIsolation: true, nodeIntegration: false }
            }
          }
        }
      } catch {}
      shell.openExternal(url)
      return { action: 'deny' }
    })
    officialWindows.set(id, w)
    w.on('closed', () => {
      if (officialWindows.get(id) === w) officialWindows.delete(id)
      // 用户在官方网页处理完审批/核对后，轻量列重新同步一次（只读，不发送）
      try {
        void chat?.sync(id)
      } catch {}
    })
    void w.loadURL(getConfig().homeUrl || 'https://muse.ai/')
  }
  ipcMain.handle('account:openOfficial', (e, rawId) => {
    if (!win || e.sender !== win.webContents) throw new Error('FORBIDDEN')
    openOfficialWindow(knownAccount(rawId))
  })

  // 轻量聊天：只接受面板窗口、且账号必须存在于当前配置
  const chatApi = (e: Electron.IpcMainInvokeEvent): ChatManager => {
    if (!chat || e.sender !== win?.webContents) throw new Error('FORBIDDEN')
    return chat
  }
  const knownAccount = (id: unknown): string => {
    if (typeof id !== 'string' || !getConfig().accounts[id]) throw new Error('UNKNOWN_ACCOUNT')
    return id
  }
  ipcMain.handle('chat:snapshot', (e, id) => chatApi(e).snapshot(knownAccount(id)))
  ipcMain.handle('chat:subscribe', (e, id, visible) => chatApi(e).setVisible(knownAccount(id), visible === true))
  ipcMain.handle('chat:send', (e, id, text, resendOf) =>
    chatApi(e).send(knownAccount(id), typeof text === 'string' ? text : '', typeof resendOf === 'string' ? resendOf : undefined)
  )
  ipcMain.handle('chat:cancel', (e, id) => chatApi(e).cancel(knownAccount(id)))
  ipcMain.handle('chat:attach', (e, id, input) => {
    // 渲染层只能提交小数据 base64；文件路径附件只允许主进程文件选择器生成
    const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
    return chatApi(e).addAttachment(knownAccount(id), {
      name: String(o.name ?? '附件').slice(0, 200),
      mime: String(o.mime ?? 'application/octet-stream').slice(0, 120),
      size: Number(o.size) || 0,
      dataBase64: typeof o.dataBase64 === 'string' ? o.dataBase64 : ''
    })
  })
  ipcMain.handle('chat:pickAttachments', async (e, id) => {
    const accountId = knownAccount(id)
    const manager = chatApi(e)
    const parent = win ?? undefined
    const picked = parent
      ? await dialog.showOpenDialog(parent, { title: '添加附件', properties: ['openFile', 'multiSelections'] })
      : await dialog.showOpenDialog({ title: '添加附件', properties: ['openFile', 'multiSelections'] })
    if (picked.canceled || !picked.filePaths.length) return { ok: true, canceled: true, snapshot: manager.snapshot(accountId) }
    const mimeByExt: Record<string, string> = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
      '.svg': 'image/svg+xml', '.md': 'text/markdown', '.txt': 'text/plain', '.json': 'application/json',
      '.pdf': 'application/pdf', '.zip': 'application/zip', '.csv': 'text/csv'
    }
    let snapshot = manager.snapshot(accountId)
    for (const filePath of picked.filePaths) {
      let size = 0
      try {
        const st = await stat(filePath)
        if (!st.isFile()) return { ok: false, error: '附件不是普通文件', snapshot }
        size = st.size
      } catch {
        return { ok: false, error: '附件文件不可读取', snapshot }
      }
      const name = basename(filePath)
      const mime = mimeByExt[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
      const r = await manager.addAttachment(accountId, { name, mime, size, filePath })
      snapshot = r.snapshot
      if (!r.ok) return { ok: false, error: r.error, snapshot }
    }
    return { ok: true, snapshot }
  })
  ipcMain.handle('chat:removeAttachment', (e, id, attId) => chatApi(e).removeAttachment(knownAccount(id), String(attId ?? '')))
  ipcMain.handle('chat:sync', (e, id) => chatApi(e).sync(knownAccount(id)))
  ipcMain.handle('chat:verify', (e, id, sendId) => chatApi(e).verify(knownAccount(id), String(sendId ?? '')))
  ipcMain.handle('chat:older', (e, id) => chatApi(e).loadOlder(knownAccount(id)))
  ipcMain.handle('chat:search', (e, query, limit) => chatApi(e).search(String(query ?? ''), Number(limit) || 50))
  ipcMain.handle('chat:confirmIdentity', (e, id) => chatApi(e).confirmIdentity(knownAccount(id)))
  ipcMain.handle('chat:retry', (e, id) => chatApi(e).retry(knownAccount(id)))
  ipcMain.handle('chat:markSeen', (e, id) => chatApi(e).markSeen(knownAccount(id)))
  ipcMain.handle('chat:reportLatency', (_e, ms) => { chat?.recordDisplayLatency(Number(ms) || 0); return true })
  ipcMain.handle('chat:sessions', (e, id) => chatApi(e).listSessions(knownAccount(id)))
  ipcMain.handle('chat:switchSession', (e, id, conversationId) =>
    chatApi(e).switchSession(knownAccount(id), String(conversationId ?? 'main'))
  )
  ipcMain.handle('chat:createSession', (e, id, title) =>
    chatApi(e).createSession(knownAccount(id), typeof title === 'string' ? title : undefined)
  )
  ipcMain.handle('chat:sessionAction', (e, id, action, sessionId, title) =>
    chatApi(e).sessionAction(
      knownAccount(id),
      String(action ?? ''),
      String(sessionId ?? ''),
      typeof title === 'string' ? title : undefined
    )
  )

  // 生成物预览/下载：只接受不透明 resourceId，由主进程经当前轻量连接只读取回文件。
  const resourceErrorText = (err: unknown): string => {
    const msg = err instanceof Error ? err.message : String(err)
    if (process.env.MUSE_PANEL_CHAT_LOG) console.error('[resource-error]', msg.slice(0, 300))
    if (msg.includes('RESOURCE_NOT_FOUND')) return '附件已不可用或已过期，请同步历史后重试'
    if (msg.includes('NOT_CONNECTED') || msg.includes('GATEWAY_CLOSED') || msg.includes('STALE_BINDING')) {
      return '当前未连接，无法读取文件'
    }
    if (msg.includes('RESOURCE_TOO_LARGE') || msg.includes('GATEWAY_RESPONSE_TOO_LARGE')) return '文件过大，无法读取'
    if (msg.includes('RESOURCE_HTTP_404') || msg.includes('RESOURCE_HTTP_410')) return '文件不存在或已失效'
    const httpMatch = /RESOURCE_HTTP_(\d+)/.exec(msg)
    if (httpMatch) return `读取文件失败（HTTP ${httpMatch[1]}）`
    if (msg.includes('RESOURCE_FETCH_FAILED')) return '文件暂时无法读取，请稍后重试'
    if (msg.includes('RESOURCE_URL_NOT_ALLOWED') || msg.includes('RESOURCE_URL_INVALID')) return '文件地址不在允许范围'
    if (msg.includes('RESOURCE_UNSUPPORTED')) return '当前通道不支持读取文件'
    if (msg.includes('UNKNOWN_ACCOUNT')) return '账号不存在'
    return '读取文件失败'
  }
  const knownResourceId = (v: unknown): string => {
    const id = String(v ?? '')
    if (!/^[A-Za-z0-9_-]{6,120}$/.test(id)) throw new Error('RESOURCE_NOT_FOUND')
    return id
  }
  ipcMain.handle('chat:resourceText', async (e, id, resourceId) => {
    try {
      const manager = chatApi(e)
      const r = await manager.readResource(knownAccount(id), knownResourceId(resourceId), {
        maxBytes: RESOURCE_LIMITS.textPreviewBytes
      })
      const mime = (r.mime ?? '').toLowerCase()
      const textual = /^text\/|json|xml|yaml|javascript|typescript|x-sh|x-python/.test(mime)
      if (!textual) return { ok: false, error: '该文件不支持文本预览，请下载查看' }
      if (r.bytes.includes(0)) return { ok: false, error: '该文件不是文本文件' }
      const text = new TextDecoder().decode(r.bytes)
      return { ok: true, text, mime: r.mime, size: r.size, name: r.name }
    } catch (err) {
      return { ok: false, error: resourceErrorText(err) }
    }
  })
  ipcMain.handle('chat:resourceData', async (e, id, resourceId) => {
    try {
      const manager = chatApi(e)
      const r = await manager.readResource(knownAccount(id), knownResourceId(resourceId), {
        maxBytes: RESOURCE_LIMITS.imageBytes
      })
      const mime = (r.mime ?? '').toLowerCase()
      if (!mime.startsWith('image/')) return { ok: false, error: '该文件不支持图片预览' }
      const dataUrl = `data:${r.mime};base64,${Buffer.from(r.bytes).toString('base64')}`
      return { ok: true, dataUrl, mime: r.mime, size: r.size, name: r.name }
    } catch (err) {
      return { ok: false, error: resourceErrorText(err) }
    }
  })
  ipcMain.handle('chat:saveResource', async (e, id, resourceId) => {
    try {
      const manager = chatApi(e)
      const r = await manager.readResource(knownAccount(id), knownResourceId(resourceId), {
        maxBytes: RESOURCE_LIMITS.fileBytes
      })
      const fileName = sanitizeFileName(r.name, r.mime)
      const parent = BrowserWindow.fromWebContents(e.sender) ?? win ?? undefined
      const options = { title: '保存文件', defaultPath: join(app.getPath('downloads'), fileName) }
      const picked = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options)
      if (picked.canceled || !picked.filePath) return { ok: true, canceled: true }
      await writeFile(picked.filePath, r.bytes)
      return { ok: true, canceled: false, path: picked.filePath, size: r.bytes.length }
    } catch (err) {
      return { ok: false, error: resourceErrorText(err) }
    }
  })
  ipcMain.handle('shell:openExternal', async (e, rawUrl: unknown) => {
    if (!win || e.sender !== win.webContents) throw new Error('FORBIDDEN')
    const url = String(rawUrl ?? '')
    if (!url || url.length > 2000) throw new Error('INVALID_URL')
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new Error('INVALID_URL')
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('INVALID_URL')
    await shell.openExternal(parsed.toString())
    return true
  })
  ipcMain.handle('clipboard:writeText', (e, text: unknown) => {
    if (e.sender !== win?.webContents) throw new Error('FORBIDDEN')
    clipboard.writeText(String(text ?? ''))
    return true
  })
  ipcMain.handle('dialog:confirm', async (_e, message: string) => {
    if (!win) return false
    const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['取消', '确定'], defaultId: 0, cancelId: 0, message })
    return r.response === 1
  })
  ipcMain.on('notify', (_e, title: string, body: string) => new Notification({ title, body }).show())
}

let pendingSecondInstanceFocus = false

function focusMainWindow(): void {
  if (!win || win.isDestroyed()) {
    pendingSecondInstanceFocus = true
    return
  }
  try {
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()
    if (process.platform === 'darwin') app.focus({ steal: true })
  } catch {}
}

function startApp(): void {
  // 新版之间：Electron 单实例锁；相同数据目录二次启动聚焦主窗口，不加载第二份配置
  app.on('second-instance', () => {
    // 主窗口可能还没创建完；延后到 ready 后处理
    if (!app.isReady()) {
      app.whenReady().then(focusMainWindow, () => {})
      return
    }
    focusMainWindow()
  })
  initUpdater({ send, rebuildMenu: buildMenu, getWindow: () => win })
  app.whenReady().then(() => {
    // 开发模式下 Dock 会显示 Electron 默认图标，手动换成应用图标（打包后由 .icns 决定）
    if (process.platform === 'darwin' && !app.isPackaged) {
      const iconPath = join(__dirname, '../../resources/icon-1024.png')
      const icon = nativeImage.createFromPath(iconPath)
      if (!icon.isEmpty()) app.dock?.setIcon(icon)
    }
    // 账号页面里用不上拼写检查，关掉省一点内存和 CPU
    app.on('session-created', (ses) => ses.setSpellCheckerEnabled(false))
    const cfg = loadConfig()
    // 轻量聊天只走轻量通道：真实轻量（主进程直连私有网关）或本机模拟演练；完整网页不再作为聊天通道
    const writeChatDiag = (kind: string, extra?: Record<string, unknown>): void => {
      try {
        const dir = app.getPath('logs')
        mkdirSync(dir, { recursive: true })
        appendFileSync(join(dir, 'lightweight.log'), `${JSON.stringify({ at: new Date().toISOString(), kind, ...(extra ?? {}) })}\n`, { mode: 0o600 })
      } catch {}
    }
    const simulatedTransport = new SimulatedChatTransport()
    const lightweightTransport = new LightweightChatTransport({
      log: (kind, extra) => {
        if (/identity|login|challenge|connect-failed|reconnect-failed|ws-close|ws-error|blocked/.test(kind)) writeChatDiag(kind, extra)
      }
    })
    chat = new ChatManager({
      channel: () => getConfig().rules.lightChat.channel,
      createTransport: (ch) => (ch === 'simulated' ? simulatedTransport : lightweightTransport),
      onSnapshot: (accountId, snapshot) => send('chat:snapshot', accountId, snapshot),
      identityStore: createFileIdentityStore(join(app.getPath('userData'), 'lightweight-identities.json')),
      requireIdentityConfirm: true,
      log: (line) => {
        if (/identity|login|sync-error|sessions-error/.test(line.kind)) writeChatDiag(`chat:${line.kind}`, { accountId: line.accountId })
      }
    })
    buildMenu()
    registerIpc()
    createWindow(cfg)
    startAuthKeepalive(() => getConfig())
    if (pendingSecondInstanceFocus) {
      pendingSecondInstanceFocus = false
      focusMainWindow()
    }
    // 不在启动时自动检查更新，只有用户点「检查更新…」才查

    onConfigChange((c) => {
      send('config:changed', c)
      // 只清理已删除账号；切到 Web / 休眠只释放连接并保留已确认身份与会话缓存（切回轻量无需重新确认身份）
      const ids = Object.keys(c.accounts)
      chat?.prune(new Set(ids))
      for (const id of ids) {
        if (effectiveViewMode(c.accounts[id], c.rules.lightChat) !== 'chat') void chat?.setVisible(id, false)
      }
    })
    // 冷路径的串行队列状态（排队中 / 读取中）推给界面
    initUsageQueue((id, state) => send('usage:state', id, state))
    // 自动刷新由渲染层驱动（它知道哪些页面已经加载，热路径不用开窗）
    if (!app.isPackaged) startDevMetrics()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow(getConfig())
    })
  })

  app.on('before-quit', () => {
    stopAuthKeepalive()
    for (const w of loginWindows.values()) { if (!w.isDestroyed()) w.close() }
    chat?.dispose()
    flushConfig()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}

// 单实例与跨版本同目录保护：必须在读取配置/创建窗口/写入任何状态之前完成。
// requestSingleInstanceLock 失败说明新版实例已在运行（它会在 second-instance 收到通知并聚焦）。
// Electron 旧版可能不参与这把锁，再通过进程表的 --user-data-dir 检测同目录旧版，提示后退出，
// 不删除任何锁文件，也不静默切换数据目录（避免账号看起来消失）。
const userDataDir = app.getPath('userData')
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  const conflicts = findOtherUserDataInstances(userDataDir, process.pid)
  if (conflicts.length > 0) {
    const detail = conflicts
      .map((c) => `PID ${c.pid}${c.command ? ` · ${c.command.slice(0, 160)}` : ''}`)
      .join('\n')
    const marker = process.env.MUSE_PANEL_INSTANCE_CONFLICT_MARKER
    const message =
      '检测到另一个 Muse Panel 正在使用同一数据目录。为避免同时写入配置和登录态，本次启动将退出。\n\n' +
      `数据目录：${userDataDir}\n${detail}\n\n请先退出另一个版本（或使用独立测试数据目录）后再启动。`
    if (marker) {
      // 自动化验收用：不弹窗阻塞，记录冲突信息后退出
      void writeFile(marker, JSON.stringify({ message, conflicts, userDataDir }), 'utf8').finally(() => app.quit())
    } else {
      void app.whenReady().then(() => {
        dialog.showMessageBoxSync({ type: 'warning', buttons: ['退出'], defaultId: 0, message: 'Muse Panel 数据目录被占用', detail })
        app.quit()
      })
    }
  } else {
    startApp()
  }
}
