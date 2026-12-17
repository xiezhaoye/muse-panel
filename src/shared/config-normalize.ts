// 配置归一化（纯函数，不依赖 Electron）：加载与保存都经过这里，保证旧配置升级不丢字段。
import { DEFAULT_RULES, defaultConfig, emptyUsage, TAB_COLORS, type AppConfig } from './types.ts'
import { DEFAULT_LIGHT_CHAT, type LightChatRules } from './chat.ts'

function normalizeLightChat(raw: (Partial<LightChatRules> & { simulate?: boolean }) | undefined): LightChatRules {
  const enabled = typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_LIGHT_CHAT.enabled
  let channel: LightChatRules['channel']
  if (raw?.channel === 'none' || raw?.channel === 'simulated' || raw?.channel === 'lightweight') channel = raw.channel
  // 兼容早期开发版的 simulate 布尔值；已移除的 webpage（后台完整网页）回到关闭
  else if (typeof raw?.simulate === 'boolean') channel = raw.simulate ? 'simulated' : 'none'
  else channel = DEFAULT_LIGHT_CHAT.channel
  return { enabled, channel }
}

export function normalizeConfig(raw: Partial<AppConfig>): AppConfig {
  const base = defaultConfig()
  const cfg: AppConfig = {
    ...base,
    ...raw,
    window: { ...base.window, ...(raw.window ?? {}) },
    rules: {
      chat: { ...DEFAULT_RULES.chat, ...(raw.rules?.chat ?? {}) },
      status: { ...DEFAULT_RULES.status, ...(raw.rules?.status ?? {}) },
      usage: { ...DEFAULT_RULES.usage, ...(raw.rules?.usage ?? {}) },
      layout: raw.rules?.layout ?? DEFAULT_RULES.layout,
      lightChat: normalizeLightChat(raw.rules?.lightChat),
      perf: { ...DEFAULT_RULES.perf, ...(raw.rules?.perf ?? {}) }
    },
    tabs: raw.tabs?.length ? raw.tabs : base.tabs,
    accounts: raw.accounts ?? {}
  }
  // 升级时沿用用户原有的后台保留数量。新安装默认不留后台页。
  if (raw.rules?.perf && raw.rules.perf.memoryMode == null) cfg.rules.perf.memoryMode = 1
  // 迁移：旧版默认每 30 分钟抓一次用量，改为 60 分钟（用户手动改过的值保留）
  if (raw.rules?.usage?.intervalMin === 30) cfg.rules.usage.intervalMin = DEFAULT_RULES.usage.intervalMin
  // 防御：间隔只能是 0（关闭）或正整数分钟，其它值一律回到默认 60
  const iv = cfg.rules.usage.intervalMin
  if (typeof iv !== 'number' || !Number.isFinite(iv) || iv < 0 || iv > 7 * 24 * 60) {
    cfg.rules.usage.intervalMin = DEFAULT_RULES.usage.intervalMin
  }
  // 迁移：旧版默认选择器只认左侧 dock 的"设置"，窄屏下入口是右下角"更多"
  if (cfg.rules.usage.openMenuButton === 'button[aria-label="设置"]') cfg.rules.usage.openMenuButton = DEFAULT_RULES.usage.openMenuButton
  for (const a of Object.values(cfg.accounts)) {
    a.usage = { ...emptyUsage(), ...(a.usage ?? {}) }
    a.remark ??= ''
    a.manualUsage ??= ''
    // 轻量聊天视图：只接受明确的 'chat'，其它值视作默认的完整网页
    if (a.viewMode !== 'chat') delete a.viewMode
  }
  // 给还没有颜色的组分配颜色（优先用未被占用的）
  for (const t of cfg.tabs) {
    if (t.color) continue
    const used = new Set(cfg.tabs.map((x) => x.color).filter(Boolean))
    t.color = TAB_COLORS.find((c) => !used.has(c)) ?? TAB_COLORS[cfg.tabs.indexOf(t) % TAB_COLORS.length]
  }
  // 一个账号只属于一个组：去重，并把孤儿账号放进第一个组
  const seen = new Set<string>()
  for (const t of cfg.tabs) {
    t.accountIds = t.accountIds.filter((id) => cfg.accounts[id] && !seen.has(id) && (seen.add(id), true))
  }
  for (const id of Object.keys(cfg.accounts)) if (!seen.has(id)) cfg.tabs[0].accountIds.push(id)
  if (!cfg.tabs.find((t) => t.id === cfg.window.activeTabId)) cfg.window.activeTabId = cfg.tabs[0].id
  return cfg
}
