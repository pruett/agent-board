import Foundation

/// The CLI's own settings file, `$XDG_CONFIG_HOME/agent-board/config.json` (default `~/.config`).
/// Only the fields the UI needs; the token is handed to the sidecar over its stdin and nowhere else.
struct UiConfig: Sendable {
    var boardUrl = ""
    var token = ""
    var machine = ""
    var projects: [String] = []

    static var path: URL {
        let env = ProcessInfo.processInfo.environment["XDG_CONFIG_HOME"].flatMap { $0.isEmpty ? nil : $0 }
        let base = env.map { URL(fileURLWithPath: $0) }
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".config")
        return base.appendingPathComponent("agent-board/config.json")
    }

    /// The config, or nil when the file is missing or unreadable.
    static func load() -> UiConfig? {
        struct File: Decodable {
            struct Tokens: Decodable { let owner: String? }
            let url: String?
            let machine: String?
            let tokens: Tokens?
            let projects: [String]?
        }
        guard let data = try? Data(contentsOf: path),
              let file = try? JSONDecoder().decode(File.self, from: data) else { return nil }
        return UiConfig(boardUrl: file.url ?? "", token: file.tokens?.owner ?? "",
                        machine: file.machine ?? "", projects: file.projects ?? [])
    }

    /// The first line on the sidecar's stdin.
    var line: [String: Any] {
        ["t": "config", "boardUrl": boardUrl, "token": token, "machine": machine, "projects": projects]
    }
}
