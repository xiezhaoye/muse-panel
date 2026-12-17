// 单实例/同数据目录冲突检测（纯函数；不启动 Electron）
import test from 'node:test'
import assert from 'node:assert/strict'
import { findUserDataConflicts, normalizeInstancePath, parseProcessTable } from '../src/main/instanceLock.ts'

const userData = '/Users/admin/Library/Application Support/Muse Panel'

test('parseProcessTable 保留带空格路径与命令行', () => {
  const rows = parseProcessTable(`  100     1 /Applications/Muse Panel.app/Contents/MacOS/Muse Panel\n  101   100 /Applications/Muse Panel.app/Contents/Frameworks/Muse Panel Helper.app/Contents/MacOS/Muse Panel Helper --type=gpu-process --user-data-dir=/Users/admin/Library/Application Support/Muse Panel --foo\n`)
  assert.equal(rows.length, 2)
  assert.equal(rows[1].pid, 101)
  assert.equal(rows[1].ppid, 100)
  assert.match(rows[1].command, /--user-data-dir=\/Users\/admin\/Library\/Application Support\/Muse Panel --foo/)
})

test('同目录其他实例：从旧版 Helper 反查主进程并排除当前进程树', () => {
  const ps = [
    '  100     1 /Applications/Muse Panel.app/Contents/MacOS/Muse Panel',
    '  101   100 /Applications/Muse Panel.app/Contents/Frameworks/Muse Panel Helper.app/Contents/MacOS/Muse Panel Helper --type=gpu-process --user-data-dir=/Users/admin/Library/Application Support/Muse Panel',
    '  200     1 /Applications/Muse Panel 试用.app/Contents/MacOS/Muse Panel',
    '  201   200 /Applications/Muse Panel 试用.app/Contents/Frameworks/Muse Panel Helper.app/Contents/MacOS/Muse Panel Helper --type=renderer --user-data-dir=/Users/admin/Library/Application Support/Muse Panel'
  ].join('\n')
  const c = findUserDataConflicts(ps, userData, 200)
  assert.equal(c.length, 1)
  assert.equal(c[0].pid, 100)
  assert.equal(c[0].matchedPid, 101)
  assert.match(c[0].command, /Muse Panel\.app\/Contents\/MacOS\/Muse Panel/)
  // 当前进程自己的 helper 不算冲突
  assert.deepEqual(findUserDataConflicts(ps, userData, 100).map((x) => x.pid), [200])
})

test('不同测试目录/前缀相似目录不误报', () => {
  const ps = [
    '  300     1 /Applications/Muse Panel.app/Contents/MacOS/Muse Panel',
    '  301   300 /Applications/Muse Panel.app/Contents/Frameworks/Helper --user-data-dir=/Users/admin/Library/Application Support/Muse Panel Preview',
    '  302   300 /Applications/Muse Panel.app/Contents/Frameworks/Helper --user-data-dir=/Users/admin/Library/Application Support/Muse Panel-other'
  ].join('\n')
  assert.deepEqual(findUserDataConflicts(ps, userData, 200), [])
  assert.deepEqual(findUserDataConflicts(ps, '/Users/admin/Library/Application Support/Muse Panel Preview', 200).map((x) => x.pid), [300])
})

test('normalizeInstancePath 规整尾斜杠/相对路径', () => {
  assert.equal(normalizeInstancePath('/tmp/foo///'), '/tmp/foo')
  assert.equal(normalizeInstancePath(''), '')
})
