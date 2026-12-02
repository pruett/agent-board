import AppKit
import Foundation
import Observation

/// What the window draws: the last tree the core sent, its title, and a note when something is wrong.
@MainActor @Observable
final class AppModel {
    var tree: Node?
    /// Events sent to the core, and how many of them the core reported handled with the last tree.
    /// When `processed >= dispatched` the tree reflects everything sent, so its field values win over
    /// what a focused field holds (the composer clearing after Send); otherwise an event is in flight.
    private(set) var dispatched = 0
    private(set) var processed: Int?
    var caughtUp: Bool { processed.map { $0 >= dispatched } ?? false }
    var title = "Agent Board"
    var notice: String?
    let sidecar = Sidecar()

    func start() {
        let config = UiConfig.load()
        if config == nil { notice = "No config: run agent-board init" }
        sidecar.start(config: config ?? UiConfig(), model: self)
    }

    func render(_ tree: Node, processed: Int?) {
        self.processed = processed
        self.tree = tree
    }

    /// Sends a node's handler to the core; `payload` is `{ value }` for a field's onInput.
    func fire(_ handler: String?, payload: [String: Any]? = nil) {
        guard let handler else { return }
        var event: [String: Any] = ["t": "event", "handler": handler]
        if let payload { event["payload"] = payload }
        dispatched += 1
        sidecar.send(event)
    }
}

/// The core as a child process speaking contract E over its stdin and stdout.
/// Config goes in as the first stdin line, never as an argument or environment variable.
final class Sidecar: @unchecked Sendable {
    private var process: Process?
    private var input: FileHandle?
    private let writes = DispatchQueue(label: "agent-board.sidecar.write")

    /// `AGENT_BOARD_CORE` names a binary; `AGENT_BOARD_CORE_DEV=1` runs the TypeScript from the repo
    /// with bun; otherwise `agent-board-core` beside the app's own binary.
    private static func command() -> (URL, [String], URL?) {
        let env = ProcessInfo.processInfo.environment
        if let path = env["AGENT_BOARD_CORE"], !path.isEmpty { return (URL(fileURLWithPath: path), [], nil) }
        if env["AGENT_BOARD_CORE_DEV"] == "1" {
            // Sources/AgentBoard/Sidecar.swift → the repo root, four levels up from apps/macos/Sources/AgentBoard.
            let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
                .deletingLastPathComponent().deletingLastPathComponent()
                .deletingLastPathComponent().deletingLastPathComponent()
            return (URL(fileURLWithPath: "/usr/bin/env"), ["bun", "--no-env-file", "apps/macos/core/main.ts"], root)
        }
        let beside = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
            .deletingLastPathComponent().appendingPathComponent("agent-board-core")
        return (beside, [], nil)
    }

    @MainActor
    func start(config: UiConfig, model: AppModel) {
        let (executable, arguments, directory) = Self.command()
        let process = Process()
        process.executableURL = executable
        process.arguments = arguments
        if let directory { process.currentDirectoryURL = directory }
        let stdin = Pipe(), stdout = Pipe()
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = FileHandle.standardError
        process.terminationHandler = { done in
            let status = done.terminationStatus
            Task { @MainActor in
                if !Self.stopping { model.notice = "The core stopped (status \(status))" }
            }
        }
        do {
            try process.run()
        } catch {
            model.notice = "Could not start the core at \(executable.path): \(error.localizedDescription)"
            return
        }
        self.process = process
        self.input = stdin.fileHandleForWriting
        send(config.line)
        Self.read(stdout.fileHandleForReading, into: model)
    }

    nonisolated(unsafe) static var stopping = false

    /// Reads lines off the main thread; a partial last line waits for the rest of its bytes.
    private static func read(_ handle: FileHandle, into model: AppModel) {
        let thread = Thread {
            var buffer = Data()
            let decoder = JSONDecoder()
            while true {
                let chunk = handle.availableData
                if chunk.isEmpty { break }
                buffer.append(chunk)
                while let newline = buffer.firstIndex(of: 0x0A) {
                    let line = buffer[buffer.startIndex..<newline]
                    buffer.removeSubrange(buffer.startIndex...newline)
                    guard !line.isEmpty else { continue }
                    do {
                        let message = try decoder.decode(Outgoing.self, from: line)
                        Task { @MainActor in
                            switch message.t {
                            case "render": if let tree = message.tree { model.render(tree, processed: message.processed) }
                            case "title": if let text = message.text { model.title = text }
                            default: break
                            }
                        }
                    } catch {
                        FileHandle.standardError.write(Data("AgentBoard: bad line from core: \(error)\n".utf8))
                    }
                }
            }
        }
        thread.name = "agent-board.sidecar.read"
        thread.start()
    }

    func send(_ message: [String: Any]) {
        guard let input, let data = try? JSONSerialization.data(withJSONObject: message) else { return }
        writes.async {
            try? input.write(contentsOf: data + Data([0x0A]))
        }
    }

    /// Sends stop, waits up to a second for the core to exit, then terminates it.
    func stop() {
        Self.stopping = true
        send(["t": "stop"])
        writes.sync {}
        try? input?.close()
        guard let process else { return }
        let deadline = Date().addingTimeInterval(1)
        while process.isRunning && Date() < deadline { usleep(20_000) }
        if process.isRunning { process.terminate() }
    }

    /// The core's process id, for checks.
    var pid: Int32? { process?.processIdentifier }
}
