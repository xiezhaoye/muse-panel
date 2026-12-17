import { contextBridge, ipcRenderer } from 'electron'
import type { AppConfig, MetricsSnapshot, Usage } from '../shared/types'
import type { UsageReadResult, UsageStructured } from '../shared/usage-read'
import type { ChatSnapshot, PendingAttachmentInput } from '../shared/chat'
import type { ChatSearchHit } from '../main/chat/manager'

const CHANNELS = ['window:minimized', 'config:changed', 'usage:state', 'update:progress', 'ui:openSettings', 'chat:snapshot'] as const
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
  // 热路径：在已加载的账号页面里读（不开新窗口，面板遮着读、读完关掉）
  readUsageLive: (id: string): Promise<UsageReadResult> => ipcRenderer.invoke('usage:readLive', id),
  // 读完了把结构化结果落盘
  saveUsage: (
    id: string,
    raw: string | undefined,
    bars?: number[],
    structured?: UsageStructured
  ): Promise<Usage | null> => ipcRenderer.invoke('usage:save', id, raw, bars, structured),
  // 开发面板：把 webContentsId 报给主进程，好在内存表里对上账号名
  reportWebContentsId: (accountId: string, wcId: number) => ipcRenderer.send('diag:wcId', accountId, wcId),
  preview: (id: string): Promise<string | null> => ipcRenderer.invoke('page:preview', id),
  metrics: (): Promise<MetricsSnapshot> => ipcRenderer.invoke('diag:metrics'),
  usageQueueState: (): Promise<Record<string, 'queued' | 'running' | 'idle'>> => ipcRenderer.invoke('usage:queueState'),
  clearAccountData: (id: string) => ipcRenderer.invoke('account:clearData', id),
  openLogin: (id: string): Promise<void> => ipcRenderer.invoke('account:openLogin', id),
  openOfficial: (id: string): Promise<void> => ipcRenderer.invoke('account:openOfficial', id),
  confirm: (message: string) => ipcRenderer.invoke('dialog:confirm', message),
  copyText: (text: string): Promise<boolean> => ipcRenderer.invoke('clipboard:writeText', text),
  notify: (title: string, body: string) => ipcRenderer.send('notify', title, body),
  openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke('shell:openExternal', url),
  setTrafficLights: (visible: boolean) => ipcRenderer.send('window:trafficLights', visible),
  // 轻量聊天（P0-B）：只暴露普通数据操作，不开放任意脚本或凭据
  chat: {
    snapshot: (id: string): Promise<ChatSnapshot> => ipcRenderer.invoke('chat:snapshot', id),
    subscribe: (id: string, visible: boolean): Promise<ChatSnapshot> => ipcRenderer.invoke('chat:subscribe', id, visible),
    send: (id: string, text: string, resendOf?: string): Promise<{ ok: boolean; error?: string; snapshot: ChatSnapshot }> =>
      ipcRenderer.invoke('chat:send', id, text, resendOf),
    cancel: (id: string): Promise<{ ok: boolean; error?: string; snapshot: ChatSnapshot }> => ipcRenderer.invoke('chat:cancel', id),
    attach: (id: string, input: PendingAttachmentInput): Promise<{ ok: boolean; error?: string; snapshot: ChatSnapshot }> =>
      ipcRenderer.invoke('chat:attach', id, input),
    pickAttachments: (id: string): Promise<{ ok: boolean; canceled?: boolean; error?: string; snapshot: ChatSnapshot }> =>
      ipcRenderer.invoke('chat:pickAttachments', id),
    removeAttachment: (id: string, attachmentId: string): Promise<ChatSnapshot> => ipcRenderer.invoke('chat:removeAttachment', id, attachmentId),
    sync: (id: string): Promise<ChatSnapshot> => ipcRenderer.invoke('chat:sync', id),
    retry: (id: string): Promise<ChatSnapshot> => ipcRenderer.invoke('chat:retry', id),
    verify: (id: string, sendId: string): Promise<ChatSnapshot> => ipcRenderer.invoke('chat:verify', id, sendId),
    confirmIdentity: (id: string): Promise<ChatSnapshot> => ipcRenderer.invoke('chat:confirmIdentity', id),
    markSeen: (id: string): Promise<ChatSnapshot> => ipcRenderer.invoke('chat:markSeen', id),
    refreshUnread: (id: string): Promise<ChatSnapshot> => ipcRenderer.invoke('chat:refreshUnread', id),
    reportLatency: (ms: number): Promise<boolean> => ipcRenderer.invoke('chat:reportLatency', ms),
    sessions: (id: string): Promise<ChatSnapshot> => ipcRenderer.invoke('chat:sessions', id),
    switchSession: (
      id: string,
      conversationId: string
    ): Promise<{ ok: boolean; error?: string; snapshot: ChatSnapshot }> =>
      ipcRenderer.invoke('chat:switchSession', id, conversationId),
    createSession: (
      id: string,
      title?: string
    ): Promise<{ ok: boolean; error?: string; snapshot: ChatSnapshot }> =>
      ipcRenderer.invoke('chat:createSession', id, title),
    sessionAction: (
      id: string,
      action: 'rename' | 'pin' | 'unpin' | 'archive' | 'unarchive' | 'delete',
      sessionId: string,
      title?: string
    ): Promise<{ ok: boolean; error?: string; snapshot: ChatSnapshot }> =>
      ipcRenderer.invoke('chat:sessionAction', id, action, sessionId, title),
    older: (id: string): Promise<ChatSnapshot> => ipcRenderer.invoke('chat:older', id),
    search: (query: string, limit?: number): Promise<ChatSearchHit[]> => ipcRenderer.invoke('chat:search', query, limit),
    resourceText: (
      id: string,
      resourceId: string
    ): Promise<{ ok: boolean; text?: string; mime?: string; size?: number; name?: string; error?: string }> =>
      ipcRenderer.invoke('chat:resourceText', id, resourceId),
    resourceData: (
      id: string,
      resourceId: string
    ): Promise<{ ok: boolean; dataUrl?: string; mime?: string; size?: number; name?: string; error?: string }> =>
      ipcRenderer.invoke('chat:resourceData', id, resourceId),
    saveResource: (
      id: string,
      resourceId: string
    ): Promise<{ ok: boolean; canceled?: boolean; path?: string; size?: number; error?: string }> =>
      ipcRenderer.invoke('chat:saveResource', id, resourceId),
    onSnapshot: (cb: (accountId: string, snapshot: ChatSnapshot) => void): (() => void) => {
      const h = (_e: unknown, accountId: string, snapshot: ChatSnapshot): void => cb(accountId, snapshot)
      ipcRenderer.on('chat:snapshot', h)
      return (): void => {
        ipcRenderer.removeListener('chat:snapshot', h)
      }
    }
  },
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
