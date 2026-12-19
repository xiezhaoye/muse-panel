// 轻量聊天草稿：按账号隔离，持久化在本机渲染层 localStorage（不写入 config.json、不落主进程配置）。
const KEY = 'muse-panel.chat-drafts.v1'
const drafts = new Map<string, string>()
let loaded = false

function load(): void {
  if (loaded) return
  loaded = true
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return
    const obj = JSON.parse(raw) as unknown
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      for (const [id, text] of Object.entries(obj as Record<string, unknown>)) {
        if (typeof text === 'string' && text) drafts.set(id, text)
      }
    }
  } catch {
    // 本地存储不可用时退回仅内存草稿
  }
}

function save(): void {
  try {
    if (!drafts.size) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(drafts)))
  } catch {
    // 忽略存储配额/权限错误
  }
}

export function hasAccountDraft(accountId: string): boolean {
  load()
  if ((drafts.get(accountId) ?? '').trim()) return true
  const prefix = `${accountId}::`
  for (const [k, v] of drafts) if (k.startsWith(prefix) && v.trim()) return true
  return false
}

export function getDraft(accountId: string): string {
  load()
  return drafts.get(accountId) ?? ''
}

export function setDraft(accountId: string, text: string): void {
  load()
  if (text) drafts.set(accountId, text)
  else drafts.delete(accountId)
  save()
}

export function clearDraft(accountId: string): void {
  load()
  drafts.delete(accountId)
  save()
}
