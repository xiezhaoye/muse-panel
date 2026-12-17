// 原生轻量聊天界面：主聊天历史 + 订阅流式 + 发送；登录仅通过独立 WKWebView 登录页。
import SwiftUI

struct LightweightChatView: View {
    @ObservedObject var model: PanelModel
    @ObservedObject var session: ChatSession
    @State private var draft: String
    @State private var scrollID: String?
    @State private var showAccountMenu = false
    @FocusState private var inputFocused: Bool

    init(model: PanelModel, session: ChatSession) {
        self.model = model
        self.session = session
        let key = "muse.mobile.draft.\(session.accountID.uuidString)"
        _draft = State(initialValue: UserDefaults.standard.string(forKey: key) ?? "")
    }

    private var account: Account? { model.store.account(session.accountID) }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            if session.connection == .loginRequired {
                loginPrompt
            } else {
                chatList
            }
            if let err = session.error, !err.isEmpty {
                errorBar(err)
            }
            composer
        }
        .background(Color(uiColor: .systemGroupedBackground))
        .onChange(of: draft) { _, newValue in
            UserDefaults.standard.set(newValue, forKey: "muse.mobile.draft.\(session.accountID.uuidString)")
        }
        .onChange(of: session.connection) { _, state in
            if state == .loginRequired { model.requestLogin(session.accountID) }
        }
        .onChange(of: session.messages.last?.id) { _, _ in
            scrollToBottom(animated: true)
        }
        .onChange(of: session.messages.last?.text.count) { _, _ in
            scrollToBottom(animated: false)
        }
        .onAppear { scrollToBottom(animated: false) }
        .task {
            if session.connection == .idle { session.start() }
        }
    }

    private var header: some View {
        HStack(spacing: 10) {
            Button {
                model.showSwitcher = true
            } label: {
                Text(account?.initial ?? "?")
                    .font(.headline)
                    .foregroundStyle(.white)
                    .frame(width: 32, height: 32)
                    .background(Circle().fill(Color(hex: account?.colorHex ?? "#007AFF")))
            }
            .accessibilityLabel("切换账号")
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text(account?.name ?? "Muse")
                        .font(.headline)
                        .lineLimit(1)
                    connectionDot
                }
                Text(statusText)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer()
            Button {
                session.retry()
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 16, weight: .semibold))
                    .frame(width: 34, height: 34)
            }
            .accessibilityLabel("重新连接")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color(uiColor: .systemBackground))
    }

    private var connectionDot: some View {
        Group {
            switch session.connection {
            case .online: Circle().fill(.green)
            case .connecting: ProgressView().controlSize(.mini)
            case .loginRequired, .blocked: Circle().fill(.red)
            case .offline, .idle: Circle().fill(.orange)
            }
        }
        .frame(width: 9, height: 9)
    }

    private var statusText: String {
        switch session.connection {
        case .online:
            if let name = session.identityName, !name.isEmpty { return "在线 · 身份 \(name)" }
            return "在线"
        case .connecting: return "正在连接网关…（云端会话唤醒可能需要十几秒）"
        case .offline: return "离线，正在自动重连…"
        case .loginRequired: return "需要登录 Muse 账号"
        case .blocked(let reason): return reason
        case .idle: return "尚未连接"
        }
    }

    private var loginPrompt: some View {
        VStack(spacing: 12) {
            Spacer()
            Image(systemName: "person.crop.circle.badge.exclamationmark")
                .font(.system(size: 42))
                .foregroundStyle(.secondary)
            Text("尚未登录 Muse 账号，或登录已失效。")
                .font(.callout)
                .foregroundStyle(.secondary)
            Button("登录 Muse 账号") {
                model.requestLogin(session.accountID)
            }
            .buttonStyle(.borderedProminent)
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var chatList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if session.hasMoreHistory && !session.messages.isEmpty {
                        Button {
                            Task { await session.loadOlder() }
                        } label: {
                            if session.loadingOlder {
                                ProgressView().controlSize(.small)
                            } else {
                                Text("加载更早消息")
                            }
                        }
                        .font(.caption)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 4)
                        .disabled(session.loadingOlder)
                    }
                    if session.connection == .connecting && session.messages.isEmpty {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("正在加载聊天历史…").font(.caption).foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.top, 30)
                    }
                    ForEach(session.messages) { msg in
                        bubble(msg)
                            .id(msg.id)
                    }
                    if session.working || session.messages.last.map({ $0.role == "assistant" && !$0.ended }) == true {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.small)
                            Text("正在生成回复…").font(.caption).foregroundStyle(.secondary)
                        }
                        .padding(.horizontal, 4)
                    }
                    Color.clear.frame(height: 1).id("bottom-anchor")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            }
            .onChange(of: scrollID) { _, _ in }
            .onChange(of: session.messages.last?.text.count) { _, _ in
                withAnimation(.easeOut(duration: 0.12)) {
                    proxy.scrollTo("bottom-anchor", anchor: .bottom)
                }
            }
            .onAppear {
                DispatchQueue.main.async {
                    proxy.scrollTo("bottom-anchor", anchor: .bottom)
                }
            }
            .onChange(of: session.messages.last?.id) { _, _ in
                withAnimation(.easeOut(duration: 0.15)) {
                    proxy.scrollTo("bottom-anchor", anchor: .bottom)
                }
            }
        }
    }

    private func bubble(_ msg: ChatMessage) -> some View {
        HStack {
            if msg.role == "user" { Spacer(minLength: 40) }
            VStack(alignment: .leading, spacing: 3) {
                if msg.text.isEmpty && msg.role == "assistant" && !msg.ended {
                    HStack(spacing: 5) {
                        ProgressView().controlSize(.small)
                        Text("正在思考…").font(.caption).foregroundStyle(.secondary)
                    }
                } else {
                    Text(msg.text)
                        .font(.system(size: 15))
                        .textSelection(.enabled)
                }
                Text(msg.at, style: .time)
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
                    .opacity(0.75)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(msg.role == "user" ? Color.accentColor.opacity(0.88) : Color(uiColor: .secondarySystemGroupedBackground))
            )
            .foregroundStyle(msg.role == "user" ? Color.white : Color.primary)
            if msg.role != "user" { Spacer(minLength: 40) }
        }
        .frame(maxWidth: .infinity, alignment: msg.role == "user" ? .trailing : .leading)
    }

    private func errorBar(_ text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            Text(text).font(.caption).lineLimit(3)
            Spacer()
            Button("关闭") { session.dismissError() }.font(.caption)
        }
        .padding(.horizontal, 12).padding(.vertical, 7)
        .background(Color.orange.opacity(0.12))
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField("消息", text: $draft, axis: .vertical)
                .lineLimit(1...5)
                .focused($inputFocused)
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            Button {
                let text = draft
                guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, session.connection == .online, !session.sending else { return }
                draft = ""
                inputFocused = false
                Task {
                    let ok = await session.send(text)
                    if !ok { draft = text }
                }
            } label: {
                if session.sending {
                    ProgressView().controlSize(.small).frame(width: 34, height: 34)
                } else {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(.white)
                        .frame(width: 34, height: 34)
                        .background(Circle().fill(session.connection == .online && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? Color.accentColor : Color.gray.opacity(0.45)))
                }
            }
            .disabled(session.connection != .online || session.sending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityLabel("发送")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(Color(uiColor: .systemBackground))
    }

    private func scrollToBottom(animated: Bool) {
        // 由 ScrollViewReader 的 onChange 负责实际滚动；这里保留空方法兼容调用
        scrollID = session.messages.last?.id
    }
}

struct LightweightRootView: View {
    @ObservedObject var model: PanelModel
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            if let session = model.session {
                LightweightChatView(model: model, session: session)
                    .id(session.accountID)
            } else {
                ProgressView("加载中…")
            }
        }
        .sheet(isPresented: $model.showSwitcher) {
            NativeAccountSwitcher(model: model)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $model.showLogin, onDismiss: {
            model.cancelLogin()
        }) {
            if let id = model.loginAccountID ?? model.store.currentID {
                LoginSheet(model: model, accountID: id)
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                if let s = model.session, s.connection == .offline || s.connection == .idle {
                    s.retry()
                }
            }
        }
    }
}
