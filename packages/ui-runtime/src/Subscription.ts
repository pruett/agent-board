import type { Stream } from "effect"

/** A Stream that runs while its component lists `key`; each value is a Message to that component. */
export interface Subscription<Msg, R = never> {
  readonly _tag: "Subscription"
  readonly key: string
  readonly stream: Stream.Stream<Msg, never, R>
}

export const make = <Msg, R = never>(key: string, stream: Stream.Stream<Msg, never, R>): Subscription<Msg, R> => ({
  _tag: "Subscription",
  key,
  stream
})
