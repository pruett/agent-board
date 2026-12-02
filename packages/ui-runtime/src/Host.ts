import type { Effect, Scope } from "effect"
import type { HandlerId, Node } from "./Node.ts"

/** What a host reports: the handler a node carried, and for a field's onInput, `{ value }`. */
export interface HostEvent {
  readonly handler: HandlerId
  readonly payload?: unknown
}

/** What comes with every tree. */
export interface RenderInfo {
  /**
   * How many events delivered through `dispatch` the loop has fully processed, counting from 0 at mount.
   * Every dispatch counts, even one whose handler is stale. Renders caused by commands,
   * subscriptions or queries carry the count unchanged.
   */
  readonly processed: number
}

/**
 * Contract A: the host mounts once, gets a dispatch for events, and draws every tree it is handed.
 *
 * A host counts its own dispatches. When `info.processed >= dispatched`, the tree reflects every
 * event the host sent, so the host may apply the core's values over its own state (for example a
 * focused field's text the core cleared); otherwise an event is still in flight and the host keeps
 * what the user typed.
 */
export interface Host {
  readonly mount: (
    dispatch: (event: HostEvent) => void
  ) => Effect.Effect<{ readonly render: (tree: Node, info: RenderInfo) => Effect.Effect<void> }, never, Scope.Scope>
}
