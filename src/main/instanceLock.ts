// 单实例与同数据目录冲突检测：先确定 userData，再在加载配置/创建窗口前调用。
// 新版之间由 Electron requestSingleInstanceLock 协调；不参与新锁的旧版通过进程表
// 中的 --user-data-dir=<目录> 识别，避免两个版本同时写同一份配置与登录分区。
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

export interface ProcessRow {
  pid: number
  ppid: number
  command: string
}

export interface InstanceConflict {
  /** 另一个实例的主进程 PID（识别不到时退回匹配到的进程 PID） */
  pid: number
  /** 主进程命令行（用于提示） */
  command: string
  /** 实际带 --user-data-dir 参数的进程 PID */
  matchedPid: number
}

export function normalizeInstancePath(p: string): string {
  const trimmed = String(p ?? '').trim()
  if (!trimmed) return ''
  const abs = resolve(trimmed)
  return abs.length > 1 ? abs.replace(/\/+$/, '') : abs
}

export function parseProcessTable(output: string): ProcessRow[] {
  const rows: ProcessRow[] = []
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!m) continue
    const pid = Number(m[1])
    const ppid = Number(m[2])
    if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(ppid)) continue
    rows.push({ pid, ppid, command: m[3] ?? '' })
  }
  return rows
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function commandUsesDir(command: string, dir: string): boolean {
  if (!command || !dir) return false
  const esc = escapeRegExp(dir)
  // 支持 --user-data-dir=<dir> 与 --user-data-dir <dir>；路径可含空格，ps 输出无法区分空格属于参数还是下一参数，
  // 因此要求目录后是命令行结束或下一个选项（空白 + -），避免把 ".../Muse Panel Preview" 误认为 ".../Muse Panel"。
  return new RegExp(`(?:^|\\s)--user-data-dir(?:=|\\s+)${esc}(?=$|\\s+-)`).test(command)
}

function isAppMainCommand(command: string): boolean {
  if (!command) return false
  if (/Helper(?:\.app)?\//.test(command) || /Helper \(/.test(command)) return false
  return /\.app\/Contents\/MacOS\//.test(command) || /(?:^|\/)electron(?:\s|$)/i.test(command)
}

/** 从 ps 输出中找出其他使用同一 userData 的实例（排除当前进程树）。 */
export function findUserDataConflicts(psOutput: string, userDataPath: string, selfPid: number): InstanceConflict[] {
  const dir = normalizeInstancePath(userDataPath)
  if (!dir) return []
  const rows = parseProcessTable(psOutput)
  const byPid = new Map<number, ProcessRow>()
  for (const r of rows) byPid.set(r.pid, r)
  const excluded = new Set<number>()
  // 当前进程自身及全部祖先/后代都不算“另一个实例”
  for (let cur = selfPid, guard = 0; cur && guard++ < 512; ) {
    excluded.add(cur)
    const row = byPid.get(cur)
    if (!row || !row.ppid) break
    cur = row.ppid
  }
  const isDescendantOfSelf = (pid: number): boolean => {
    let cur = pid
    for (let guard = 0; cur && guard++ < 512; ) {
      if (cur === selfPid) return true
      const row = byPid.get(cur)
      if (!row || !row.ppid) break
      cur = row.ppid
    }
    return false
  }
  const out: InstanceConflict[] = []
  const seenRoot = new Set<number>()
  for (const row of rows) {
    if (!commandUsesDir(row.command, dir)) continue
    if (excluded.has(row.pid) || isDescendantOfSelf(row.pid)) continue
    // 从匹配进程向上找应用主进程（旧版也会有自己的 Helper 进程带同一 userData 参数）
    const chain: ProcessRow[] = []
    let cur = row.pid
    for (let guard = 0; cur && guard++ < 512; ) {
      const r = byPid.get(cur)
      if (!r) break
      chain.push(r)
      if (!r.ppid || r.ppid === cur) break
      cur = r.ppid
    }
    if (chain.some((r) => r.pid === selfPid)) continue
    const main = chain.find((r) => isAppMainCommand(r.command)) ?? row
    if (seenRoot.has(main.pid)) continue
    seenRoot.add(main.pid)
    out.push({ pid: main.pid, command: main.command, matchedPid: row.pid })
  }
  return out.sort((a, b) => a.pid - b.pid)
}

export function readProcessTable(): string {
  try {
    return execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], {
      encoding: 'utf8',
      timeout: 1500,
      maxBuffer: 4 * 1024 * 1024
    })
  } catch {
    return ''
  }
}

export function findOtherUserDataInstances(
  userDataPath: string,
  selfPid: number = process.pid,
  psOutput?: string
): InstanceConflict[] {
  return findUserDataConflicts(psOutput ?? readProcessTable(), userDataPath, selfPid)
}
