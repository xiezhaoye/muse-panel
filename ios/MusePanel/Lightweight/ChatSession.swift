// iOS 原生轻量聊天会话：WKWebView 只负责登录/取得 Cookie；历史、订阅、发送全部走 Noise 网关。
import Foundation
import WebKit

enum ChatConnection: Equatable {
    case idle
    case connecting
    case online
    case offline
    case loginRequired
    case blocked(String)
}

struct ChatMessage: Identifiable, Equatable {
    let id: String
    var role: String // user / assistant
    var text: String
    var at: Date
    var ended: Bool
    var turnId: String?
    var seq: Int?
}

@MainActor
final class ChatSession: ObservableObject {
    let accountID: UUID
    @Published private(set) var messages: [ChatMessage] = []
    @Published private(set) var connection: ChatConnection = .idle
    @Published var error: String?
    @Published private(set) var sending = false
    @Published private(set) var loadingOlder = false
    @Published private(set) var hasMoreHistory = true
    @Published private(set) var working = false
    @Published private(set) var identityName: String?

    private var gateway: GatewayClient?
    private var subBuffer = Data()
    private var stopped = false
    private var reconnectTask: Task<Void, Never>?
    private var connectTask: Task<Void, Never>?
    private var heartbeatTask: Task<Void, Never>?
    private var lastAssistantTurn: String?
    private var currentGeneration = 0
    private let maxOlder = 300

    private var deviceID: String {
        let key = "muse.mobile.device.\(accountID.uuidString)"
        if let v = UserDefaults.standard.string(forKey: key), !v.isEmpty { return v }
        let id = UUID().uuidString
        UserDefaults.standard.set(id, forKey: key)
        return id
    }
    private var identityKey: String { "muse.mobile.identity.\(accountID.uuidString)" }

    init(accountID: UUID) {
        self.accountID = accountID
    }

    // MARK: 生命周期

    func start() {
        stopped = false
        reconnectTask?.cancel()
        connectTask?.cancel()
        let gen = currentGeneration &+ 1
        currentGeneration = gen
        connectTask = Task { @MainActor [weak self] in
            await self?.connectFlow(generation: gen)
        }
    }

    func close() {
        stopped = true
        reconnectTask?.cancel()
        connectTask?.cancel()
        heartbeatTask?.cancel()
        heartbeatTask = nil
        gateway?.onClose = nil
        gateway?.close()
        gateway = nil
        connection = .idle
    }

    func retry() { start() }

    private func connectFlow(generation gen: Int) async {
        guard !stopped, gen == currentGeneration else { return }
        connection = .connecting
        error = nil
        subBuffer.removeAll(keepingCapacity: true)
        gateway?.onClose = nil
        gateway?.close()
        gateway = nil

        guard let cookie = await CookieSupport.cookieHeader(for: accountID) else {
            if gen == currentGeneration { connection = .loginRequired }
            return
        }
        do {
            let viewer = try await fetchAuthIdentity(cookie: cookie)
            if let stored = UserDefaults.standard.string(forKey: identityKey), !stored.isEmpty, stored != viewer {
                throw GatewayError.identityMismatch
            }
            UserDefaults.standard.set(viewer, forKey: identityKey)
            guard !stopped, gen == currentGeneration else { return }

            let gw = GatewayClient(fetch: CookieSupport.makeFetch(cookieHeader: cookie))
            gw.onClose = { [weak self, weak gw] in
                Task { @MainActor in
                    guard let self, let gw, self.gateway === gw else { return }
                    self.handleGatewayClosed(generation: gen)
                }
            }
            self.gateway = gw
            do {
                try await gw.connect()
            } catch let e as GatewayError {
                if case .rvChallengeUnsupported = e { connection = .blocked(e.localizedDescription) }
                throw e
            }
            guard !stopped, gen == currentGeneration else { gw.close(); return }

            // 读取 Muse 设置名仅用于显示（失败不影响连接）
            Task { @MainActor [weak self, weak gw] in
                guard let self, let gw, let res = try? await gw.http(verb: "GET", path: "/identity", timeoutMs: 8000), (200..<300).contains(res.status),
                      let body = res.json, let result = body["result"] as? [String: Any] else { return }
                if self.gateway === gw {
                    self.identityName = (result["name"] as? String) ?? (result["display_name"] as? String)
                }
            }

            let sub = try await gw.openStream(path: "/chat/subscribe", body: [String: Any](), timeoutMs: 20_000, onData: { [weak self, weak gw] data in
                guard let self, let gw, self.gateway === gw else { return }
                self.handleSubData(data)
            }, onEnd: { [weak self, weak gw] in
                guard let self, let gw, self.gateway === gw else { return }
                self.handleGatewayClosed(generation: gen)
            })
            guard (200..<300).contains(sub.status) else {
                sub.cancel()
                throw GatewayError.http(sub.status)
            }
            guard !stopped, gen == currentGeneration else { gw.close(); return }
            connection = .online
            startHeartbeat(gw: gw, generation: gen)
            await syncHistory(initial: true, generation: gen)
        } catch {
            if gen != currentGeneration || stopped { return }
            self.handle(error: error)
        }
    }

