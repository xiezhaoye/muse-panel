import SwiftUI

@main
struct MusePanelApp: App {
    @StateObject private var model = PanelModel()

    var body: some Scene {
        WindowGroup {
            LightweightRootView(model: model)
        }
    }
}
