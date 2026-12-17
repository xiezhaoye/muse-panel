// Muse 轻量网关客户端：HTTP API（登录态）→ Noise_XX WebSocket → HTTP-over-Noise。
// 与桌面端 src/main/chat/lightweight/gateway.ts 对齐；只由本机已登录账号使用，不导出凭据。
import Foundation

typealias GatewayFetch = (_ path: String, _ method: String, _ body: Data?) async throws -> (Int, Data)

struct GatewayHttpResult {
    let status: Int
    let headers: [(String, String)]
    let body: Data

    var text: String { String(decoding: body, as: UTF8.self) }
    var json: [String: Any]? {
        (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
    }
}

struct GatewayStreamHandle {
    let streamId: Int
    let status: Int
    let cancel: @MainActor () -> Void
}

@MainActor
final class GatewayClient: NSObject {
    var onClose: (() -> Void)?

    private let fetch: GatewayFetch
    private let allowWake: Bool
    private let connectDelaysMs: [Int]
    private let wsBase: String

    private var ws: URLSessionWebSocketTask?
    private var wsSession: URLSession?
    private var sendCipher: CipherState?
    private var recvCipher: CipherState?
    private var streamSeq = 0
    private var channels: [Int: Channel] = [:]
    private var assemblies: [UInt64: Assembly] = [:]
    private var receiveTask: Task<Void, Never>?
    private var openCont: CheckedContinuation<Void, Error>?
    private var openTimeoutTask: Task<Void, Never>?
    private var closed = true
    private var opened = false
    private var closeNotified = false

    // 发送串行门：Noise 加密顺序必须与实际 WebSocket 发送顺序一致
    private var sendBusy = false
    private var sendWaiters: [CheckedContinuation<Void, Never>] = []

    private struct Assembly {
        let total: Int
        var parts: [Data?]
        var count: Int
    }

    @MainActor
    private final class Channel {
        let streamId: Int
        let streaming: Bool
        var status = 0
        var headers: [(String, String)] = []
        var headResolved = false
        var headCont: CheckedContinuation<Int, Error>?
        var doneCont: CheckedContinuation<GatewayHttpResult, Error>?
        var onData: ((Data) -> Void)?
        var onEnd: (() -> Void)?
        var parts: [Data] = []
        var totalBytes = 0
        var maxBytes: Int?
        var finished = false
        var timeoutTask: Task<Void, Never>?

        init(streamId: Int, streaming: Bool, onData: ((Data) -> Void)? = nil, onEnd: (() -> Void)? = nil, maxBytes: Int? = nil) {
            self.streamId = streamId
            self.streaming = streaming
            self.onData = onData
            self.onEnd = onEnd
            self.maxBytes = maxBytes
        }
    }

    init(fetch: @escaping GatewayFetch, allowWake: Bool = true, connectDelaysMs: [Int] = [0, 1500, 3000, 5000, 8000], wsBase: String = "wss://hatch.metaaivm.com/v1/noise") {
        self.fetch = fetch
        self.allowWake = allowWake
        self.connectDelaysMs = connectDelaysMs
        self.wsBase = wsBase
    }

    // MARK: 连接

    func connect() async throws {
        var lastError: Error = GatewayError.gatewayUnavailable("GATEWAY_UNREACHABLE")
        for attempt in 0..<connectDelaysMs.count {
            if attempt > 0 {
                let ms = connectDelaysMs[attempt]
                try? await Task.sleep(nanoseconds: UInt64(ms) * 1_000_000)
            }
            do {
                try await connectOnce()
                return
            } catch let e as GatewayError {
                lastError = e
                if case .rvChallengeUnsupported = e {
                    teardownSocket(notify: false)
                    throw e
                }
                if allowWake {
                    try? await requestWake(attempt: attempt)
                } else {
                    break
                }
            } catch {
                lastError = error
                if allowWake { try? await requestWake(attempt: attempt) } else { break }
            }
        }
        teardownSocket(notify: false)
        throw lastError
    }

