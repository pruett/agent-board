import Foundation

/// One node of the runtime's vocabulary (packages/ui-runtime/src/Node.ts), decoded from contract E.
/// A class with optional fields per kind, so `split` can hold nodes and the driver can re-encode the tree as it came.
final class Node: Codable, Sendable, Identifiable {
    let kind: String
    let key: String
    let testId: String?
    // stack
    let direction: String?
    let gap: Double?
    // stack, list, row
    let children: [Node]?
    // text, badge, empty
    let role: String?
    let text: String?
    // button
    let label: String?
    let onPress: String?
    let variant: String?
    let disabled: Bool?
    // field
    let value: String?
    let placeholder: String?
    let multiline: Bool?
    let onInput: String?
    let onSubmit: String?
    // row
    let selected: Bool?
    // badge
    let tone: String?
    // split
    let sidebar: Node?
    let main: Node?
    let detail: Node?

    var id: String { key }

    /// The node with this testId, depth first.
    func find(_ id: String) -> Node? {
        if testId == id { return self }
        for child in (children ?? []) + [sidebar, main, detail].compactMap({ $0 }) {
            if let found = child.find(id) { return found }
        }
        return nil
    }
}

/// Core → app, one per line. A render's `processed` counts the app's events the core has fully handled.
struct Outgoing: Decodable, Sendable {
    let t: String
    let tree: Node?
    let text: String?
    let processed: Int?
}