    private func handle(error: Error) {
        heartbeatTask?.cancel()
        heartbeatTask = nil
        self.gateway?.close()
        self.gateway = nil
        if let ge = error as? GatewayError {
            switch ge {
            case .loginRequired: connection = .loginRequired; self.error = nil; return
            case .identityMismatch: connection = .blocked(ge.localizedDescription); self.error = ge.localizedDescription; return
            case .rvChallengeUnsupported: connection = .blocked(ge.localizedDescription); self.error = ge.localizedDescription; return
            default: break
            }
        }
        connection = .offline
        self.error = error.localizedDescription
        scheduleReconnect(generation: currentGeneration)
    }

    private func handleGatewayClosed(generation gen: Int) {
        guard !stopped, gen == currentGeneration else { return }
        heartbeatTask?.cancel()
        heartbeatTask = nil
        gateway?.close()
        gateway = nil
        connection = .offline
        scheduleReconnect(generation: gen)
    }

    private func startHeartbeat(gw: GatewayClient, generation gen: Int) {
        heartbeatTask?.cancel()
        heartbeatTask = Task { @MainActor [weak self, weak gw] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 25_000_000_000)
                guard !Task.isCancelled, let self, let gw, self.gateway === gw, gen == self.currentGeneration, self.connection == .online else { return }
                _ = try? await gw.http(verb: "POST", path: "/api/ping", body: [String: Any](), timeoutMs: 8000)
            }
        }
    }

    private func scheduleReconnect(generation gen: Int) {
        reconnectTask?.cancel()
        reconnectTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard !Task.isCancelled, let self, !self.stopped, gen == self.currentGeneration else { return }
            self.start()
        }
    }

    // MARK: 历史

    private func syncHistory(initial: Bool, generation gen: Int, beforeSeq: Int? = nil) async {
        guard let gw = gateway, !stopped, gen == currentGeneration else { return }
        var path = "/chat/history?limit=30&transcript_mode=messages"
        if let beforeSeq { path += "&before_seq=\(beforeSeq)" }
        do {
            let res = try await gw.http(verb: "GET", path: path, timeoutMs: 20_000)
            guard (200..<300).contains(res.status) else { throw GatewayError.http(res.status) }
            guard let body = res.json else { throw GatewayError.protocolError("history json") }
            if (body["ok"] as? Bool) == false { throw GatewayError.protocolError("history failed") }
            let result = body["result"] as? [String: Any] ?? body
            let events = result["chat_events"] as? [[String: Any]] ?? []
            var rows: [ChatMessage] = []
            for ev in events {
                let name = (ev["event_name"] as? String) ?? (ev["event"] as? String) ?? ""
                guard name == "message.user" || name == "message.assistant" else { continue }
                let payload = ev["payload"] as? [String: Any] ?? [:]
                guard let mid = (ev["message_id"] as? String) ?? (payload["message_id"] as? String), !mid.isEmpty else { continue }
                let rawText = (ev["display_text"] as? String) ?? (payload["display_text"] as? String) ?? ""
                let text = cleanText(rawText)
                let seq = intValue(payload["seq"]) ?? intValue(ev["seq"]) ?? 0
                let ms = doubleValue(ev["occurred_at_ms"]) ?? doubleValue(payload["occurred_at_ms"]) ?? doubleValue(ev["display_text_updated_at_ms"]) ?? Date().timeIntervalSince1970 * 1000
                let role = name == "message.user" ? "user" : "assistant"
                let ready = (ev["display_text_ready"] as? Bool) ?? (payload["display_text_ready"] as? Bool) ?? true
                let turnId = (payload["reply_to_message_id"] as? String) ?? (payload["replyToMessageId"] as? String) ?? mid
                rows.append(ChatMessage(id: mid, role: role, text: text, at: Date(timeIntervalSince1970: ms / 1000), ended: role == "user" ? true : ready, turnId: role == "assistant" ? turnId : nil, seq: seq))
            }
            rows.sort { ($0.seq ?? 0) < ($1.seq ?? 0) }
            guard !stopped, gen == currentGeneration else { return }
            if beforeSeq == nil {
                let fetchedIds = Set(rows.map(\.id))
                // 保留订阅先到但历史尚未包含的新消息，按 id 去重
                let liveNewer = self.messages.filter { !fetchedIds.contains($0.id) && $0.at > (rows.last?.at ?? .distantPast) }
                let merged = (rows + liveNewer).sorted { $0.at < $1.at }
                self.messages = Array(merged.suffix(60))
                self.hasMoreHistory = rows.count >= 30
            } else {
                let existing = Set(self.messages.map(\.id))
                let prepend = rows.filter { !existing.contains($0.id) }
                self.messages = Array((prepend + self.messages).sorted { $0.at < $1.at }.suffix(maxOlder))
                self.hasMoreHistory = rows.count >= 30
            }
            if initial { self.error = nil }
        } catch {
            if !stopped, gen == currentGeneration {
                self.error = "读取历史失败：\(error.localizedDescription)"
            }
        }
    }

    func loadOlder() async {
        guard !loadingOlder, hasMoreHistory, let oldest = messages.first(where: { $0.seq != nil })?.seq else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        await syncHistory(initial: false, generation: currentGeneration, beforeSeq: oldest)
    }

    // MARK: 订阅事件

    private func handleSubData(_ data: Data) {
        subBuffer.append(data)
        while let idx = subBuffer.firstIndex(of: 0x0A) {
            let line = subBuffer.subdata(in: subBuffer.startIndex..<idx)
            subBuffer.removeSubrange(subBuffer.startIndex...idx)
            if line.isEmpty { continue }
            if let obj = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] {
                handleRecord(obj)
            }
        }
        if !subBuffer.isEmpty {
            if let obj = (try? JSONSerialization.jsonObject(with: subBuffer)) as? [String: Any] {
                subBuffer.removeAll(keepingCapacity: true)
                handleRecord(obj)
            } else if subBuffer.count > 1_048_576 {
                subBuffer.removeAll(keepingCapacity: true)
            }
        }
    }

    private func handleRecord(_ rec: [String: Any]) {
        let type = rec["type"] as? String ?? ""
        if type == "res" || type == "response" { return }
        guard type == "event", let event = rec["event"] as? String else { return }
        let payload = rec["payload"] as? [String: Any] ?? [:]
        let ts = doubleValue(rec["ts_ms"]).map { Date(timeIntervalSince1970: $0 / 1000) } ?? Date()
        switch event {
        case "message.user":
            guard let id = payload["message_id"] as? String, !id.isEmpty else { return }
            let text = cleanText((payload["display_text"] as? String) ?? (payload["content"] as? String) ?? "")
            let ms = doubleValue(payload["occurred_at_ms"]) ?? doubleValue(payload["display_text_updated_at_ms"]) ?? ts.timeIntervalSince1970 * 1000
            let at = Date(timeIntervalSince1970: ms / 1000)
            upsert(ChatMessage(id: id, role: "user", text: text, at: at, ended: true, turnId: nil, seq: intValue(payload["seq"])))
        case "message.assistant":
            guard let id = payload["message_id"] as? String, !id.isEmpty else { return }
            let text = cleanText((payload["display_text"] as? String) ?? (payload["content"] as? String) ?? "")
            let ms = doubleValue(payload["occurred_at_ms"]) ?? doubleValue(payload["display_text_updated_at_ms"]) ?? ts.timeIntervalSince1970 * 1000
            let at = Date(timeIntervalSince1970: ms / 1000)
            let ready = (payload["display_text_ready"] as? Bool) ?? true
            let turnId = (payload["reply_to_message_id"] as? String) ?? (payload["turn_id"] as? String) ?? id
            if let existing = messages.firstIndex(where: { $0.id == id }) {
                var m = messages[existing]
                if !m.ended || ready || text.count >= m.text.count { m.text = text }
                if ready { m.ended = true }
                if let v = intValue(payload["seq"]) { m.seq = v }
                messages[existing] = m
                normaliseMessages()
            } else {
                let role = isSubtask(payload) ? "subtask" : "assistant"
                upsert(ChatMessage(id: id, role: role, text: text, at: at, ended: ready, turnId: turnId, seq: intValue(payload["seq"])))
            }
        case "delta.message_start":
            guard let id = payload["message_id"] as? String, !id.isEmpty else { return }
            if messages.contains(where: { $0.id == id }) { return }
            let meta = payload["metadata"] as? [String: Any]
            let ms = doubleValue(meta?["started_at_ms"]) ?? doubleValue(payload["started_at_ms"]) ?? ts.timeIntervalSince1970 * 1000
            let turnId = (payload["reply_to_message_id"] as? String) ?? (payload["turn_id"] as? String) ?? lastAssistantTurn ?? id
            lastAssistantTurn = turnId
            upsert(ChatMessage(id: id, role: isSubtask(payload) ? "subtask" : "assistant", text: "", at: Date(timeIntervalSince1970: ms / 1000), ended: false, turnId: turnId, seq: intValue(payload["message_seq"])))
        case "delta.text_append":
            guard let id = payload["message_id"] as? String, !id.isEmpty else { return }
            let delta = (payload["text"] as? String) ?? ""
            let turnId = (payload["reply_to_message_id"] as? String) ?? (payload["turn_id"] as? String) ?? lastAssistantTurn ?? id
            if let i = messages.firstIndex(where: { $0.id == id }) {
                if messages[i].ended { return }
                messages[i].text += delta
            } else {
                lastAssistantTurn = turnId
                upsert(ChatMessage(id: id, role: "assistant", text: delta, at: ts, ended: false, turnId: turnId, seq: intValue(payload["message_seq"])))
            }
        case "delta.message_done":
            guard let id = payload["message_id"] as? String, !id.isEmpty else { return }
            if let i = messages.firstIndex(where: { $0.id == id }) {
                var m = messages[i]
                if let finalText = extractTranscriptText(payload, messageId: id), !finalText.isEmpty, finalText != m.text {
                    m.text = finalText
                }
                m.ended = true
                messages[i] = m
                working = messages.contains { $0.role == "assistant" && !$0.ended }
            }
        case "delta.placeholder":
            if let id = payload["message_id"] as? String, !messages.contains(where: { $0.id == id }) {
                upsert(ChatMessage(id: id, role: "assistant", text: "", at: ts, ended: false, turnId: (payload["reply_to_message_id"] as? String) ?? lastAssistantTurn ?? id, seq: nil))
            }
        case "delta.tool_start":
            working = true
        case "delta.tool_done":
            working = messages.contains { $0.role == "assistant" && !$0.ended }
        case "message.end", "turn.end":
            break
        default:
            break
        }
    }

    private func upsert(_ msg: ChatMessage) {
        if let i = messages.firstIndex(where: { $0.id == msg.id }) {
            var m = messages[i]
            if msg.role == "subtask" { m.role = "subtask" }
            if msg.ended { m.ended = true }
            if !msg.text.isEmpty && (m.text.isEmpty || msg.text.count >= m.text.count || msg.role == "user") {
                m.text = msg.text
            }
            if msg.at > m.at { m.at = msg.at }
            if let tid = msg.turnId { m.turnId = tid }
            if let seq = msg.seq { m.seq = seq }
            messages[i] = m
        } else {
            messages.append(msg)
        }
        normaliseMessages()
    }

    private func normaliseMessages() {
        messages.sort { $0.at < $1.at }
        if messages.count > maxOlder { messages = Array(messages.suffix(maxOlder)) }
    }

    private func isSubtask(_ payload: [String: Any]) -> Bool {
        (payload["role"] as? String) == "subtask" || (payload["kind"] as? String) == "subtask"
            || (payload["message_type"] as? String) == "subtask"
            || (payload["is_subtask"] as? Bool) == true || (payload["isSubtask"] as? Bool) == true
    }

    // MARK: 发送

    func send(_ text: String) async -> Bool {
        guard connection == .online, let gw = gateway else { error = "尚未连接到网关"; return false }
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n")
        guard !normalized.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        guard normalized.count <= 8000 else { error = "消息过长（上限 8000 字）"; return false }
        guard !sending else { return false }
        sending = true
        defer { sending = false }
        do {
            let body: [String: Any] = [
                "items": [["type": "text", "text": normalized]],
                "node_id": deviceID,
                "capabilities": []
            ]
            let res = try await gw.http(verb: "POST", path: "/chat/stream", body: body, timeoutMs: 60_000)
            if res.status == 401 || res.status == 403 { connection = .loginRequired; return false }
            guard (200..<300).contains(res.status), let json = res.json, let messageID = json["message_id"] as? String, !messageID.isEmpty else {
                error = (400..<500).contains(res.status) ? "消息被服务端拒绝（HTTP \(res.status)）" : "发送结果未知，请稍后重试"
                return false
            }
            error = nil
            upsert(ChatMessage(id: messageID, role: "user", text: normalized, at: Date(), ended: true, turnId: nil, seq: nil))
            return true
        } catch {
            self.error = "发送失败：\(error.localizedDescription)"
            return false
        }
    }

    func dismissError() { error = nil }
}

