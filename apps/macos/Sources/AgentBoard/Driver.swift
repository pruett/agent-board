import AppKit
import Foundation
import Network

/// `--driver <port>`: JSON lines over TCP on 127.0.0.1, one reply per command. It acts on the
/// app's own view model (the last tree drawn), not on accessibility APIs, so it needs no permissions.
@MainActor
final class Driver {
    private let model: AppModel
    private var listener: NWListener?

    init(model: AppModel) { self.model = model }

    func start(port: UInt16) throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!)
        parameters.allowLocalEndpointReuse = true
        let listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { [weak self] connection in
            Task { @MainActor in self?.serve(connection) }
        }
        listener.start(queue: .main)
        self.listener = listener
    }

    private func serve(_ connection: NWConnection) {
        connection.start(queue: .main)
        receive(connection, buffer: Data())
    }

    private func receive(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, done, error in
            MainActor.assumeIsolated {
                guard let self else { return }
                var buffer = buffer
                if let data { buffer.append(data) }
                while let newline = buffer.firstIndex(of: 0x0A) {
                    let line = Data(buffer[buffer.startIndex..<newline])
                    buffer.removeSubrange(buffer.startIndex...newline)
                    if line.isEmpty { continue }
                    let reply = self.handle(line)
                    let bytes = (try? JSONSerialization.data(withJSONObject: reply)) ?? Data("{}".utf8)
                    let quit = (try? JSONSerialization.jsonObject(with: line) as? [String: Any])?["t"] as? String == "quit"
                    connection.send(content: bytes + Data([0x0A]), completion: .contentProcessed { _ in
                        if quit { MainActor.assumeIsolated { NSApp.terminate(nil) } }
                    })
                }
                if done || error != nil { connection.cancel(); return }
                self.receive(connection, buffer: buffer)
            }
        }
    }

    private func handle(_ line: Data) -> [String: Any] {
        guard let command = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any],
              let t = command["t"] as? String else { return ["ok": false, "error": "not a command"] }
        switch t {
        case "dump":
            guard let tree = model.tree,
                  let data = try? JSONEncoder().encode(tree),
                  let json = try? JSONSerialization.jsonObject(with: data) else { return ["tree": NSNull()] }
            return ["tree": json]
        case "tap":
            guard let node = node(command) else { return missing(command) }
            guard let handler = node.onPress else { return ["ok": false, "error": "\(node.kind) has no onPress"] }
            // A disabled button does nothing, for the driver as for a click.
            if node.disabled == true { return ["ok": false, "error": "disabled"] }
            model.fire(handler)
            return ["ok": true]
        case "type":
            guard let node = node(command) else { return missing(command) }
            guard node.kind == "field", let onInput = node.onInput else { return ["ok": false, "error": "\(node.kind) is not a field"] }
            let text = command["text"] as? String ?? ""
            let submit = text.hasSuffix("\n")
            model.fire(onInput, payload: ["value": submit ? String(text.dropLast()) : text])
            if submit { model.fire(node.onSubmit) }
            return ["ok": true]
        case "screenshot":
            guard let path = command["path"] as? String else { return ["ok": false, "error": "no path"] }
            do {
                try Screenshot.window(to: URL(fileURLWithPath: path))
                return ["ok": true]
            } catch {
                return ["ok": false, "error": "\(error)"]
            }
        case "keys":
            // Real key events through AppKit, as if typed: focuses the field, then sends each character
            // ("←" is the left arrow). Replies with the field's own text and caret, to check a re-render kept them.
            guard let text = command["text"] as? String else { return ["ok": false, "error": "no text"] }
            return Keys.type(text, into: command["testId"] as? String)
        case "quit":
            return ["ok": true]
        default:
            return ["ok": false, "error": "unknown command \(t)"]
        }
    }

    private func node(_ command: [String: Any]) -> Node? {
        (command["testId"] as? String).flatMap { model.tree?.find($0) }
    }

    private func missing(_ command: [String: Any]) -> [String: Any] {
        ["ok": false, "error": "no node with testId \(command["testId"] ?? "")"]
    }
}

/// The app's window as a PNG, drawn from its own view hierarchy (no screen-recording permission).
@MainActor
enum Screenshot {
    struct Failed: Error, CustomStringConvertible { let description: String }

    static func window(to url: URL) throws {
        guard let window = NSApp.windows.first(where: { $0.isVisible && $0.contentView != nil }),
              let view = window.contentView?.superview ?? window.contentView else { throw Failed(description: "no window") }
        view.layoutSubtreeIfNeeded()
        guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { throw Failed(description: "no bitmap") }
        view.cacheDisplay(in: view.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { throw Failed(description: "no png") }
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try png.write(to: url)
    }
}

/// Key events for the `keys` driver command; posted inside the app, so no accessibility permission.
@MainActor
enum Keys {
    static func type(_ text: String, into testId: String?) -> [String: Any] {
        guard let window = NSApp.windows.first(where: { $0.isVisible && $0.contentView != nil }),
              let root = window.contentView else { return ["ok": false, "error": "no window"] }
        window.makeKeyAndOrderFront(nil)
        let fields = textFields(in: root)
        guard let field = fields.first(where: { testId != nil && $0.accessibilityIdentifier() == testId }) ?? fields.first
        else { return ["ok": false, "error": "no text field"] }
        if !(window.firstResponder is NSTextView && (window.firstResponder as? NSTextView)?.delegate === field) {
            window.makeFirstResponder(field)
        }
        for character in text {
            let left = character == "←"
            let chars = left ? String(UnicodeScalar(UInt16(NSLeftArrowFunctionKey))!) : String(character)
            for type in [NSEvent.EventType.keyDown, .keyUp] {
                if let event = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: left ? [.numericPad, .function] : [],
                                                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                                context: nil, characters: chars, charactersIgnoringModifiers: chars,
                                                isARepeat: false, keyCode: left ? 123 : 0) {
                    NSApp.sendEvent(event)
                }
            }
        }
        let editor = field.currentEditor() as? NSTextView
        return ["ok": true, "value": editor?.string ?? field.stringValue, "caret": editor?.selectedRange().location ?? -1]
    }

    private static func textFields(in view: NSView) -> [NSTextField] {
        var found: [NSTextField] = []
        if let field = view as? NSTextField, field.isEditable { found.append(field) }
        for child in view.subviews { found += textFields(in: child) }
        return found
    }
}
