import AppKit
import SwiftUI

@main
struct AgentBoardApp: App {
    @NSApplicationDelegateAdaptor(Delegate.self) private var delegate

    var body: some Scene {
        Window("Agent Board", id: "main") {
            ContentView()
                .environment(delegate.model)
                .frame(minWidth: 480, minHeight: 320)
        }
        .defaultSize(width: 720, height: 480)
    }
}

@MainActor
final class Delegate: NSObject, NSApplicationDelegate {
    let model = AppModel()
    private var driver: Driver?

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Launched as a bare binary from a shell, the app would otherwise have no Dock icon or key window.
        NSApplication.shared.setActivationPolicy(.regular)
        NSApplication.shared.activate(ignoringOtherApps: true)
        let arguments = CommandLine.arguments
        if let at = arguments.firstIndex(of: "--driver"), at + 1 < arguments.count, let port = UInt16(arguments[at + 1]) {
            let driver = Driver(model: model)
            do {
                try driver.start(port: port)
                self.driver = driver
            } catch {
                FileHandle.standardError.write(Data("AgentBoard: --driver \(port): \(error)\n".utf8))
            }
        }
        model.start()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationWillTerminate(_ notification: Notification) { model.sidecar.stop() }
}

struct ContentView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let notice = model.notice {
                Text(notice)
                    .font(.callout)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.orange.opacity(0.15), in: .rect(cornerRadius: 6))
            }
            if let tree = model.tree {
                NodeView(node: tree)
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
            Spacer(minLength: 0)
        }
        .padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .navigationTitle(model.title)
    }
}
