import type { Effect, Scope } from "effect"
import type { HandlerId, Node } from "./Node.ts"

/** What a host reports: the handler a node carried, and for a field's onInput, `{ value }`. */
export interface HostEvent {
  readonly handler: HandlerId
  readonly payload?: unknown
}

/** Contract A: the host mounts once, gets a dispatch for events, and draws every tree it is handed. */
export interface Host {
  readonly mount: (
    dispatch: (event: HostEvent) => void
  ) => Effect.Effect<{ readonly render: (tree: Node) => Effect.Effect<void> }, never, Scope.Scope>
}
