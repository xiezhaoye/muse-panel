// 登录窗口：每个账号仍用同一个 WKWebsiteDataStore(forIdentifier: UUID) 加载官网登录页，
// 登录成功后由原生轮询 Cookie + /api/auth/check 自动关闭，聊天全部转到原生轻量网关。
import SwiftUI
import WebKit

struct LoginWebView: UIViewRepresentable {
    let accountID: UUID

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = WKWebsiteDataStore(forIdentifier: accountID)
        cfg.defaultWebpagePreferences.allowsContentJavaScript = true
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = .all
        let wv = WKWebView(frame: .zero, configuration: cfg)
        wv.uiDelegate = context.coordinator
        wv.navigationDelegate = context.coordinator
        wv.allowsBackForwardNavigationGestures = true
        wv.isInspectable = true
        wv.load(URLRequest(url: Rules.shared.homeURL))
        return wv
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKUIDelegate, WKNavigationDelegate {
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if action.targetFrame == nil { webView.load(action.request) }
            return nil
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
            guard let url = action.request.url, let scheme = url.scheme?.lowercased() else {
                decisionHandler(.allow); return
            }
            if ["http", "https", "about", "blob", "data"].contains(scheme) {
                decisionHandler(Rules.shared.blockedHosts.contains(url.host ?? "") ? .cancel : .allow)
            } else {
                decisionHandler(.cancel)
            }
        }
    }
}

struct LoginSheet: View {
    @ObservedObject var model: PanelModel
    let accountID: UUID
    @Environment(\.dismiss) private var dismiss
    @State private var checking = false

    var body: some View {
        NavigationStack {
            ZStack(alignment: .top) {
                LoginWebView(accountID: accountID)
                    .ignoresSafeArea(edges: .bottom)
                if checking {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text("正在确认登录…")
                    }
                    .font(.caption)
                    .padding(.horizontal, 12).padding(.vertical, 6)
                    .background(.regularMaterial, in: Capsule())
                    .padding(.top, 6)
                }
            }
            .navigationTitle("登录 \(model.store.account(accountID)?.name ?? "Muse 账号")")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("取消") {
                        model.cancelLogin()
                        dismiss()
                    }
                }
            }
        }
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard !Task.isCancelled else { return }
                guard let cookie = await CookieSupport.cookieHeader(for: accountID) else { continue }
                if (try? await fetchAuthIdentity(cookie: cookie)) != nil {
                    await MainActor.run {
                        checking = true
                        model.didLogin(accountID)
                        dismiss()
                    }
                    return
                }
            }
        }
    }
}
