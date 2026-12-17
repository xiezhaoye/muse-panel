// 供生产 LightweightChatTransport 注入的模拟网关：只模拟传输边界（connect/http/openStream/close），
// 脱敏事件由测试构造，不触真实网络、不包含任何真实账号数据。
const enc = new TextEncoder()

export const bytesOf = (text) => enc.encode(text)

export function splitBytes(bytes, sizes) {
  const out = []
  let i = 0
  let k = 0
  while (i < bytes.length) {
    const n = Array.isArray(sizes) ? sizes[k++ % sizes.length] : sizes
    out.push(bytes.slice(i, i + n))
    i += n
  }
  return out
}

export function ndjson(obj) {
  return bytesOf(JSON.stringify(obj) + '\n')
}

export function httpJson(obj, status = 200) {
  const text = JSON.stringify(obj)
  return { status, headers: [['content-type', 'application/json']], bytes: bytesOf(text), text, json: () => JSON.parse(text) }
}

export function httpBytes(bytes, contentType = 'application/octet-stream', status = 200) {
  const data = bytes instanceof Uint8Array ? bytes : bytesOf(String(bytes))
  return {
    status,
    headers: [['content-type', contentType]],
    bytes: data,
    text: new TextDecoder().decode(data),
    json: () => JSON.parse(new TextDecoder().decode(data))
  }
}

export class MockGatewayHub {
  constructor() {
    this.identities = new Map()
    this.identityDisplayNames = new Map()
    this.histories = new Map()
    this.sessionIds = new Map()
    this.subscriptions = new Map() // accountId -> Set
    this.clients = new Map() // accountId -> Set
    this.streamHandlers = new Map() // accountId -> async (init, client) => HttpResult-like
    this.cancelHandler = new Map()
    this.pingRequests = 0
    this.historyHandlers = new Map() // accountId -> async (init, client) => HttpResult-like
    this.httpHandlers = new Map() // accountId -> async (init, client) => HttpResult-like | undefined
    this.resourceFiles = new Map() // workspace 相对路径 -> { data, mime }
    this.resourceRequests = []
    this.fsWriteRequests = []
    this.fsWriteHandler = null
    this.uploadedFiles = new Map() // path -> Buffer
    this.unreadCounts = new Map()
    this.unreadThreadIds = new Map()
    this.unreadRequests = []
    this.seenRequests = []
    this.sessionLists = new Map() // accountId -> raw session rows
    this.sessionHistories = new Map() // `${accountId}::${sessionId}` -> events
    this.sessionListRequests = []
    this.sessionStartRequests = []
    this.sessionRenameRequests = []
    this.sessionActionRequests = []
    this.subscribeRequests = []
    this.sideSeq = 0
    this.connectFailures = 0
    this.connectError = 'GATEWAY_WS_ERROR'
    this.streamRequests = []
    this.historyRequests = []
    this.connects = 0
    this.closedClients = 0
    this.msgSeq = 0
    this.eventSeq = new Map()
  }

