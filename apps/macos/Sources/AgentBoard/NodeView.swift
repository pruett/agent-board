import SwiftUI

/// Draws one node and its children. SwiftUI diffs children by `key` through ForEach.
struct NodeView: View {
    let node: Node
    @Environment(AppModel.self) private var model

    var body: some View {
        switch node.kind {
        case "stack": stack
        case "text": TextNode(node: node)
        case "button":
            ButtonNode(node: node).tag(node)
        case "field": FieldView(node: node).tag(node)
        case "list":
            // Sized to its content: the split column around it scrolls.
            VStack(alignment: .leading, spacing: 6) { children }
                .frame(maxWidth: .infinity, alignment: .leading)
                .tag(node)
        case "row": RowView(node: node)
        case "badge": BadgeView(node: node)
        case "split": split
        case "empty":
            Text(node.text ?? "").foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
        default:
            Text("Unknown node \(node.kind)").foregroundStyle(.red)
        }
    }

    private var children: some View {
        ForEach(node.children ?? [], id: \.key) { NodeView(node: $0) }
    }

    @ViewBuilder private var stack: some View {
        let gap = node.gap.map { CGFloat($0) }
        if node.direction == "row" {
            HStack(alignment: .center, spacing: gap) { children }.tag(node)
        } else {
            VStack(alignment: .leading, spacing: gap) { children }.tag(node)
        }
    }

    @ViewBuilder private var split: some View {
        HStack(spacing: 0) {
            if let sidebar = node.sidebar {
                NodeView(node: sidebar).frame(width: 200).frame(maxHeight: .infinity, alignment: .top).padding(8)
                Divider()
            }
            // Only the columns fill the height; what is inside them sizes to its content and scrolls.
            if let main = node.main {
                ScrollView {
                    NodeView(node: main).frame(maxWidth: .infinity, alignment: .topLeading).padding(8)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
            if let detail = node.detail {
                Divider()
                ScrollView {
                    NodeView(node: detail).frame(maxWidth: .infinity, alignment: .topLeading).padding(8)
                }
                .frame(width: 400)
                .frame(maxHeight: .infinity, alignment: .top)
            }
        }
    }
}

private extension View {
    /// Exposes the node's testId as the accessibility identifier (the driver does not need it; VoiceOver and UI tests may).
    @ViewBuilder func tag(_ node: Node) -> some View {
        if let id = node.testId { accessibilityIdentifier(id) } else { self }
    }
}

struct ButtonNode: View {
    let node: Node
    @Environment(AppModel.self) private var model

    var body: some View {
        let disabled = node.disabled ?? false
        let button = Button(node.label ?? "") { if !disabled { model.fire(node.onPress) } }.disabled(disabled)
        if node.variant == "primary" { button.buttonStyle(.borderedProminent) } else { button.buttonStyle(.bordered) }
    }
}

struct TextNode: View {
    let node: Node
    var body: some View {
        let text = Text(node.text ?? "")
        Group {
            switch node.role {
            case "title": text.font(.title2.bold())
            case "muted": text.foregroundStyle(.secondary)
            case "mono": text.font(.body.monospaced())
            default: text.font(.body)
            }
        }
        .textSelection(.enabled)
        .tag(node)
    }
}

/// A field keeps its own text. A new tree's value replaces it while the field is not focused, or when
/// the tree reflects every event the app sent (the core changed the value on purpose, as the composer
/// does when it clears after Send). A render that lags the typing never touches it, so the caret stays.
struct FieldView: View {
    let node: Node
    @Environment(AppModel.self) private var model
    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        Group {
            if node.multiline == true {
                TextEditor(text: $text).font(.body).frame(minHeight: 60)
            } else {
                TextField(node.placeholder ?? "", text: $text)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { model.fire(node.onSubmit) }
            }
        }
        .focused($focused)
        .onAppear { text = node.value ?? "" }
        .onChange(of: node.value) { _, value in
            let value = value ?? ""
            if (!focused || model.caughtUp) && text != value { text = value }
        }
        .onChange(of: text) { _, value in
            // Text set from the tree already matches it; only the user's edits go to the core.
            if value != (node.value ?? "") { model.fire(node.onInput, payload: ["value": value]) }
        }
        .onChange(of: focused) { _, now in
            if !now { text = node.value ?? "" }
        }
    }
}

struct RowView: View {
    let node: Node
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 8) {
            ForEach(node.children ?? [], id: \.key) { NodeView(node: $0) }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 4)
        .padding(.horizontal, 8)
        .background(node.selected == true ? Color.accentColor.opacity(0.18) : .clear, in: .rect(cornerRadius: 6))
        .contentShape(.rect)
        .onTapGesture { model.fire(node.onPress) }
        .tag(node)
    }
}

struct BadgeView: View {
    let node: Node
    var body: some View {
        Text(node.text ?? "")
            .font(.caption.bold())
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
            .foregroundStyle(.white)
            .background(color, in: .capsule)
    }

    private var color: Color {
        switch node.tone {
        case "run": .blue
        case "done": .green
        case "fail": .red
        case "ask": .orange
        default: .gray
        }
    }
}
