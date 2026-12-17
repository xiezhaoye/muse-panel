// 首次身份绑定确认的持久化基线（按账号保存已确认的 viewer_id / 主会话，0600，不进 config.json）。
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface ConfirmedIdentity {
  userId: string
  conversationId: string
  displayName?: string
  confirmedAt: number
}

export interface IdentityStore {
  get(accountId: string): ConfirmedIdentity | null
  set(accountId: string, identity: { userId: string; conversationId: string; displayName?: string }): void
  clear(accountId: string): void
}

type RawMap = Record<string, ConfirmedIdentity>

function sanitize(raw: unknown): RawMap {
  const out: RawMap = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    const o = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
    if (!o) continue
    const userId = typeof o.userId === 'string' ? o.userId.trim() : ''
    const conversationId = typeof o.conversationId === 'string' ? o.conversationId.trim() : ''
    const displayName = typeof o.displayName === 'string' ? o.displayName.trim().slice(0, 120) : ''
    const confirmedAt = typeof o.confirmedAt === 'number' && Number.isFinite(o.confirmedAt) ? o.confirmedAt : Date.now()
    if (!id || !userId || !conversationId) continue
    out[id] = { userId, conversationId, ...(displayName ? { displayName } : {}), confirmedAt }
  }
  return out
}

export function createMemoryIdentityStore(
  initial?: Record<string, { userId: string; conversationId: string; displayName?: string }>
): IdentityStore {
  const map: RawMap = {}
  if (initial) {
    for (const [id, v] of Object.entries(initial)) {
      map[id] = {
        userId: v.userId,
        conversationId: v.conversationId,
        ...(v.displayName ? { displayName: v.displayName } : {}),
        confirmedAt: Date.now()
      }
    }
  }
  return {
    get: (accountId) => map[accountId] ?? null,
    set: (accountId, identity) => {
      map[accountId] = {
        userId: identity.userId,
        conversationId: identity.conversationId,
        ...(identity.displayName ? { displayName: identity.displayName } : {}),
        confirmedAt: Date.now()
      }
    },
    clear: (accountId) => {
      delete map[accountId]
    }
  }
}

export function createFileIdentityStore(filePath: string): IdentityStore {
  const read = (): RawMap => {
    try {
      return sanitize(JSON.parse(readFileSync(filePath, 'utf8')) as unknown)
    } catch {
      return {}
    }
  }
  const write = (map: RawMap): void => {
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, JSON.stringify(map, null, 2), { mode: 0o600 })
      try {
        chmodSync(filePath, 0o600)
      } catch {}
    } catch {}
  }
  return {
    get: (accountId) => read()[accountId] ?? null,
    set: (accountId, identity) => {
      const map = read()
      map[accountId] = {
        userId: identity.userId,
        conversationId: identity.conversationId,
        ...(identity.displayName ? { displayName: identity.displayName } : {}),
        confirmedAt: Date.now()
      }
      write(map)
    },
    clear: (accountId) => {
      const map = read()
      if (accountId in map) {
        delete map[accountId]
        write(map)
      }
    }
  }
}
