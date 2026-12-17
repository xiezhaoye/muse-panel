// 真实账号只读验收：只读身份/历史/订阅在线，不发送任何消息；禁用 VM 唤醒并记录副作用。
// 警告：使用正式 App 数据目录（只读取账号登录分区）；仅由用户明确授权后运行。
// 用法：ACCOUNTS=id1,id2 MODE=sequential|concurrent [ALLOW_WAKE=1] MUSE_LW_HARNESS=/tmp/lw-harness.cjs node_modules/.bin/electron tests/real/lightweight-readonly.cjs
// 默认 allowWake=false；只有用户明确授权时才可设 ALLOW_WAKE=1（会 POST /api/hatch/vm/wake）。
const { app, session } = require('electron')
const os = require('node:os'), path = require('node:path'), fs = require('node:fs'), crypto = require('node:crypto')
const { setTimeout: wait } = require('node:timers/promises')
// 需先用 rolldown 打包当前源码 harness（或设置 MUSE_LW_HARNESS 指向已有 harness）：
// node_modules/.bin/rolldown <entry.ts> --format cjs --platform node --external electron -o /tmp/lw-harness.cjs
const HARNESS = process.env.MUSE_LW_HARNESS || '/tmp/lw-harness.cjs'
const { ChatManager, LightweightChatTransport } = require(HARNESS)

const USER_DATA = path.join(os.homedir(), 'Library/Application Support/Muse Panel')
app.setPath('userData', USER_DATA)
app.userAgentFallback = app.userAgentFallback.replace(/\s(Electron|MusePanel|muse-panel)\/\S+/gi, '')
app.on('window-all-closed', () => {})
const ALLOW_WAKE = process.env.ALLOW_WAKE === '1'
setTimeout(() => { console.log('READONLY HARD TIMEOUT'); app.exit(3) }, ALLOW_WAKE ? 210000 : 120000)

const cfg = JSON.parse(fs.readFileSync(path.join(USER_DATA, 'config.json'), 'utf8'))
const allIds = Object.keys(cfg.accounts || {})
const requested = (process.env.ACCOUNTS || '').split(',').map(s => s.trim()).filter(Boolean)
const ids = requested.length ? requested : allIds
const concurrent = process.env.MODE !== 'sequential'
const norm = (s) => (s || '').replace(/\r\n/g, '\n').trim()
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 12)
const start = Date.now()
const mark = (kind, extra = {}) => console.log('RO', JSON.stringify({ t: Date.now() - start, kind, ...extra }))

