import type { AccountStatus, AppConfig } from '../../../shared/types'
import { relativeTime } from '../../../shared/types'
import { effectiveViewMode, type ChatSnapshot } from '../../../shared/chat'

interface Props {
  open: boolean
  onClose: () => void
  cfg: AppConfig
  statuses: Record<string, AccountStatus>
  chats: Record<string, ChatSnapshot>
  unread: Record<string, number>
  onJump: (accountId: string) => void
}

function modeLabel(cfg: AppConfig, id: string, sleeping: boolean): string {
  if (sleeping) return '休眠'
  const a = cfg.accounts[id]
  if (effectiveViewMode(a, cfg.rules.lightChat) !== 'chat') return '完整网页'
  if (cfg.rules.lightChat.channel === 'simulated') return '轻量聊天 · 模拟演练'
  if (cfg.rules.lightChat.channel === 'lightweight') return '轻量聊天 · 网关直连'
  return '轻量聊天（未关闭）'
}

function chatStatusLabel(snap: ChatSnapshot | undefined, unread: number): string {
  if (!snap || !snap.available) return '未连接（打开该列后连接）'
  const parts: string[] = []
  parts.push(snap.connection === 'online' ? '在线' : snap.connection === 'connecting' ? '连接中' : snap.connection === 'offline' ? '离线' : snap.connection === 'login-required' ? '需重新登录' : '状态未知')
  if (snap.syncing) parts.push('待核对')
  const turn = Object.values(snap.turns).at(-1)
  if (turn) parts.push(turn)
  if (snap.active.some((w) => w.kind === 'approval') || Object.values(snap.turns).includes('等待审批')) parts.push('等待审批')
  else if (snap.active.length) parts.push('工具/任务运行中')
  if (snap.sends.some((x) => x.phase === 'unknown')) parts.push('有投递未知的发送')
  if (snap.sends.some((x) => x.phase === 'observed' || x.phase === 'submitted')) parts.push('发送中')
  if (unread > 0) parts.push(`未读 ${unread}`)
  if (snap.error) parts.push('出错')
  return parts.join(' · ')
}

function webStatusLabel(st: AccountStatus | undefined, sleeping: boolean): string {
  if (sleeping) return '已休眠'
  if (!st) return '未加载'
  const parts: string[] = []
  parts.push(st.loggedIn === true ? '已登录' : st.loggedIn === false ? '未登录' : '登录未知')
  if (st.busy) parts.push('生成中')
  if (st.draft) parts.push('有草稿')
  if (st.uploading) parts.push('上传中')
  if (st.lastActivity) parts.push(`${st.lastActivity.time} ${st.lastActivity.title}`)
  return parts.join(' · ')
}

export function OverviewPanel({ open, onClose, cfg, statuses, chats, unread, onJump }: Props): React.JSX.Element | null {
  if (!open) return null
  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal-card overview-panel" role="dialog" aria-label="状态总览" onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <h2>状态总览</h2>
          <button className="set-close" onClick={onClose} aria-label="关闭" title="关闭">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </header>
        <div className="overview-body">
          {cfg.tabs.map((t) => {
            const rows = t.accountIds.filter((id) => cfg.accounts[id])
            if (!rows.length) return null
            return (
              <section key={t.id} className="overview-group">
                <div className="overview-group-title">
                  <i className="tab-bar" style={{ background: t.color }} />
                  {t.name}
                  <span className="overview-count">{rows.length}</span>
                </div>
                <table className="overview-table">
                  <thead>
                    <tr>
                      <th>账号</th>
                      <th>方式</th>
                      <th>状态</th>
                      <th>额度</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((id) => {
                      const a = cfg.accounts[id]
                      const sleeping = !!a.sleeping
                      const u = a.usage
                      const mode = modeLabel(cfg, id, sleeping)
                      const isChat = effectiveViewMode(a, cfg.rules.lightChat) === 'chat' && !sleeping
                      const status = isChat ? chatStatusLabel(chats[id], unread[id] ?? 0) : webStatusLabel(statuses[id], sleeping)
                      const quota =
                        u.weeklyPercent != null
                          ? `${u.weeklyPercent}% 已用${u.updatedAt ? ` · ${relativeTime(u.updatedAt) ?? ''}更新` : ''}`
                          : '—'
                      return (
                        <tr key={id} className={sleeping ? 'sleeping' : ''}>
                          <td className="ov-account">
                            <span className="ov-name">{a.name}</span>
                            {a.remark && <span className="ov-remark">{a.remark}</span>}
                          </td>
                          <td className="ov-mode">{mode}</td>
                          <td className="ov-status">{status}</td>
                          <td className="ov-quota">{quota}</td>
                          <td className="ov-action">
                            <button className="set-btn" onClick={() => onJump(id)}>
                              切到该列
                            </button>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </section>
            )
          })}
          <p className="set-note">
            聊天状态来自主进程快照：不可见且空闲的列按需暂停订阅，此时只显示上次状态。网页列只在分组可见时自动加载。
          </p>
        </div>
      </div>
    </div>
  )
}
