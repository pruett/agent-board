/**
 * Contract A on the DOM. The runtime hands over the whole tree on every render; this host keeps
 * what it drew (one `Drawn` per node) and patches the page: children are matched by `key` under
 * their parent, kept elements are moved rather than recreated. The host counts its dispatches: a
 * render whose `info.processed` has caught up reflects every event sent, so its field values are
 * written (even to the focused field: the composer clears after Send); while events are in flight the
 * focused field keeps what the user typed, so the caret and fast typing survive re-renders.
 */
import { Effect } from "effect"
import type { Host, HostEvent, Node, RenderInfo } from "@agent-board/ui-runtime"

type Dispatch = (event: HostEvent) => void

/** One node as drawn: `el` is the node's element, `outer` what sits in the parent (an `li` around a non-row list child). */
interface Drawn {
  node: Node
  readonly el: HTMLElement
  readonly outer: HTMLElement
  readonly tag: string
  children: Array<Drawn>
}

/** What a patch needs besides the tree: where events go, and whether the core has seen every one. */
interface Ctx {
  readonly send: Dispatch
  readonly settled: boolean
}

const textTag = { title: "h2", body: "p", muted: "p", mono: "code" } as const

const tagOf = (node: Node): string => {
  switch (node.kind) {
    case "stack":
    case "split":
      return "div"
    case "text":
      return textTag[node.role]
    case "button":
      return "button"
    case "field":
      return node.multiline ? "textarea" : "input"
    case "list":
      return "ul"
    case "row":
      return "li"
    case "badge":
      return "span"
    case "empty":
      return "p"
  }
}

const childrenOf = (node: Node): ReadonlyArray<Node> => {
  switch (node.kind) {
    case "stack":
    case "list":
    case "row":
      return node.children
    case "split":
      return node.detail ? [node.sidebar, node.main, node.detail] : [node.sidebar, node.main]
    default:
      return []
  }
}

const setAttr = (el: HTMLElement, name: string, value: string | undefined) => {
  if (value === undefined) {
    if (el.hasAttribute(name)) el.removeAttribute(name)
  } else if (el.getAttribute(name) !== value) el.setAttribute(name, value)
}

const setClass = (el: HTMLElement, value: string) => {
  if (el.className !== value) el.className = value
}

const setText = (el: HTMLElement, value: string) => {
  if (el.textContent !== value) el.textContent = value
}

/** Makes a host that draws into a container appended to `parent`; unmounting removes it. */
export const make = (parent: HTMLElement): Host => ({
  mount: (dispatch) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const root = document.createElement("div")
        root.className = "app"
        parent.appendChild(root)
        let live: Dispatch | undefined = dispatch
        let dispatched = 0
        const send: Dispatch = (event) => {
          if (live === undefined) return
          dispatched++
          live(event)
        }
        let drawn: Drawn | undefined
        return {
          root,
          stop: () => (live = undefined),
          render: (tree: Node, info: RenderInfo) =>
            Effect.sync(() => {
              drawn = patch(drawn, tree, { send, settled: info.processed >= dispatched })
              if (root.firstChild !== drawn.outer || root.childNodes.length !== 1) root.replaceChildren(drawn.outer)
            })
        }
      }),
      ({ root, stop }) => Effect.sync(() => (stop(), root.remove()))
    ).pipe(Effect.map(({ render }) => ({ render })))
})

/** Draws `node` over `prev`: updates it in place when the element can stay, or makes a new one. */
const patch = (prev: Drawn | undefined, node: Node, ctx: Ctx, inList = false): Drawn => {
  const tag = tagOf(node)
  const wrap = inList && node.kind !== "row"
  const reuse = prev !== undefined && prev.node.kind === node.kind && prev.tag === tag && (prev.outer !== prev.el) === wrap
  const d = reuse ? prev : create(node, tag, ctx.send, wrap)
  update(d, node, ctx.settled)
  d.node = node
  const kids = childrenOf(node)
  if (node.kind === "split") patchSplit(d, node, ctx)
  else if (kids.length > 0 || d.children.length > 0) patchChildren(d, kids, ctx, node.kind === "list")
  return d
}

