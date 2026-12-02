import type { Brand } from "effect"
import type { AsyncResult } from "effect/reactivity"
import type { Command } from "./Command.ts"
import type { Component } from "./Component.ts"

/** Names a handler the runtime registered for the latest render. */
export type HandlerId = string & Brand.Brand<"HandlerId">

/** The vocabulary both hosts draw. JSON-serialisable: no functions, no undefined fields. */
export type Node =
  | { kind: "stack"; key: string; direction: "column" | "row"; gap?: number; testId?: string; children: ReadonlyArray<Node> }
  | { kind: "text"; key: string; role: "title" | "body" | "muted" | "mono"; text: string; testId?: string }
  | { kind: "button"; key: string; label: string; onPress: HandlerId; variant?: "primary" | "plain"; disabled?: boolean; testId?: string }
  | { kind: "field"; key: string; value: string; placeholder?: string; multiline?: boolean; onInput: HandlerId; onSubmit?: HandlerId; testId?: string }
  | { kind: "list"; key: string; testId?: string; children: ReadonlyArray<Node> }
  | { kind: "row"; key: string; onPress?: HandlerId; selected?: boolean; testId?: string; children: ReadonlyArray<Node> }
  | { kind: "badge"; key: string; tone: "wait" | "run" | "done" | "fail" | "ask"; text: string }
  | { kind: "split"; key: string; sidebar: Node; main: Node; detail?: Node }
  | { kind: "empty"; key: string; text: string }

type Of<K extends Node["kind"]> = Extract<Node, { kind: K }>
/** A node's own fields as the view writes them: key optional, handlers given as messages. */
type Spec<K extends Node["kind"], Omit_ extends string = never> = Omit<Of<K>, "kind" | "key" | Omit_> & { key?: string }

/**
 * The view's builder. It makes nodes and registers each handler (a message, or a function
 * from the field's text to a message) under an id valid until the next render.
 */
export interface H<Msg, Queries = Record<string, AsyncResult.AsyncResult<any, any>>, Reads = Record<string, any>> {
  readonly stack: (spec: Spec<"stack", "children" | "direction"> & { direction?: "column" | "row" }, children: ReadonlyArray<Node>) => Node
  readonly text: (spec: Spec<"text", "text" | "role"> & { role?: Of<"text">["role"] }, text: string) => Node
  readonly button: (spec: Spec<"button", "onPress"> & { onPress: Msg }) => Node
  readonly field: (spec: Spec<"field", "onInput" | "onSubmit"> & { onInput: (value: string) => Msg; onSubmit?: Msg }) => Node
  readonly list: (spec: Spec<"list", "children">, children: ReadonlyArray<Node>) => Node
  readonly row: (spec: Spec<"row", "children" | "onPress"> & { onPress?: Msg }, children: ReadonlyArray<Node>) => Node
  readonly badge: (spec: Spec<"badge">) => Node
  readonly split: (spec: Spec<"split">) => Node
  readonly empty: (spec: Spec<"empty">) => Node
  /** Renders a child Component; its Model lives while the parent keeps rendering it under this key. */
  readonly child: <P>(component: Component<any, any, P, any>, props: P, key: string) => Node
  /** This component's queries, by name. */
  readonly queries: Queries
  /** The values the Providers above share, by the names in `reads`. */
  readonly reads: Reads
  /** Whether a run of this Command, issued by this component, is in flight. */
  readonly isRunning: (command: Command<any, any, any>) => boolean
}

/** Copies a spec into a node, dropping undefined fields so the tree survives JSON unchanged. */
export const clean = (value: Record<string, unknown>): Node => {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = v
  return out as Node
}