const fetchCalls = []
const logs = []
const makeFetch = (accountId) => {
  const ses = session.fromPartition(`persist:muse-${accountId}`)
  return async (p, init = {}) => {
    const pathname = String(p).split('?')[0]
    fetchCalls.push({ accountId, method: init.method || 'GET', path: pathname })
    const headers = { Origin: 'https://muse.ai', Referer: 'https://muse.ai/' }
    if (init.body !== undefined) headers['Content-Type'] = 'application/json'
    const res = await ses.fetch(`https://muse.ai${p}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      cache: 'no-store',
      signal: init.signal ?? AbortSignal.timeout(8000)
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json }
  }
}

app.whenReady().then(async () => {
  app.on('session-created', (ses) => ses.setSpellCheckerEnabled(false))
  const transport = new LightweightChatTransport({
    allowWake: ALLOW_WAKE,
    connectDelaysMs: ALLOW_WAKE ? [0, 2000, 4000, 6000, 8000, 10000, 12000, 15000] : [0, 600, 1200],
    reconnectDelayMs: 2500,
    fetchFactory: makeFetch,
    log: (kind, extra) => logs.push({ kind, ...(extra || {}) })
  })
  const manager = new ChatManager({
    channel: () => 'lightweight',
    createTransport: () => transport,
    onSnapshot: () => {}
  })

  const bindOne = async (id) => {
    const t0 = Date.now()
    let snap = null
    try {
      snap = await manager.setVisible(id, true)
    } catch (e) {
      return { id, name: cfg.accounts[id]?.name, ok: false, ms: Date.now() - t0, reason: String(e?.message || e).slice(0, 160) }
    }
    // 最多等 12s 让订阅 ack/首次历史收敛（只读，不发送）
    for (let i = 0; i < 24; i++) {
      snap = manager.snapshot(id)
      if (snap.available && (snap.connection === 'online' || snap.connection === 'offline' || snap.reason)) break
      await wait(500)
    }
    snap = manager.snapshot(id)
    const idsList = snap.messages.map(m => m.messageId)
    return {
      id,
      name: cfg.accounts[id]?.name,
      ok: !!(snap.available && snap.connection === 'online'),
      ms: Date.now() - t0,
      available: snap.available,
      transport: snap.transport,
      simulated: snap.simulated,
      connection: snap.connection,
      epoch: snap.epoch,
      identitySha: snap.identity ? sha(snap.identity) : null,
      messageCount: snap.messages.length,
      userCount: snap.messages.filter(m => m.role === 'user').length,
      assistantCount: snap.messages.filter(m => m.role === 'assistant').length,
      subtaskCount: snap.subtasks.length,
      activeCount: snap.active.length,
      lastMessageSha: idsList.length ? sha(idsList.join('|')) : null,
      messageIds: idsList,
      syncing: !!snap.syncing,
      reason: snap.reason || snap.error || null
    }
  }

  // 先做只读身份预检（/api/auth/check）：即使 VM 休眠也能核对 8 个账号登录身份与隔离性
  const preflight = {}
  await Promise.all(ids.map(async (id) => {
    try {
      const r = await makeFetch(id)('/api/auth/check', { method: 'POST' })
      const j = r.json || {}
      const vid = typeof j.viewer_id === 'string' ? j.viewer_id : null
      preflight[id] = {
        status: r.status,
        ok: r.status >= 200 && r.status < 300 && !!vid,
        identitySha: vid ? sha(vid) : null,
        sessionBindingSha: typeof j.session_binding_id === 'string' ? sha(j.session_binding_id) : null
      }
    } catch (e) {
      preflight[id] = { status: 0, ok: false, identitySha: null, error: String(e?.message || e).slice(0, 100) }
    }
  }))
  mark('preflight', Object.fromEntries(ids.map(id => [id, preflight[id]])))

  const results = []
  if (concurrent) {
    results.push(...await Promise.all(ids.map(bindOne)))
  } else {
    for (const id of ids) {
      results.push(await bindOne(id))
      await manager.setVisible(id, false)
      await wait(200)
    }
  }
  for (const r of results) {
    const p = preflight[r.id]
    r.authOk = !!(p && p.ok)
    r.identitySha = r.identitySha || (p && p.identitySha) || null
  }
  await wait(1200) // 留出订阅 ack 到达时间
  // 每个账号再做一次只读同步核对（不触发发送）
  const syncResults = {}
  if (concurrent) {
    for (const id of ids) {
      try {
        const s = await manager.sync(id)
        syncResults[id] = { ok: !!(s.available), messageCount: s.messages.length, error: s.reason || s.error || null }
      } catch (e) {
        syncResults[id] = { ok: false, error: String(e?.message || e).slice(0, 120) }
      }
    }
  }
  const stats = transport.debugStats()
  const ackCount = logs.filter(l => l.kind === 'subscribe-ack' && l.subscribed === true).length
  const wakeDisabled = logs.filter(l => l.kind === 'wake-disabled').length
  const wakeRequested = logs.filter(l => l.kind === 'wake-requested').length
  const connectFailed = logs.filter(l => l.kind === 'connect-failed').length
  const wakeCalls = fetchCalls.filter(c => c.path === '/api/hatch/vm/wake').length
  const streamCalls = fetchCalls.filter(c => c.path === '/chat/stream').length
  const sideEffectCalls = wakeCalls + streamCalls
  const allowedPaths = new Set(['/api/auth/check', '/api/session', '/api/hatch/token', ...(ALLOW_WAKE ? ['/api/hatch/vm/wake'] : [])])
  const unexpected = fetchCalls.filter(c => !allowedPaths.has(c.path))
  const identityShas = results.map(r => r.identitySha).filter(Boolean)
  const uniqueIdentities = new Set(identityShas).size
  // 账号间历史消息 ID 不重叠（若都非空）
  let overlaps = []
  for (let i = 0; i < results.length; i++) for (let j = i + 1; j < results.length; j++) {
    const a = new Set(results[i].messageIds || [])
    const shared = (results[j].messageIds || []).filter(x => a.has(x))
    if (shared.length) overlaps.push([results[i].id, results[j].id, shared.length])
  }

  for (const r of results) {
    const { messageIds, ...rest } = r
    mark('account', rest)
  }
  mark('summary', {
    total: results.length,
    online: results.filter(r => r.ok).length,
    identities: identityShas.length,
    uniqueIdentities,
    overlaps,
    acks: ackCount,
    wakeDisabled,
    wakeRequested,
    connectFailed,
    fetchCalls: fetchCalls.length,
    wakeCalls,
    streamCalls,
    allowWake: ALLOW_WAKE,
    unexpectedPaths: [...new Set(unexpected.map(c => c.path))],
    stats,
    syncResults
  })
  mark('summary2', {
    authOk: results.filter(r => r.authOk).length,
    authFailed: results.filter(r => !r.authOk).map(r => r.id),
    online: results.filter(r => r.ok).length
  })
  const required = results.filter(r => r.authOk)
  const wakeSideEffectOk = ALLOW_WAKE ? wakeCalls === wakeRequested : (wakeRequested === 0 && wakeCalls === 0)
  const allOk = required.length > 0 && required.every(r => r.ok) &&
    uniqueIdentities === identityShas.length &&
    wakeSideEffectOk && streamCalls === 0 && unexpected.length === 0 &&
    ackCount >= required.filter(r => r.ok).length
  console.log(allOk ? 'READONLY REAL PASS' : 'READONLY REAL FAIL')
  manager.dispose()
  transport.dispose()
  app.exit(allOk ? 0 : 2)
}).catch((e) => { console.error('ERR', String(e?.stack || e).slice(0, 800)); app.exit(1) })