    private func connectOnce() async throws {
        teardownSocket(notify: false)
        closed = false
        closeNotified = false
        opened = false

        let (sessStatus, sessData) = try await fetch("/api/session?vm_state=live", "GET", nil)
        guard (200..<300).contains(sessStatus), let sess = jsonObject(sessData) else {
            throw GatewayError.gatewayUnavailable("GATEWAY_HTTP_\(sessStatus)")
        }
        let endpoint = (sess["endpoint_url"] as? String) ?? ""
        let vmName = (sess["vm_name"] as? String) ?? ""
        let vmId = (sess["vm_id"] as? String) ?? ""
        guard !endpoint.isEmpty, !(vmName.isEmpty && vmId.isEmpty) else {
            throw GatewayError.gatewayUnavailable("GATEWAY_NO_VM")
        }
        let tokenBody = try JSONSerialization.data(withJSONObject: ["vmAddress": endpoint, "vmName": vmName.isEmpty ? vmId : vmName])
        let (tokStatus, tokData) = try await fetch("/api/hatch/token", "POST", tokenBody)
        guard (200..<300).contains(tokStatus), let tok = jsonObject(tokData),
              let token = tok["token"] as? String, !token.isEmpty else {
            throw GatewayError.gatewayUnavailable("GATEWAY_NO_TOKEN")
        }
        var comps = URLComponents(string: wsBase)!
        var items: [URLQueryItem] = [
            URLQueryItem(name: "vm_id", value: vmName.isEmpty ? vmId : vmName),
            URLQueryItem(name: "auth_token", value: token),
            URLQueryItem(name: "app_id", value: "hatch-web"),
            URLQueryItem(name: "app_version", value: "2"),
            URLQueryItem(name: "request_id", value: UUID().uuidString)
        ]
        if let notary = tok["notary_token"] as? String, !notary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "notary_token", value: notary))
        }
        comps.queryItems = items
        guard let url = comps.url else { throw GatewayError.gatewayUnavailable("GATEWAY_BAD_URL") }
        try await openWebSocket(url)
    }

    private func requestWake(attempt: Int) async throws {
        let (status, data) = try await fetch("/api/session?vm_state=live", "GET", nil)
        guard (200..<300).contains(status), let sess = jsonObject(data), let vmId = sess["vm_id"] as? String, !vmId.isEmpty else { return }
        let body = try JSONSerialization.data(withJSONObject: [
            "vm_id": vmId,
            "retry_count": attempt,
            "connect_attempt_id": UUID().uuidString,
            "wake_trigger": "connect"
        ])
        _ = try? await fetch("/api/hatch/vm/wake", "POST", body)
    }

    private func openWebSocket(_ url: URL) async throws {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 30
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        let task = session.webSocketTask(with: url)
        self.wsSession = session
        self.ws = task
        self.closed = false
        self.opened = false

        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            self.openCont = cont
            self.openTimeoutTask?.cancel()
            self.openTimeoutTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 10_000_000_000)
                guard !Task.isCancelled, let self, self.openCont != nil else { return }
                self.openCont?.resume(throwing: GatewayError.timeout)
                self.openCont = nil
                task.cancel(with: .goingAway, reason: nil)
            }
            task.resume()
        }

        // Noise_XX 握手
        let hs = NoiseXX()
        let random = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
        let m1 = try hs.writeMessage1(payload: Proto.fBytes(1, random))
        try await task.send(.data(m1))
        let msg2 = try await task.receive()
        let m2: Data
        switch msg2 {
        case .data(let d): m2 = d
        case .string(let s): m2 = Data(s.utf8)
        @unknown default: throw GatewayError.protocolError("bad handshake message")
        }
        let payload2 = try hs.readMessage2(m2)
        if let state = parseRvChallenge(payload2) {
            throw GatewayError.rvChallengeUnsupported(state)
        }
        let m3 = try hs.writeMessage3(payload: Data())
        try await task.send(.data(m3))
        let keys = hs.split()
        self.sendCipher = keys.send
        self.recvCipher = keys.recv
        self.opened = true
        self.startReceiveLoop()
    }

    private func startReceiveLoop() {
        receiveTask?.cancel()
        receiveTask = Task { @MainActor [weak self] in
            while let self, let task = self.ws, !Task.isCancelled, !self.closed {
                do {
                    let msg = try await task.receive()
                    switch msg {
                    case .data(let d):
                        try await self.pushRaw(d)
                    case .string(let s):
                        if let d = s.data(using: .utf8) { try await self.pushRaw(d) }
                    @unknown default:
                        break
                    }
                } catch {
                    if !Task.isCancelled, self.ws === task {
                        self.handleClose()
                    }
                    break
                }
            }
        }
    }

    func close() {
        teardownSocket(notify: false)
        closed = true
    }

    private func teardownSocket(notify: Bool) {
        closed = true
        receiveTask?.cancel()
        receiveTask = nil
        openTimeoutTask?.cancel()
        openTimeoutTask = nil
        if let c = openCont {
            openCont = nil
            c.resume(throwing: GatewayError.closed)
        }
        ws?.cancel(with: .goingAway, reason: nil)
        ws = nil
        wsSession?.invalidateAndCancel()
        wsSession = nil
        sendCipher = nil
        recvCipher = nil
        opened = false
        for ch in Array(channels.values) { failChannel(ch, GatewayError.closed) }
        channels.removeAll()
        assemblies.removeAll()
        if notify { onClose?() }
    }

    private func handleClose() {
        if closed { return }
        closed = true
        opened = false
        if let c = openCont {
            openCont = nil
            c.resume(throwing: GatewayError.gatewayUnavailable("GATEWAY_WS_CLOSED"))
        }
        receiveTask?.cancel()
        receiveTask = nil
        openTimeoutTask?.cancel()
        openTimeoutTask = nil
        ws = nil
        wsSession?.invalidateAndCancel()
        wsSession = nil
        sendCipher = nil
        recvCipher = nil
        for ch in Array(channels.values) { failChannel(ch, GatewayError.closed) }
        channels.removeAll()
        assemblies.removeAll()
        if !closeNotified {
            closeNotified = true
            onClose?()
        }
    }

    private func handleOpen() {
        openTimeoutTask?.cancel()
        openTimeoutTask = nil
        if let c = openCont {
            openCont = nil
            c.resume()
        }
    }

    // MARK: Noise / 帧路由

    private func pushRaw(_ raw: Data) async throws {
        guard let recv = recvCipher, !closed else { throw GatewayError.closed }
        let pt = try recv.decrypt(ad: Data(), ct: raw)
        let frame = try Proto.decodeNoiseTransportFrame(pt)
        var whole: Data
        if frame.total > 1 {
            var asm = assemblies[frame.chunkId] ?? Assembly(total: frame.total, parts: Array(repeating: nil, count: frame.total), count: 0)
            if asm.parts[frame.index] == nil { asm.count += 1 }
            asm.parts[frame.index] = frame.payload
            if asm.count < asm.total {
                assemblies[frame.chunkId] = asm
                return
            }
            assemblies.removeValue(forKey: frame.chunkId)
            var joined = Data()
            for p in asm.parts { if let p { joined.append(p) } }
            whole = joined
        } else {
            whole = frame.payload
        }
        guard let decoded = try Proto.decodeServiceResponse(whole) else { return }
        switch decoded {
        case .response(let streamId, let status, let headers, let inline, let endBody):
            guard let ch = channels[streamId] else { return }
            ch.status = status
            ch.headers = headers
            if !ch.headResolved {
                ch.headResolved = true
                if ch.streaming {
                    ch.timeoutTask?.cancel()
                    ch.timeoutTask = nil
                    let cont = ch.headCont
                    ch.headCont = nil
                    cont?.resume(returning: status)
                }
            }
            if !inline.isEmpty { deliver(ch, inline) }
            if endBody && !ch.streaming { finish(ch) }
        case .bodyChunk(let streamId, let data, let endBody):
            guard let ch = channels[streamId] else { return }
            if !data.isEmpty { deliver(ch, data) }
            if endBody { finish(ch) }
        case .reset(let streamId, let code, let reason):
            guard let ch = channels[streamId] else { return }
            failChannel(ch, GatewayError.protocolError("GATEWAY_RESET \(code) \(reason)"))
            channels.removeValue(forKey: streamId)
        }
    }

    private func deliver(_ ch: Channel, _ data: Data) {
        guard !ch.finished else { return }
        ch.totalBytes += data.count
        if let maxBytes = ch.maxBytes, ch.totalBytes > maxBytes {
            failChannel(ch, GatewayError.protocolError("GATEWAY_RESPONSE_TOO_LARGE"))
            return
        }
        if ch.streaming {
            ch.onData?(data)
        } else {
            ch.parts.append(data)
        }
    }

    private func finish(_ ch: Channel) {
        guard !ch.finished else { return }
        ch.finished = true
        ch.timeoutTask?.cancel()
        ch.timeoutTask = nil
        channels.removeValue(forKey: ch.streamId)
        if ch.streaming {
            ch.onEnd?()
            return
        }
        var body = Data()
        for p in ch.parts { body.append(p) }
        let res = GatewayHttpResult(status: ch.status, headers: ch.headers, body: body)
        let cont = ch.doneCont
        ch.doneCont = nil
        cont?.resume(returning: res)
    }

    private func failChannel(_ ch: Channel, _ err: Error) {
        guard !ch.finished else { return }
        ch.finished = true
        ch.timeoutTask?.cancel()
        ch.timeoutTask = nil
        channels.removeValue(forKey: ch.streamId)
        if let c = ch.headCont {
            ch.headCont = nil
            c.resume(throwing: err)
        }
        if let c = ch.doneCont {
            ch.doneCont = nil
            c.resume(throwing: err)
        }
        if ch.streaming && ch.headResolved { ch.onEnd?() }
    }

    // MARK: 请求与订阅

    private func nextStreamId() -> Int {
        streamSeq += 1
        return streamSeq
    }

    private func defaultHeaders(hasBody: Bool) -> [(String, String)] {
        var h: [(String, String)] = [
            ("x-app-id", "hatch-web"),
            ("x-request-id", UUID().uuidString),
            ("accept-language", "zh-CN")
        ]
        if hasBody { h.append(("content-type", "application/json")) }
        return h
    }

    func http(verb: String, path: String, body: Any? = nil, headers: [(String, String)] = [], timeoutMs: Int = 60_000, maxBytes: Int? = nil) async throws -> GatewayHttpResult {
        guard ws != nil, !closed else { throw GatewayError.notConnected }
        let streamId = nextStreamId()
        let bodyData: Data? = try body.map { try JSONSerialization.data(withJSONObject: $0) }
        let hs = defaultHeaders(hasBody: bodyData != nil) + headers
        let appReq = Proto.encodeAppRequest(verb: verb, path: path, headers: hs, body: bodyData)
        let ch = Channel(streamId: streamId, streaming: false, maxBytes: maxBytes)
        ch.timeoutTask = makeTimeout(streamId: streamId, timeoutMs: timeoutMs)
        channels[streamId] = ch
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<GatewayHttpResult, Error>) in
            ch.doneCont = cont
            Task { @MainActor [weak self] in
                guard let self else { return }
                do { try await self.sendPayload(streamId: streamId, appReq: appReq) }
                catch { self.failChannel(ch, error) }
            }
        }
    }

    func openStream(verb: String = "POST", path: String, body: Any, timeoutMs: Int = 20_000,
                    onData: @escaping @MainActor (Data) -> Void,
                    onEnd: @escaping @MainActor () -> Void) async throws -> GatewayStreamHandle {
        guard ws != nil, !closed else { throw GatewayError.notConnected }
        let streamId = nextStreamId()
        let bodyData: Data? = try JSONSerialization.data(withJSONObject: body)
        let hs = defaultHeaders(hasBody: bodyData != nil)
        let appReq = Proto.encodeAppRequest(verb: verb, path: path, headers: hs, body: bodyData)
        let ch = Channel(streamId: streamId, streaming: true, onData: onData, onEnd: onEnd)
        ch.timeoutTask = makeTimeout(streamId: streamId, timeoutMs: timeoutMs)
        channels[streamId] = ch
        let status = try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Int, Error>) in
            ch.headCont = cont
            Task { @MainActor [weak self] in
                guard let self else { return }
                do { try await self.sendPayload(streamId: streamId, appReq: appReq) }
                catch { self.failChannel(ch, error) }
            }
        }
        return GatewayStreamHandle(streamId: streamId, status: status) { [weak self] in
            guard let self else { return }
            if let c = self.channels[streamId] {
                self.failChannel(c, GatewayError.closed)
            }
            Task { @MainActor [weak self] in
                try? await self?.sendServicePayload(Proto.encodeServiceReset(streamId: streamId))
            }
        }
    }

    private func makeTimeout(streamId: Int, timeoutMs: Int) -> Task<Void, Never> {
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(max(50, timeoutMs)) * 1_000_000)
            guard !Task.isCancelled, let self, let ch = self.channels[streamId], !ch.finished else { return }
            self.failChannel(ch, GatewayError.timeout)
        }
    }

    // MARK: 发送（串行门保证 Noise nonce 顺序与 WebSocket 发送顺序一致）

    private func acquireSend() async {
        if !sendBusy {
            sendBusy = true
            return
        }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            sendWaiters.append(cont)
        }
    }

    private func releaseSend() {
        if sendWaiters.isEmpty {
            sendBusy = false
        } else {
            let c = sendWaiters.removeFirst()
            c.resume()
        }
    }

    private func sendPayload(streamId: Int, appReq: Data) async throws {
        let svc = Proto.encodeServiceRequest(streamId: streamId, appReq: appReq)
        let chunkId = UInt64.random(in: 1...UInt64.max)
        let frames = Proto.encodeNoiseChunkFrames(chunkId: chunkId, payload: svc)
        try await transmit(frames)
    }

    private func sendServicePayload(_ svc: Data) async throws {
        let chunkId = UInt64.random(in: 1...UInt64.max)
        let frames = Proto.encodeNoiseChunkFrames(chunkId: chunkId, payload: svc)
        try await transmit(frames)
    }

    private func transmit(_ frames: [Data]) async throws {
        await acquireSend()
        defer { releaseSend() }
        guard let ws, let cipher = sendCipher, !closed else { throw GatewayError.notConnected }
        for f in frames {
            let enc = try cipher.encrypt(ad: Data(), pt: f)
            try await ws.send(.data(enc))
        }
    }
}

extension GatewayClient: URLSessionWebSocketDelegate {
    nonisolated func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        Task { @MainActor [weak self] in
            guard let self, self.ws === webSocketTask else { return }
            self.handleOpen()
        }
    }

    nonisolated func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        Task { @MainActor [weak self] in
            guard let self, self.ws === webSocketTask else { return }
            self.handleClose()
        }
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let wsTask = task as? URLSessionWebSocketTask {
            Task { @MainActor [weak self] in
                guard let self, self.ws === wsTask else { return }
                self.handleClose()
            }
        }
    }
}

private func jsonObject(_ data: Data) -> [String: Any]? {
    (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
}