// MARK: Cookie / 登录态

@MainActor
enum CookieSupport {
    nonisolated static let apiBase = "https://muse.ai"
    nonisolated static let userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36"

    static func allCookies(for id: UUID) async -> [HTTPCookie] {
        let store = WKWebsiteDataStore(forIdentifier: id)
        return await withCheckedContinuation { cont in
            store.httpCookieStore.getAllCookies { cont.resume(returning: $0) }
        }
    }

    static func cookieHeader(for id: UUID) async -> String? {
        let cookies = await allCookies(for: id).filter { $0.domain.hasSuffix("muse.ai") }
        guard cookies.contains(where: { $0.name == Rules.shared.sessionCookie }) else { return nil }
        return cookies.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
    }

    static func hasSession(for id: UUID) async -> Bool {
        await cookieHeader(for: id) != nil
    }

    nonisolated static func headers(cookie: String, hasBody: Bool) -> [String: String] {
        var h: [String: String] = [
            "Cookie": cookie,
            "Origin": apiBase,
            "Referer": apiBase + "/",
            "User-Agent": userAgent,
            "Accept": "*/*",
            "Accept-Language": "zh-CN,zh;q=0.9",
            "sec-ch-ua": "\"Chromium\";v=\"139\", \"Google Chrome\";v=\"139\", \"Not-A.Brand\";v=\"24\"",
            "sec-ch-ua-mobile": "?0",
            "sec-ch-ua-platform": "\"macOS\"",
            "sec-fetch-site": "same-origin",
            "sec-fetch-mode": "cors",
            "sec-fetch-dest": "empty"
        ]
        if hasBody { h["Content-Type"] = "application/json" }
        return h
    }