const create = (node: Node, tag: string, send: Dispatch, wrap: boolean): Drawn => {
  const el = document.createElement(tag)
  const outer = wrap ? document.createElement("li") : el
  if (wrap) {
    outer.className = "item"
    outer.appendChild(el)
  }
  const d: Drawn = { node, el, outer, tag, children: [] }
  switch (node.kind) {
    case "button":
      el.setAttribute("type", "button")
      el.addEventListener("click", () => {
        const n = d.node
        if (n.kind === "button" && !n.disabled) send({ handler: n.onPress })
      })
      break
    case "field":
      el.addEventListener("input", () => {
        const n = d.node
        if (n.kind !== "field") return
        send({ handler: n.onInput, payload: { value: (el as HTMLInputElement | HTMLTextAreaElement).value } })
      })
      el.addEventListener("keydown", (event) => {
        const n = d.node
        if (n.kind !== "field" || n.onSubmit === undefined || event.key !== "Enter" || event.isComposing) return
        if (n.multiline && !(event.metaKey || event.ctrlKey)) return
        event.preventDefault()
        send({ handler: n.onSubmit })
      })
      break
    case "row": {
      const press = () => {
        const n = d.node
        if (n.kind === "row" && n.onPress !== undefined) send({ handler: n.onPress })
      }
      el.addEventListener("click", press)
      el.addEventListener("keydown", (event) => {
        if (event.target !== el || (event.key !== "Enter" && event.key !== " ")) return
        event.preventDefault()
        press()
      })
      break
    }
    case "split":
      for (const slot of ["sidebar", "main", "detail"]) {
        const region = document.createElement(slot === "main" ? "main" : "aside")
        region.className = `slot ${slot}`
        el.appendChild(region)
      }
      break
  }
  return d
}

/** Writes the node's own attributes and text onto its element, touching only what differs. */
const update = (d: Drawn, node: Node, settled: boolean) => {
  const el = d.el
  setAttr(el, "data-testid", "testId" in node ? node.testId : undefined)
  switch (node.kind) {
    case "stack":
      setClass(el, `stack dir-${node.direction}`)
      el.style.gap = node.gap === undefined ? "" : `${node.gap}px`
      break
    case "text":
      setClass(el, `text ${node.role}`)
      setText(el, node.text)
      break
    case "button":
      setClass(el, `button ${node.variant ?? "plain"}`)
      setText(el, node.label)
      if ((el as HTMLButtonElement).disabled !== (node.disabled ?? false)) (el as HTMLButtonElement).disabled = node.disabled ?? false
      break
    case "field": {
      const input = el as HTMLInputElement | HTMLTextAreaElement
      setClass(el, node.multiline ? "field multiline" : "field")
      setAttr(el, "placeholder", node.placeholder)
      // With an event in flight the tree may predate what the user typed: leave the focused field alone.
      const typing = !settled && input === document.activeElement
      if (input.value !== node.value && !typing) input.value = node.value
      break
    }
    case "list":
      setClass(el, "list")
      setAttr(el, "role", node.children.some((c) => c.kind === "row") ? "listbox" : undefined)
      break
    case "row":
      setClass(el, node.onPress === undefined ? "row" : "row pressable")
      setAttr(el, "role", "option")
      setAttr(el, "aria-selected", node.selected ? "true" : "false")
      setAttr(el, "tabindex", node.onPress === undefined ? undefined : "0")
      break
    case "badge":
      setClass(el, `badge ${node.tone}`)
      setText(el, node.text)
      break
    case "split":
      setClass(el, node.detail ? "split" : "split no-detail")
      break
    case "empty":
      setClass(el, "empty")
      setText(el, node.text)
      break
  }
}

/** Matches children by key, moves kept elements into the new order, removes the rest. */
const patchChildren = (d: Drawn, kids: ReadonlyArray<Node>, ctx: Ctx, inList: boolean) => {
  const byKey = new Map<string, Drawn>()
  for (const child of d.children) if (!byKey.has(child.node.key)) byKey.set(child.node.key, child)
  const next: Array<Drawn> = []
  for (const kid of kids) {
    const prev = byKey.get(kid.key)
    byKey.delete(kid.key)
    next.push(patch(prev, kid, ctx, inList))
  }
  const kept = new Set(next)
  for (const old of d.children) if (!kept.has(old)) old.outer.remove()
  next.forEach((child, i) => {
    const at = d.el.childNodes[i]
    if (at !== child.outer) d.el.insertBefore(child.outer, at ?? null)
  })
  while (d.el.childNodes.length > next.length) d.el.lastChild!.remove()
  d.children = next
}

/** A split's three regions are fixed; each holds one child, drawn over the one it held before. */
const patchSplit = (d: Drawn, node: Extract<Node, { kind: "split" }>, ctx: Ctx) => {
  const slots = [node.sidebar, node.main, node.detail]
  const next: Array<Drawn> = []
  slots.forEach((child, i) => {
    const region = d.el.children[i] as HTMLElement
    const prev = d.children.find((c) => c.outer.parentElement === region)
    if (child === undefined) {
      region.replaceChildren()
      region.hidden = true
      return
    }
    region.hidden = false
    const drawn = patch(prev && prev.node.key === child.key ? prev : undefined, child, ctx)
    if (region.firstChild !== drawn.outer || region.childNodes.length !== 1) region.replaceChildren(drawn.outer)
    next.push(drawn)
  })
  d.children = next
}
