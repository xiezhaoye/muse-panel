// 轻量聊天草稿：按账号隔离，仅存在渲染层内存里（切组、卸载组件不丢），不写入 config.json。
const drafts = new Map<string, string>()

export function getDraft(accountId: string): string {
  return drafts.get(accountId) ?? ''
}

export function setDraft(accountId: string, text: string): void {
  if (text) drafts.set(accountId, text)
  else drafts.delete(accountId)
}

export function clearDraft(accountId: string): void {
  drafts.delete(accountId)
}
