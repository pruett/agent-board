import { expect, test } from "bun:test"
import { Cause, Effect, Layer, Logger, Schema } from "effect"
import { Component, Message, Play } from "@agent-board/ui-runtime"

const Msg = Message.make({ Inc: {}, Boom: {} })
const Fragile = Component.make({
  name: "Fragile",
  Model: Schema.Struct({ count: Schema.Number }),
  Message: Msg,
  init: () => ({ count: 0 }),
  update: (ctx, message) => {
    if (message._tag === "Boom") throw new Error("kaboom")
    return ctx.evolve({ count: (n) => n + 1 })
  },
  view: (h, model) =>
    h.stack({}, [
      h.text({ testId: "count" }, String(model.count)),
      h.button({ label: "+", onPress: Msg.Inc(), testId: "inc" }),
      h.button({ label: "Boom", onPress: Msg.Boom(), testId: "boom" })
    ])
})

test("an update that throws is logged and does not stop the program", () => {
  const logged: Array<{ message: unknown; cause: Cause.Cause<unknown> }> = []
  const logger = Logger.make(({ message, cause }) => void logged.push({ message, cause }))
  return Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const play = yield* Play.make(Fragile)
    yield* play.tap("inc")
    yield* play.tap("boom")
    expect(play.text("count")).toBe("1")
    yield* play.tap("inc")
    expect(play.text("count")).toBe("2")
    const failures = logged.filter((l) => Cause.pretty(l.cause).includes("kaboom"))
    expect(failures.length).toBe(1)
    expect(String(failures[0]!.message)).toContain("update of Fragile")
  })).pipe(Effect.provide(Logger.layer([logger]))))
})