  defaultIdentity(accountId) {
    return { userId: `owner-${accountId}`, conversationId: 'main' }
  }
  identity(accountId) {
    return this.identities.get(accountId) ?? this.defaultIdentity(accountId)
  }
  setIdentity(accountId, identity) {
    this.identities.set(accountId, identity)
  }
  setIdentityDisplayName(accountId, name) {
    this.identityDisplayNames.set(accountId, name)
  }
  sessionId(accountId) {
    return this.sessionIds.get(accountId) ?? 'sess-main'
  }
  setSessionId(accountId, sid) {
    this.sessionIds.set(accountId, sid)
  }
  setHistory(accountId, events) {
    this.histories.set(accountId, events)
  }
  addHistoryEvent(accountId, ev) {
    const list = this.histories.get(accountId) ?? []
    list.push(ev)
    this.histories.set(accountId, list)
  }
  setStreamHandler(accountId, fn) {
    this.streamHandlers.set(accountId, fn)
  }
  setHistoryHandler(accountId, fn) {
    this.historyHandlers.set(accountId, fn)
  }
  setCancelHandler(accountId, fn) {
    this.cancelHandler.set(accountId, fn)
  }
  failConnects(count = 1, error = 'GATEWAY_WS_ERROR') {
    this.connectFailures = count
    this.connectError = error
  }
  setHttpHandler(accountId, fn) {
    this.httpHandlers.set(accountId, fn)
  }
  setUnread(accountId, count, threadId) {
    this.unreadCounts.set(accountId, count)
    if (threadId) this.unreadThreadIds.set(accountId, threadId)
  }
  ensureSessions(accountId) {
    let list = this.sessionLists.get(accountId)
    if (!list) {
      list = [
        {
          session_id: this.sessionId(accountId),
          title: '主聊天',
          is_primary: true,
          is_thread: false,
          unread_count: this.unreadCounts.get(accountId) ?? 0,
          archived: false,
          pinned: false,
          created_at_ms: 1,
          updated_at_ms: 1
        }
      ]
      this.sessionLists.set(accountId, list)
    }
    return list
  }
  addSideSession(accountId, { sessionId, title = '旁聊', unreadCount = 0, archived = false } = {}) {
    const list = this.ensureSessions(accountId)
    list.push({
      session_id: sessionId || `side-${++this.sideSeq}`,
      title,
      is_primary: false,
      is_thread: true,
      unread_count: unreadCount,
      archived,
      pinned: false,
      created_at_ms: 2,
      updated_at_ms: Date.now()
    })
    return list[list.length - 1].session_id
  }
  setSessionHistory(accountId, sessionId, events) {
    this.sessionHistories.set(`${accountId}::${sessionId}`, events)
  }
  setResourceFile(rel, data, mime = 'application/octet-stream') {
    this.resourceFiles.set(rel, { data: data instanceof Uint8Array ? data : bytesOf(String(data)), mime })
  }
  createClient(accountId) {
    return new MockGatewayClient(this, accountId)
  }
  nextEventSeq(accountId) {
    const n = (this.eventSeq.get(accountId) ?? 0) + 1
    this.eventSeq.set(accountId, n)
    return n
  }
  _addClient(accountId, client) {
    let set = this.clients.get(accountId)
    if (!set) this.clients.set(accountId, (set = new Set()))
    set.add(client)
  }
  _removeClient(accountId, client) {
    this.clients.get(accountId)?.delete(client)
  }
  _addSub(accountId, sub) {
    let set = this.subscriptions.get(accountId)
    if (!set) this.subscriptions.set(accountId, (set = new Set()))
    set.add(sub)
  }
  _removeSub(accountId, sub) {
    this.subscriptions.get(accountId)?.delete(sub)
  }
  activeClients(accountId) {
    if (accountId) return this.clients.get(accountId)?.size ?? 0
    let n = 0
    for (const s of this.clients.values()) n += s.size
    return n
  }
  activeSubscriptions(accountId) {
    if (accountId) return this.subscriptions.get(accountId)?.size ?? 0
    let n = 0
    for (const s of this.subscriptions.values()) n += s.size
    return n
  }
  pushRaw(accountId, bytes) {
    for (const sub of [...(this.subscriptions.get(accountId) ?? [])]) {
      if (sub.active) sub.onData(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
    }
  }
  pushRecord(accountId, record, chunkSizes) {
    const b = ndjson(record)
    if (!chunkSizes) return this.pushRaw(accountId, b)
    for (const part of splitBytes(b, chunkSizes)) this.pushRaw(accountId, part)
  }
  pushEvent(accountId, event, payload = {}, extra = {}, chunkSizes) {
    const record = {
      type: 'event',
      event,
      payload,
      seq: this.nextEventSeq(accountId),
      ts_ms: Date.now(),
      ...extra
    }
    this.pushRecord(accountId, record, chunkSizes)
    return record
  }
  pushSessionEvent(accountId, sessionId, event, payload = {}, extra = {}) {
    const record = {
      type: 'event',
      event,
      payload,
      seq: this.nextEventSeq(accountId),
      ts_ms: Date.now(),
      ...extra
    }
    const b = ndjson(record)
    for (const sub of [...(this.subscriptions.get(accountId) ?? [])]) {
      if (sub.active && sub.sessionId === sessionId) sub.onData(b)
    }
    return record
  }
  disconnect(accountId) {
    const set = [...(this.clients.get(accountId) ?? [])]
    for (const c of set) c.simulateDisconnect()
    return set.length
  }
}

export class MockGatewayClient {
  constructor(hub, accountId) {
    this.hub = hub
    this.accountId = accountId
    this.onClose = null
    this.connected = false
    this.closed = false
    this.sub = null
    this.subDoneResolve = null
    this.calls = []
  }

  async connect() {
    if (this.hub.connectFailures > 0) {
      this.hub.connectFailures--
      throw new Error(this.hub.connectError || 'GATEWAY_WS_ERROR')
    }
    this.hub.connects++
    this.connected = true
    this.closed = false
    this.hub._addClient(this.accountId, this)
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.connected = false
    if (this.sub) {
      this.sub.active = false
      this.hub._removeSub(this.accountId, this.sub)
      this.sub = null
    }
    this._finishSub()
    this.hub._removeClient(this.accountId, this)
    this.hub.closedClients++
  }

