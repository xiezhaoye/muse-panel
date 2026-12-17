import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AppConfig, defaultConfig } from '../shared/types'
import { normalizeConfig } from '../shared/config-normalize'

// 所有设置的唯一落盘位置：~/Library/Application Support/Muse Panel/config.json
// 登录态不在这里，由每个 persist:muse-<id> partition 自己落盘。

let current: AppConfig
let saveTimer: NodeJS.Timeout | null = null
const listeners = new Set<(c: AppConfig) => void>()

export function configPath(): string {
  return join(app.getPath('userData'), 'config.json')
}

export function loadConfig(): AppConfig {
  const p = configPath()
  try {
    current = existsSync(p) ? normalizeConfig(JSON.parse(readFileSync(p, 'utf8'))) : defaultConfig()
  } catch (e) {
    // 配置损坏时不覆盖原文件，留一份备份再用默认值启动
    console.error('[config] 解析失败，使用默认配置', e)
    try {
      renameSync(p, `${p}.broken-${Date.now()}`)
    } catch {}
    current = defaultConfig()
  }
  writeNow()
  return current
}

export function getConfig(): AppConfig {
  return current
}

function writeNow(): void {
  const p = configPath()
  mkdirSync(app.getPath('userData'), { recursive: true })
  const tmp = `${p}.tmp`
  writeFileSync(tmp, JSON.stringify(current, null, 2), 'utf8')
  renameSync(tmp, p) // 原子替换
}

export function setConfig(next: AppConfig, opts: { immediate?: boolean } = {}): AppConfig {
  current = normalizeConfig(next)
  if (saveTimer) clearTimeout(saveTimer)
  if (opts.immediate) writeNow()
  else saveTimer = setTimeout(writeNow, 300)
  for (const l of listeners) l(current)
  return current
}

export function updateConfig(mut: (c: AppConfig) => void, opts?: { immediate?: boolean }): AppConfig {
  const copy: AppConfig = structuredClone(current)
  mut(copy)
  return setConfig(copy, opts)
}

export function onConfigChange(fn: (c: AppConfig) => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** 用户手动改了 config.json 后从磁盘重载（菜单"重新加载配置"） */
export function reloadFromDisk(): AppConfig {
  const fresh = JSON.parse(readFileSync(configPath(), 'utf8'))
  return setConfig(fresh, { immediate: true })
}

export function flushConfig(): void {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
    writeNow()
  }
}
