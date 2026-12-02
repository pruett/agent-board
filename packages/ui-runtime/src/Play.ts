import { Effect, Layer } from "effect"
import type { Duration, Scope } from "effect"
import { TestClock } from "effect/testing"
import type { Component } from "./Component.ts"
import * as Program from "./Program.ts"
import * as TestHost from "./TestHost.ts"

/** A flow on the TestHost: each step drives the real Program and waits until it is idle. */
export interface Play extends Omit<TestHost.TestHost, "host" | "tap" | "type" | "submit"> {
  readonly tap: (testId: string) => Effect.Effect<void>
  readonly type: (testId: string, text: string) => Effect.Effect<void>
  readonly submit: (testId: string) => Effect.Effect<void>
  /** Moves the TestClock forward and lets everything it woke finish. */
  readonly adjust: (duration: Duration.Input) => Effect.Effect<void>
  readonly settle: Effect.Effect<void>
}

/**
 * Mounts `root` on a TestHost and runs the real Program, with real Commands, Subscriptions and Queries,
 * against `layer`. Time is a TestClock, so `adjust` makes delays instant.
 */
export const make = <Props, R>(
  root: Component<any, any, Props, R>,
  layer: Layer.Layer<R> = Layer.empty as Layer.Layer<any>,
  ...props: Props extends void ? [] : [props: Props]
): Effect.Effect<Play, never, Scope.Scope> =>
  Effect.gen(function*() {
    const host = TestHost.make()
    const context = yield* Layer.build(Layer.merge(layer, TestClock.layer()))
    const running = yield* Program.start(root, host.host, props[0] as Props).pipe(Effect.provideContext(context))
    const settle = Effect.provideContext(running.settle, context)
    const step = (f: () => void) => Effect.andThen(Effect.sync(f), settle)
    yield* settle
    return {
      tree: host.tree,
      trees: host.trees,
      info: host.info,
      find: host.find,
      text: host.text,
      tap: (testId) => step(() => host.tap(testId)),
      type: (testId, text) => step(() => host.type(testId, text)),
      submit: (testId) => step(() => host.submit(testId)),
      adjust: (duration) => TestClock.adjust(duration).pipe(Effect.provideContext(context), Effect.andThen(settle)),
      settle
    }
  })
