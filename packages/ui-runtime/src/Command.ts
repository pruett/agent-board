import type { Effect } from "effect"

/** What happens when a Command is issued while an earlier run of it, from the same component, is in flight. */
export type Overlap = "switch" | "concurrent" | "queue"

/** One issue of a Command with its arguments; what `ctx.run` records and the runtime runs. */
export interface Invocation<Msg = unknown> {
  readonly _tag: "Invocation"
  readonly command: Command<any, Msg, any>
  readonly args: ReadonlyArray<unknown>
}

/** One-shot async work that ends in a Message for the component that issued it. Call it to bind arguments. */
export interface Command<Args extends ReadonlyArray<any>, Msg, R> {
  (...args: Args): Invocation<Msg>
  readonly _tag: "Command"
  readonly key: string
  readonly overlap: Overlap
  readonly run: (...args: Args) => Effect.Effect<Msg, never, R>
}

export const make = <Args extends ReadonlyArray<any>, Msg, R = never>(
  key: string,
  options: { readonly overlap: Overlap },
  run: (...args: Args) => Effect.Effect<Msg, never, R>
): Command<Args, Msg, R> => {
  const command: Command<Args, Msg, R> = Object.assign(
    (...args: Args): Invocation<Msg> => ({ _tag: "Invocation", command, args }),
    { _tag: "Command" as const, key, overlap: options.overlap, run }
  )
  return command
}

/** A bare Command (no arguments) or an Invocation, as `ctx.run` accepts them. */
export type Runnable<Msg> = Command<[], Msg, any> | Invocation<Msg>

export const toInvocation = <Msg>(runnable: Runnable<Msg>): Invocation<Msg> =>
  runnable._tag === "Invocation" ? runnable : runnable()
