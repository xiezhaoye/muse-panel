import { useEffect, useState } from 'react'
import type { AppConfig, MetricsSnapshot, ProcMetric } from '../../../shared/types'

/** 主进程推来的更新进度（见 src/main/updater.ts） */
export type UpdateState =
  | { phase: 'idle' }
  | { phase: 'downloading'; received: number; total: number }
  | { phase: 'ready'; version: string }
  | { phase: 'error'; message: string }

interface Props {
  open: boolean
  onClose: () => void
  updateState: UpdateState
  /** 定时刷新间隔（分钟）；0 = 关闭 */
  autoRefreshMin: number
  onAutoRefreshMin: (n: number) => void
  /** 当前账号数，仅用于「关于」里的一句话 */
  accountCount: number
  /** 当前 App 进程内存/CPU 快照（含原始 KiB、采集时间与会话计数） */
  metricsSnapshot?: MetricsSnapshot
  /** 兼容旧调用：只有进程数组时仍可显示，但缺采集时间/会话计数 */
  metrics?: ProcMetric[]
  accounts?: AppConfig['accounts']
}

const PROCESS_LABELS: Record<string, string> = {
  Browser: '主进程',
  Tab: '窗口界面',
  GPU: 'GPU 进程',
  Utility: '工具进程',
  Zygote: 'Zygote 进程',
  Renderer: '渲染进程',
  'Pepper Plugin': '插件进程',
  'Pepper Plugin Broker': '插件中转进程'
}

type Section = 'general' | 'update' | 'about'

const REFRESH_CHOICES: Array<[number, string]> = [
  [0, '关闭'],
  [30, '30分'],
  [60, '1时'],
  [120, '2时'],
  [240, '4时'],
  [480, '8时']
]

const SECTIONS: Array<{ id: Section; label: string; icon: React.JSX.Element }> = [
  {
    id: 'general',
    label: '通用',
    icon: (
      <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4">
        <circle cx="8" cy="8" r="2.4" />
        <path d="M8 1.6v1.6M8 12.8v1.6M1.6 8h1.6M12.8 8h1.6M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1" strokeLinecap="round" />
      </svg>
    )
  },
  {
    id: 'update',
    label: '更新',
    icon: (
      <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4">
        <path d="M8 2.6v8.2M4.6 7.4L8 10.8l3.4-3.4" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M2.8 12.6h10.4" strokeLinecap="round" />
      </svg>
    )
  },
  {
    id: 'about',
    label: '关于',
    icon: (
      <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4">
        <circle cx="8" cy="8" r="6" />
        <path d="M8 7.2v4" strokeLinecap="round" />
        <circle cx="8" cy="5" r="0.75" fill="currentColor" stroke="none" />
      </svg>
    )
  }
]

const TITLES: Record<Section, string> = { general: '通用', update: '更新', about: '关于' }

function Segmented<T extends string | number>(p: {
  value: T
  choices: Array<[T, string]>
  onChange: (n: T) => void
  title?: string
}): React.JSX.Element {
  return (
    <div className="set-seg" title={p.title}>
      {p.choices.map(([n, label]) => (
        <button key={n} className={`set-seg-btn ${p.value === n ? 'on' : ''}`} onClick={() => p.onChange(n)}>
          {label}
        </button>
      ))}
    </div>
  )
}

function Row(p: {
  label: string
  desc?: string
  children?: React.ReactNode
  stacked?: boolean
}): React.JSX.Element {
  return (
    <div className={`set-row ${p.stacked ? 'stacked' : ''}`}>
      <div className="set-row-text">
        <div className="set-row-label">{p.label}</div>
        {p.desc && <div className="set-row-desc">{p.desc}</div>}
      </div>
      {p.children && <div className="set-row-control">{p.children}</div>}
    </div>
  )
}

