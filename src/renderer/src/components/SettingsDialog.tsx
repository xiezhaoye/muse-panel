import { useEffect, useState } from 'react'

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
  /** 后台保留页面数；0 = 不限 */
  warmPoolSize: number
  onWarmPoolSize: (n: number) => void
  /** 定时刷新间隔（分钟）；0 = 关闭 */
  autoRefreshMin: number
  onAutoRefreshMin: (n: number) => void
  /** 当前账号数，仅用于「关于」里的一句话 */
  accountCount: number
}

type Section = 'general' | 'update' | 'about'

const WARM_CHOICES: Array<[number, string]> = [
  [1, '1'],
  [2, '2'],
  [3, '3'],
  [4, '4'],
  [6, '6'],
  [0, '不限']
]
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

function Segmented(p: {
  value: number
  choices: Array<[number, string]>
  onChange: (n: number) => void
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
  warmPoolSize,
  onWarmPoolSize,
  autoRefreshMin,
  onAutoRefreshMin,
  accountCount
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
                  <Row
                    stacked
                    label="定时刷新额度"
                    desc="自动读取各账号用量，不弹窗；正在输入的账号会跳过。"
                  >
                    <Segmented value={autoRefreshMin} choices={REFRESH_CHOICES} onChange={onAutoRefreshMin} />
                  </Row>
                  <Row
                    stacked
                    label="后台保留页面"
                    desc="额外保留几个后台页面（按最近使用淘汰），留得多切组快。"
                  >
                    <Segmented value={warmPoolSize} choices={WARM_CHOICES} onChange={onWarmPoolSize} />
                  </Row>
                </div>
                <p className="set-note">
                  {autoRefreshMin
                    ? `每 ${autoRefreshMin < 60 ? `${autoRefreshMin} 分钟` : `${autoRefreshMin / 60} 小时`}刷新一次。`
                    : '当前不自动刷新，只在你点列头的 ↻ 时读取。'}
                  {warmPoolSize ? `后台额外保留 ${warmPoolSize} 个页面。` : '所有页面常驻。'}
                </p>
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