  _finishSub(result = { status: 200, headers: [], text: '', bytes: new Uint8Array(), json: () => ({}) }) {
    const resolve = this.subDoneResolve
    this.subDoneResolve = null
    resolve?.(result)
  }

  /** 模拟服务端结束订阅流但底层 WebSocket 仍保持连接（公开测试用） */
  endSubscription() {
    if (this.sub) {
      this.sub.active = false
      this.hub._removeSub(this.accountId, this.sub)
      this.sub = null
    }
    this._finishSub()
  }

  simulateDisconnect() {
    if (this.closed) return
    this.closed = true
    this.connected = false
    if (this.sub) {
      this.sub.active = false
      this.hub._removeSub(this.accountId, this.sub)
      this.sub = null
    }
    this.hub._removeClient(this.accountId, this)
    const cb = this.onClose
    this.onClose = null
    this._finishSub()
    cb?.()
  }

  async http(init) {
    this.calls.push(init)
    const path = init.path ?? ''
    if (path.startsWith('/chat/history')) {
      const url = new URL('http://mock' + path)
      const sid = url.searchParams.get('session_id')
      this.hub.historyRequests.push({ accountId: this.accountId, init, ...(sid ? { sessionId: sid } : {}) })
      const handler = this.hub.historyHandlers.get(this.accountId)
      if (handler) return handler(init, this)
      if (sid) {
        const events = this.hub.sessionHistories.get(`${this.accountId}::${sid}`) ?? []
        return httpJson({
          ok: true,
          result: { channel: 'all', transcript_revision: 1, chat_events: events }
        })
      }
      const events = this.hub.histories.get(this.accountId) ?? []
      return httpJson({
        ok: true,
        result: {
          channel: 'main',
          session_id: this.hub.sessionId(this.accountId),
          transcript_revision: 1,
          chat_events: events
        }
      })
    }
    if (path === '/identity') {
      const name = this.hub.identityDisplayNames.get(this.accountId)
      return httpJson({ ok: true, result: name ? { name, name_set: true } : {} })
    }
    if (path === '/chat/unread-count') {
      this.hub.unreadRequests.push({ accountId: this.accountId })
      return httpJson({
        ok: true,
        result: {
          seen_at_ms: 1234,
          thread_id: this.hub.unreadThreadIds.get(this.accountId) ?? `thread-${this.accountId}`,
          unread_count: this.hub.unreadCounts.get(this.accountId) ?? 0
        }
      })
    }
    const seenMatch = /^\/api\/chat\/([^/]+)\/seen$/.exec(path)
    if (seenMatch) {
      this.hub.seenRequests.push({
        accountId: this.accountId,
        threadId: decodeURIComponent(seenMatch[1]),
        body: init.body
      })
      this.hub.unreadCounts.set(this.accountId, 0)
      return httpJson({ ok: true, result: { ok: true } })
    }
    if (path === '/api/ping') {
      this.hub.pingRequests = (this.hub.pingRequests || 0) + 1
      return httpJson({ ok: true, pong: true })
    }
    if (path === '/chat/cancel') {
      this.hub.cancelRequests = this.hub.cancelRequests || []
      this.hub.cancelRequests.push({ accountId: this.accountId, body: init.body })
      const handler = this.hub.cancelHandler?.get?.(this.accountId)
      if (handler) return handler(init, this)
      return httpJson({ ok: true, cancelled: true })
    }
    if (path.startsWith('/fs/raw/')) {
      const rel = path
        .slice('/fs/raw/'.length)
        .split('/')
        .map((seg) => decodeURIComponent(seg))
        .join('/')
      this.hub.resourceRequests.push({ accountId: this.accountId, rel, init })
      const handler = this.hub.httpHandlers.get(this.accountId)
      const handled = handler ? await handler(init, this) : undefined
      if (handled) return handled
      const file = this.hub.resourceFiles.get(rel)
      if (file) return httpBytes(file.data, file.mime)
      return httpJson({ ok: false, error: 'not_found' }, 404)
    }
    if (path === '/fs/write') {
      this.hub.fsWriteRequests.push({ accountId: this.accountId, body: init.body })
      const handler = this.hub.fsWriteHandler
      const handled = handler ? await handler(init, this) : undefined
      if (handled) return handled
      const body = init.body || {}
      const p = String(body.path || '')
      const chunk = Buffer.from(String(body.data_base64 || ''), 'base64')
      if (body.overwrite) this.hub.uploadedFiles.set(p, chunk)
      else if (body.append) {
        const prev = this.hub.uploadedFiles.get(p) || Buffer.alloc(0)
        this.hub.uploadedFiles.set(p, Buffer.concat([prev, chunk]))
      } else this.hub.uploadedFiles.set(p, chunk)
      return httpJson({ ok: true, bytes: chunk.length })
    }
    if (path.startsWith('/api/session/list')) {
      this.hub.sessionListRequests.push({ accountId: this.accountId })
      const list = this.hub.ensureSessions(this.accountId)
      const primary = list.find((x) => x.is_primary)
      if (primary) primary.unread_count = this.hub.unreadCounts.get(this.accountId) ?? primary.unread_count ?? 0
      // 与真实服务一致：sessions.list 不返回已归档会话
      return httpJson({ ok: true, result: { sessions: list.filter((x) => !x.archived).map((x) => ({ ...x })) } })
    }
    if (path === '/session/start') {
      this.hub.sessionStartRequests.push({ accountId: this.accountId, body: init.body })
      const sid = `side-new-${++this.hub.sideSeq}`
      this.hub.ensureSessions(this.accountId).push({
        session_id: sid,
        title: '旁聊',
        is_primary: false,
        is_thread: true,
        unread_count: 0,
        archived: false,
        pinned: false,
        created_at_ms: 3,
        updated_at_ms: Date.now()
      })
      return httpJson({ ok: true, result: { session_id: sid } })
    }
    if (path === '/session/rename') {
      this.hub.sessionRenameRequests.push({ accountId: this.accountId, body: init.body })
      this.hub.sessionActionRequests.push({ accountId: this.accountId, path, body: init.body })
      const list = this.hub.ensureSessions(this.accountId)
      const hit = list.find((x) => x.session_id === init.body?.session_id)
      if (hit && typeof init.body?.title === 'string') hit.title = init.body.title
      return httpJson({ ok: true, result: {} })
    }
    if (
      path === '/session/pin' ||
      path === '/session/unpin' ||
      path === '/session/archive' ||
      path === '/session/unarchive' ||
      path === '/session/delete'
    ) {
      this.hub.sessionActionRequests.push({ accountId: this.accountId, path, body: init.body })
      const list = this.hub.ensureSessions(this.accountId)
      const sid = init.body?.session_id
      const idx = list.findIndex((x) => x.session_id === sid)
      if (path === '/session/delete') {
        if (idx >= 0) list.splice(idx, 1)
      } else if (idx >= 0) {
        if (path === '/session/pin') list[idx].pinned = true
        if (path === '/session/unpin') list[idx].pinned = false
        if (path === '/session/archive') list[idx].archived = true
        if (path === '/session/unarchive') list[idx].archived = false
      }
      return httpJson({ ok: true, result: {} })
    }
    if (path === '/chat/stream') {
      this.hub.streamRequests.push({ accountId: this.accountId, init, body: init.body, nodeId: init.body?.node_id })
      const handler = this.hub.streamHandlers.get(this.accountId)
      if (handler) return handler(init, this)
      this.hub.msgSeq++
      return httpJson({
        channel: 'main',
        message_id: `u-auto-${this.hub.msgSeq}`,
        reply_to_message_id: null,
        session_id: init.body?.session_id ?? this.hub.sessionId(this.accountId)
      })
    }
    return httpJson({ ok: false, error: 'NOT_FOUND' }, 404)
  }

  async openStream(init, onData) {
    this.hub.connects++
    if (this.closed) throw new Error('GATEWAY_CLOSED')
    this.hub.subscribeRequests.push({ accountId: this.accountId, body: init.body })
    const subSid = init.body && typeof init.body.session_id === 'string' ? init.body.session_id : null
    const sub = { onData, active: true, client: this, sessionId: subSid }
    this.sub = sub
    const done = new Promise((resolve) => {
      this.subDoneResolve = resolve
    })
    this.hub._addSub(this.accountId, sub)
    // 与真实网关一致：订阅流首条是 ack（含 session_id）
    const ack = ndjson({
      type: 'res',
      payload: {
        agent_id: 'agent-' + this.accountId,
        conn_id: 'conn-' + this.hub.connects,
        session_id: subSid ?? this.hub.sessionId(this.accountId),
        subscribed: true
      }
    })
    queueMicrotask(() => {
      if (sub.active && !this.closed) onData(ack)
    })
    return {
      streamId: 1,
      status: 200,
      done,
      cancel: () => {
        sub.active = false
        this.hub._removeSub(this.accountId, sub)
        if (this.sub === sub) this.sub = null
        this._finishSub()
      }
    }
  }
}