    nonisolated static func makeFetch(cookieHeader: String) -> GatewayFetch {
        let session: URLSession = {
            let config = URLSessionConfiguration.ephemeral
            config.timeoutIntervalForRequest = 20
            config.httpShouldSetCookies = false
            config.httpCookieAcceptPolicy = .never
            return URLSession(configuration: config)
        }()
        return { path, method, body in
            guard let url = URL(string: apiBase + path) else { throw GatewayError.gatewayUnavailable("BAD_URL") }
            var req = URLRequest(url: url)
            req.httpMethod = method
            req.timeoutInterval = 20
            for (k, v) in headers(cookie: cookieHeader, hasBody: body != nil) { req.setValue(v, forHTTPHeaderField: k) }
            req.httpBody = body
            let (data, resp) = try await session.data(for: req)
            return ((resp as? HTTPURLResponse)?.statusCode ?? 0, data)
        }
    }
}

func fetchAuthIdentity(cookie: String) async throws -> String {
    let fetch = CookieSupport.makeFetch(cookieHeader: cookie)
    let (status, data) = try await fetch("/api/auth/check", "POST", nil)
    if status == 401 || status == 403 { throw GatewayError.loginRequired }
    guard (200..<300).contains(status) else { throw GatewayError.http(status) }
    guard let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let vid = (json["viewer_id"] as? String) ?? (json["viewerId"] as? String), !vid.isEmpty else {
        throw GatewayError.protocolError("IDENTITY_UNKNOWN")
    }
    return vid
}

// MARK: JSON 小工具

func cleanText(_ s: String) -> String {
    s.replacingOccurrences(of: "\r\n", with: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
}

func intValue(_ v: Any?) -> Int? {
    if let i = v as? Int { return i }
    if let n = v as? NSNumber { return n.intValue }
    if let s = v as? String { return Int(s) }
    return nil
}

func doubleValue(_ v: Any?) -> Double? {
    if let d = v as? Double { return d }
    if let i = v as? Int { return Double(i) }
    if let n = v as? NSNumber { return n.doubleValue }
    if let s = v as? String { return Double(s) }
    return nil
}

private func extractTranscriptText(_ payload: [String: Any], messageId: String) -> String? {
    guard let transcript = payload["transcript"] as? [String: Any],
          let msgs = transcript["messages"] as? [[String: Any]] else { return nil }
    for m in msgs {
        let id = (m["message_id"] as? String) ?? (m["messageId"] as? String)
        guard id == messageId else { continue }
        if let content = (m["content"] as? String) ?? (m["display_text"] as? String), !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return cleanText(content)
        }
    }
    return nil
}
