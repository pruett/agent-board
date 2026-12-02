import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Component, Message, type Node, Play, Provider } from "@agent-board/ui-runtime"

const CounterMsg = Message.make({ Add: { by: Schema.Number } })
const Counter = Provider.make({
  name: "Counter",
  Model: Schema.Struct({ total: Schema.Number }),
  Message: CounterMsg,
  init: () => ({ total: 10 }),
  update: (ctx, message) => ctx.evolve({ total: (t) => t + message.by }),
  shares: (model) => ({ total: model.total }),
  view: (h): Node => h.child(Middle, undefined, "middle")
})

const Middle = Component.make({
  name: "Middle",
  Model: Schema.Struct({}),
  Message: Message.make({ Noop: {} }),
  init: () => ({}),
  update: (ctx) => ctx.model,
  view: (h): Node => h.stack({ testId: "middle" }, [h.child(Reader, { step: 5 }, "reader")])
})

const ReaderMsg = Message.make({ Bump: {} })
const Reader = Component.make({
  name: "Reader",
  Model: Schema.Struct({ bumps: Schema.Number }),
  Message: ReaderMsg,
  init: (_: { step: number }) => ({ bumps: 0 }),
  update: (ctx) => ctx.evolve({ bumps: (b) => b + 1 }).send(Counter, CounterMsg.Add({ by: ctx.props.step })),
  reads: { counter: Counter },
  view: (h, model) =>
    h.stack({}, [
      h.text({ testId: "total" }, String(h.reads.counter.total)),
      h.text({ testId: "bumps" }, String(model.bumps)),
      h.button({ label: "Bump", onPress: ReaderMsg.Bump(), testId: "bump" })
    ])
})

test("a grandchild reads a Provider's value, sends to it, and re-renders", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const play = yield* Play.make(Counter)
    expect(play.text("total")).toBe("10")
    yield* play.tap("bump")
    expect(play.text("total")).toBe("15")
    expect(play.text("bumps")).toBe("1")
    yield* play.tap("bump")
    expect(play.text("total")).toBe("20")
  }))))
