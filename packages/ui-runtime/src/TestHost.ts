import { Effect } from "effect"
import type { Host, HostEvent, RenderInfo } from "./Host.ts"
import type { HandlerId, Node } from "./Node.ts"

/** An in-memory host: keeps every tree it is handed and drives handlers by testId. */
export interface TestHost {
  readonly host: Host
  /** The latest tree; throws before the first render. */
  readonly tree: () => Node
  /** Every tree rendered so far, oldest first. */
  readonly trees: () => ReadonlyArray<Node>
  /** The RenderInfo of the latest render; throws before the first render. */
  readonly info: () => RenderInfo
  readonly find: (testId: string) => Node | undefined
  /** The text of the node with this testId: a text's text, a button's label, a field's value. */
  readonly text: (testId: string) => string | undefined
  readonly tap: (testId: string) => void
  /** Sends the field's onInput with `{ value: text }`, and nothing else. */
  readonly type: (testId: string, text: string) => void
  readonly submit: (testId: string) => void
}

const children = (tree: Node): ReadonlyArray<Node> => {
  switch (tree.kind) {
    case "stack":
    case "list":
    case "row":
      return tree.children
    case "split":
      return tree.detail ? [tree.sidebar, tree.main, tree.detail] : [tree.sidebar, tree.main]
    default:
      return []
  }
}

const search = (tree: Node, testId: string): Node | undefined => {
  if ("testId" in tree && tree.testId === testId) return tree
  for (const child of children(tree)) {
    const found = search(child, testId)
    if (found) return found
  }
  return undefined
}

export const make = (): TestHost => {
  const rendered: Array<Node> = []
  let lastInfo: RenderInfo | undefined
  let dispatch: ((event: HostEvent) => void) | undefined
  const tree = () => {
    const last = rendered.at(-1)
    if (!last) throw new Error("TestHost: nothing rendered yet")
    return last
  }
  const find = (testId: string) => rendered.length === 0 ? undefined : search(tree(), testId)
  const fire = (testId: string, slot: "onPress" | "onInput" | "onSubmit", payload?: unknown) => {
    const node = find(testId)
    if (!node) throw new Error(`TestHost: no node with testId "${testId}"`)
    const handler = (node as Partial<Record<typeof slot, HandlerId>>)[slot]
    if (!handler) throw new Error(`TestHost: "${testId}" (${node.kind}) has no ${slot}`)
    if (!dispatch) throw new Error("TestHost: not mounted")
    dispatch(payload === undefined ? { handler } : { handler, payload })
  }
  return {
    host: {
      mount: (d) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            dispatch = d
            return {
              render: (tree: Node, info: RenderInfo) =>
                Effect.sync(() => {
                  rendered.push(tree)
                  lastInfo = info
                })
            }
          }),
          () => Effect.sync(() => (dispatch = undefined))
        )
    },
    tree,
    trees: () => rendered,
    info: () => {
      if (!lastInfo) throw new Error("TestHost: nothing rendered yet")
      return lastInfo
    },
    find,
    text: (testId) => {
      const node = find(testId)
      if (!node) return undefined
      if (node.kind === "text") return node.text
      if (node.kind === "button") return node.label
      if (node.kind === "field") return node.value
      return undefined
    },
    tap: (testId) => fire(testId, "onPress"),
    type: (testId, text) => fire(testId, "onInput", { value: text }),
    submit: (testId) => fire(testId, "onSubmit")
  }
}
