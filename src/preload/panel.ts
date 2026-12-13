import { contextBridge, ipcRenderer } from 'electron'
import type { AppConfig, ProcMetric, Usage } from '../shared/types'

const CHANNELS = ['config:changed', 'usage:state', 'update:progress'] as const
type Channel = (typeof CHANNELS)[number]

const api = {
  getConfig: (): Promise<AppConfig> => ipcRenderer.invoke('config:get'),
  setConfig: (c: unknown) => ipcRenderer.invoke('config:set', c),
  configPath: () => ipcRenderer.invoke('config:path'),
  // 设置窗口
  appVersion: (): Promise<string> => ipcRenderer.invoke('app:version'),
  checkForUpdates: (): Promise<void> => ipcRenderer.invoke('update:check'),
  installUpdate: (): Promise<void> => ipcRenderer.invoke('update:install'),
  pendingUpdate: (): Promise<string | null> => ipcRenderer.invoke('update:pending'),
  musePreload: () => ipcRenderer.invoke('paths:musePreload'),
  // 冷路径：账号页面没在跑，主进程开离屏窗口读（约 7 秒）
  refreshUsage: (id: string): Promise<{ usage: Usage | null; error: string | null; ms: number }> => ipcRenderer.invoke('usage:refresh', id),
  // 热路径：preload 已在常驻页面里读完了，交回来落盘
  saveUsage: (id: string, raw: string | undefined, bars?: number[]): Promise<Usage | null> =>
    ipcRenderer.invoke('usage:save', id, raw, bars),
  // 开发面板：把 webContentsId 报给主进程，好在内存表里对上账号名
  reportWebContentsId: (accountId: string, wcId: number) => ipcRenderer.send('diag:wcId', accountId, wcId),
  metrics: (): Promise<ProcMetric[]> => ipcRenderer.invoke('diag:metrics'),
  usageQueueState: (): Promise<Record<string, 'queued' | 'running' | 'idle'>> => ipcRenderer.invoke('usage:queueState'),
  clearAccountData: (id: string) => ipcRenderer.invoke('account:clearData', id),
  confirm: (message: string) => ipcRenderer.invoke('dialog:confirm', message),
  notify: (title: string, body: string) => ipcRenderer.send('notify', title, body),
  setTrafficLights: (visible: boolean) => ipcRenderer.send('window:trafficLights', visible),
  on: (channel: Channel, cb: (...args: unknown[]) => void) => {
    if (!CHANNELS.includes(channel)) throw new Error(`channel not allowed: ${channel}`)
    const h = (_e: unknown, ...args: unknown[]): void => cb(...args)
    ipcRenderer.on(channel, h)
    return (): void => {
      ipcRenderer.removeListener(channel, h)
    }
  }
}

contextBridge.exposeInMainWorld('panel', api)
export type PanelApi = typeof api