export function SettingsDialog({
  open,
  onClose,
  updateState,
  autoRefreshMin,
  onAutoRefreshMin,
  accountCount,
  metricsSnapshot,
  metrics = [],
  accounts = {}
}: Props): React.JSX.Element | null {
  const [section, setSection] = useState<Section>('general')
  const [version, setVersion] = useState('')
  const [checking, setChecking] = useState(false)
  // 打开时查一次主进程里已下载待安装的版本（菜单入口之外的入口）
  const [pending, setPending] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    void window.panel.appVersion().then(setVersion)
    void window.panel.pendingUpdate().then(setPending)
  }, [open])

  // 下载完成（updateState 变 ready）时以它为准
  useEffect(() => {
    if (open && updateState.phase === 'ready') setPending(updateState.version)
  }, [open, updateState])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  const check = async (): Promise<void> => {
    setChecking(true)
    try {
      await window.panel.checkForUpdates()
    } finally {
      setChecking(false)
      setPending(await window.panel.pendingUpdate())
    }
  }

  const percent =
    updateState.phase === 'downloading' && updateState.total > 0
      ? Math.min(100, Math.floor((updateState.received / updateState.total) * 100))
      : null

  const openUrl = (url: string): void => {
    window.open(url)
  }

  return (
    <div className="set-mask" onClick={onClose}>
      <div className="set-window" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="设置">
        <aside className="set-side">
          <div className="set-side-title">设置</div>
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              className={`set-tab ${section === s.id ? 'on' : ''}`}
              onClick={() => setSection(s.id)}
            >
              <span className="set-tab-icon">{s.icon}</span>
              <span className="set-tab-label">{s.label}</span>
              {s.id === 'update' && (pending || updateState.phase === 'ready') && <i className="set-dot" />}
            </button>
          ))}
        </aside>

        <section className="set-main">
          <header className="set-head">
            <h2>{TITLES[section]}</h2>
            <button className="set-close" onClick={onClose} aria-label="关闭" title="关闭">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </header>

          <div className="set-body">
            {section === 'general' && (
              <>
                <div className="set-group">
                  <Row stacked label="定时刷新额度" desc="只刷新当前组可见列且数据已过期时串行读取；最小化/不可见时暂停，手动刷新随时可用。">
                    <Segmented value={autoRefreshMin} choices={REFRESH_CHOICES} onChange={onAutoRefreshMin} />
                  </Row>
                </div>
                <div className="set-group">
                  {(() => {
                    const procs = metricsSnapshot?.processes ?? metrics
                    const totalKB =
                      metricsSnapshot?.totalMemKB ?? procs.reduce((sum, m) => sum + (m.memKB ?? Math.round((m.memMB ?? 0) * 1024)), 0)
                    const capturedAt = metricsSnapshot?.capturedAt ?? 0
                    const timeText = capturedAt
                      ? new Date(capturedAt).toLocaleTimeString('zh-CN', { hour12: false })
                      : '等待首次采样'
                    const fmtMiB = (kb: number): string => (kb / 1024).toFixed(1)
                    return (
                      <>
                        <Row
                          label="当前 App 内存占用"
                          desc={`进程工作集合计（MiB） · ${procs.length} 个进程 · 更新时间 ${timeText} · 每 15 秒刷新，统计口径与活动监视器不同`}
                        >
                          <span className="set-value mem-total">{procs.length ? `${fmtMiB(totalKB)} MiB` : '…'}</span>
                        </Row>
                        {metricsSnapshot && (
                          <Row
                            label="当前聊天列与订阅"
                            desc={`可见列 ${metricsSnapshot.visibleChatColumns} · 在线 ${metricsSnapshot.onlineChatColumns} · 订阅 ${metricsSnapshot.activeSubscriptions} · 已跟踪账号 ${metricsSnapshot.trackedAccounts}`}
                          />
                        )}
                        {procs.length === 0 ? (
                          <Row label="正在统计当前内存占用…" />
                        ) : (
                          procs.map((m) => {
                            const role = m.account ? accounts[m.account]?.name ?? '账号进程' : PROCESS_LABELS[m.kind] ?? m.kind
                            const memKB = m.memKB ?? Math.round((m.memMB ?? 0) * 1024)
                            return (
                              <Row key={m.pid} label={role} desc={`PID ${m.pid} · ${m.kind}${m.cpu ? ` · CPU ${m.cpu}%` : ''}`}>
                                <span className="set-value">{fmtMiB(memKB)} MiB</span>
                              </Row>
                            )
                          })
                        )}
                      </>
                    )
                  })()}
                </div>
              </>
            )}

            {section === 'update' && (
              <>
                <div className="set-group">
                  <Row label="当前版本">
                    <span className="set-value">v{version || '…'}</span>
                  </Row>
                  <Row label="检查更新" desc="安装包未公证，首次打开需右键「打开」。">
                    <button className="set-btn" disabled={checking} onClick={() => void check()}>
                      {checking ? '检查中…' : '检查更新'}
                    </button>
                  </Row>
                </div>

                {(updateState.phase === 'downloading' || pending) && (
                  <div className="set-group">
                    {updateState.phase === 'downloading' && (
                      <Row stacked label={`正在下载${percent == null ? '' : ` ${percent}%`}`}>
                        <div className="set-bar">
                          <div className="set-bar-fill" style={{ width: `${percent ?? 15}%` }} />
                        </div>
                      </Row>
                    )}
                    {pending && updateState.phase !== 'downloading' && (
                      <Row label={`新版本 ${pending} 已下载`} desc="重启后会替换成新版本，登录态和设置都保留。">
                        <button className="set-btn primary" onClick={() => void window.panel.installUpdate()}>
                          重启并安装
                        </button>
                      </Row>
                    )}
                  </div>
                )}

                {updateState.phase === 'error' && <p className="set-note error">{updateState.message}</p>}
              </>
            )}

            {section === 'about' && (
              <>
                <div className="set-group">
                  <Row label="Muse Panel" desc="在一个窗口里并排使用多个 muse.ai 账号。">
                    <span className="set-value">v{version || '…'}</span>
                  </Row>
                  <Row label="已添加账号">
                    <span className="set-value">{accountCount}</span>
                  </Row>
                </div>
                <div className="set-group">
                  <Row label="项目主页" desc="源码、更新日志与问题反馈。">
                    <button className="set-btn" onClick={() => openUrl('https://github.com/xiezhaoye/muse-panel')}>
                      打开
                    </button>
                  </Row>
                  <Row label="下载页">
                    <button className="set-btn" onClick={() => openUrl('https://musepanel.xiezhaoye.site')}>
                      打开
                    </button>
                  </Row>
                </div>
                <p className="set-note">MIT 许可 · 个人开发的第三方工具，与 Meta 及 Muse 官方无关。</p>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  )
}
