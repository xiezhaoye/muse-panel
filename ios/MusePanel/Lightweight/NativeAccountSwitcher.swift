// 原生账号切换列表：添加、切换、改名、删除、排序（登录数据仍在每账号独立 WKWebsiteDataStore）。
import SwiftUI

struct NativeAccountSwitcher: View {
    @ObservedObject var model: PanelModel
    @Environment(\.dismiss) private var dismiss
    @State private var renaming: Account?
    @State private var newName = ""
    @State private var deleting: Account?
    @State private var editMode: EditMode = .inactive

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(model.store.listed.isEmpty ? model.store.accounts : model.store.listed) { a in
                        row(a)
                            .contentShape(Rectangle())
                            .onTapGesture {
                                model.select(a.id)
                                if model.store.account(a.id)?.loggedIn == false { model.requestLogin(a.id) }
                                dismiss()
                            }
                            .contextMenu {
                                Button("改名", systemImage: "pencil") { startRename(a) }
                                if a.loggedIn == false {
                                    Button("登录", systemImage: "person.crop.circle") { model.requestLogin(a.id); dismiss() }
                                }
                                Button("删除", systemImage: "trash", role: .destructive) { deleting = a }
                            }
                            .swipeActions {
                                Button("删除", role: .destructive) { deleting = a }
                                Button("改名") { startRename(a) }.tint(.orange)
                            }
                    }
                    .onMove { model.move(from: $0, to: $1) }
                }
                Section {
                    Button {
                        model.addAccount()
                        dismiss()
                    } label: {
                        Label("添加账号", systemImage: "plus.circle.fill")
                    }
                }
            }
            .environment(\.editMode, $editMode)
            .navigationTitle("账号")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(editMode.isEditing ? "完成排序" : "排序") {
                        withAnimation { editMode = editMode.isEditing ? .inactive : .active }
                    }
                }
                ToolbarItem(placement: .topBarTrailing) { Button("完成") { dismiss() } }
            }
            .alert("改名", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
                TextField("名字", text: $newName)
                Button("取消", role: .cancel) {}
                Button("保存") { if let a = renaming { model.rename(a.id, to: newName) } }
            }
            .confirmationDialog(
                "删除「\(deleting?.name ?? "")」？",
                isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                titleVisibility: .visible
            ) {
                Button("删除账号和登录数据", role: .destructive) {
                    if let a = deleting { model.delete(a.id) }
                }
            } message: {
                Text("这台手机上该账号的登录状态会被清除，之后需要重新登录。")
            }
        }
    }

    private func row(_ a: Account) -> some View {
        let isCurrent = a.id == model.store.currentID
        return HStack(spacing: 12) {
            Text(a.initial)
                .font(.headline)
                .foregroundStyle(.white)
                .frame(width: 36, height: 36)
                .background(Circle().fill(Color(hex: a.colorHex)))
            VStack(alignment: .leading, spacing: 2) {
                Text(a.name).font(.body)
                if a.loggedIn == false {
                    Text("未登录").font(.caption).foregroundStyle(.secondary)
                } else if a.id == model.session?.accountID {
                    Text(model.session?.connection == .online ? "在线" : "连接中")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer()
            if isCurrent {
                Image(systemName: "checkmark").foregroundStyle(.tint).fontWeight(.semibold)
            }
        }
        .padding(.vertical, 2)
    }

    private func startRename(_ a: Account) {
        newName = a.name
        renaming = a
    }
}
