// 移动端（iOS）轻量聊天装配：账号列表 + 当前账号原生聊天会话；WKWebView 只用于登录。
import SwiftUI
import WebKit

@MainActor
final class PanelModel: ObservableObject {
    let store = AccountStore()
    @Published private(set) var session: ChatSession?
    @Published var showSwitcher = false
    @Published var showLogin = false
    @Published var loginAccountID: UUID?

    init() {
        if store.accounts.isEmpty {
            let a = store.add()
            store.select(a.id)
        }
        if store.currentID == nil, let first = store.listed.first ?? store.accounts.first {
            store.select(first.id)
        }
        if let id = store.currentID { openSession(id) }
    }

    func openSession(_ id: UUID) {
        guard let account = store.account(id) else { return }
        session?.close()
        let s = ChatSession(accountID: id)
        session = s
        s.start()
        if account.loggedIn == false {
            loginAccountID = id
            showLogin = true
        }
    }

    func select(_ id: UUID) {
        guard id != store.currentID else { return }
        store.select(id)
        showSwitcher = false
        openSession(id)
    }

    func addAccount() {
        let a = store.add()
        store.select(a.id)
        showSwitcher = false
        openSession(a.id)
        loginAccountID = a.id
        showLogin = true
    }

    func requestLogin(_ id: UUID? = nil) {
        let target = id ?? store.currentID
        guard let target else { return }
        loginAccountID = target
        showLogin = true
    }

    func didLogin(_ id: UUID) {
        store.setLoggedIn(id, true)
        showLogin = false
        loginAccountID = nil
        if id == store.currentID {
            session?.start()
        } else {
            store.select(id)
            openSession(id)
        }
    }

    func cancelLogin() {
        showLogin = false
        if let id = loginAccountID, store.account(id)?.loggedIn == false, store.account(id)?.keepLoaded != true {
            // 新建未登录账号取消后保留为未登录（列表隐藏），不再自动清空数据；用户可再次添加或切换
        }
        loginAccountID = nil
    }

    func rename(_ id: UUID, to name: String) {
        store.rename(id, to: name)
    }

    func move(from source: IndexSet, to destination: Int) {
        store.moveListed(from: source, to: destination)
    }

    func delete(_ id: UUID) {
        let wasCurrent = id == store.currentID
        if wasCurrent { session?.close(); session = nil }
        store.remove(id)
        SnapshotStore.remove(id)
        UserDefaults.standard.removeObject(forKey: "muse.mobile.identity.\(id.uuidString)")
        UserDefaults.standard.removeObject(forKey: "muse.mobile.device.\(id.uuidString)")
        UserDefaults.standard.removeObject(forKey: "muse.mobile.draft.\(id.uuidString)")
        Task {
            try? await Task.sleep(for: .milliseconds(300))
            try? await WKWebsiteDataStore.remove(forIdentifier: id)
        }
        if store.accounts.isEmpty {
            let a = store.add()
            store.select(a.id)
        }
        if wasCurrent, let next = store.currentID ?? store.listed.first?.id ?? store.accounts.first?.id {
            if id != next { openSession(next) }
        }
    }
}
