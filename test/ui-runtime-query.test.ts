import { expect, test } from "bun:test"
import { Context, Effect, Layer, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, Message, Play, Query } from "@agent-board/ui-runtime"

class Backend extends Context.Service<Backend, { runs: number }>()("test/Backend") {}

const Echo = Query.make("Echo", {
  args: Schema.Struct({ id: Schema.Number }),
  run: ({ id }) =>
    Effect.gen(function*() {
      const backend = yield* Backend
      backend.runs++
      const run = backend.runs
      yield* Effect.sleep("1 second")
      return `${id}:${run}`
    })
})

const show = (r: AsyncResult.AsyncResult<string, never>) =>
  AsyncResult.match(r, {
    onInitial: () => "initial",
    onFailure: () => "failure",
    onSuccess: ({ value, waiting }) => (waiting ? `${value} (waiting)` : value)
  })

const ViewerMsg = Message.make({ Refresh: {} })
const Viewer = Component.make({
  name: "Viewer",
  Model: Schema.Struct({}),
  Message: ViewerMsg,
  init: (_: { id: number; name: string }) => ({}),
  update: (ctx) => ctx.invalidate(Echo),
  queries: { echo: { query: Echo, args: (_, props) => ({ id: props.id }) } },
  view: (h, _, props) =>
    h.stack({}, [
      h.text({ testId: props.name }, show(h.queries.echo)),
      h.button({ label: "Refresh", onPress: ViewerMsg.Refresh(), testId: `${props.name}-refresh` })
    ])
})

const Page = Component.make({
  name: "Page",
  Model: Schema.Struct({}),
  Message: Message.make({ Noop: {} }),
  init: () => ({}),
  update: (ctx) => ctx.model,
  view: (h) => h.stack({}, [h.child(Viewer, { id: 1, name: "a" }, "a"), h.child(Viewer, { id: 1, name: "b" }, "b")])
})

test("a query goes initial → success, shares one run, and invalidate keeps the old value while waiting", () => {
  const backend = { runs: 0 }
  return Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const play = yield* Play.make(Page, Layer.succeed(Backend, backend))
    expect(play.text("a")).toBe("initial")
    expect(play.text("b")).toBe("initial")
    yield* play.adjust("1 second")
    expect(play.text("a")).toBe("1:1")
    expect(play.text("b")).toBe("1:1")
    expect(backend.runs).toBe(1)
    yield* play.tap("a-refresh")
    expect(play.text("a")).toBe("1:1 (waiting)")
    expect(play.text("b")).toBe("1:1 (waiting)")
    yield* play.adjust("1 second")
    expect(play.text("a")).toBe("1:2")
    expect(backend.runs).toBe(2)
  })))
})

const Fresh = Query.make("Fresh", {
  args: Schema.Struct({}),
  staleTime: "5 seconds",
  run: () =>
    Effect.gen(function*() {
      return ++(yield* Backend).runs
    })
})

test("staleTime refetches on the next render after it lapses", () => {
  const backend = { runs: 0 }
  const Clocked = Component.make({
    name: "Clocked",
    Model: Schema.Struct({ n: Schema.Number }),
    Message: Message.make({ Poke: {} }),
    init: () => ({ n: 0 }),
    update: (ctx) => ctx.evolve({ n: (n) => n + 1 }),
    queries: { fresh: { query: Fresh, args: () => ({}) } },
    view: (h) =>
      h.stack({}, [
        h.text({ testId: "v" }, AsyncResult.isSuccess(h.queries.fresh) ? String(h.queries.fresh.value) : "-"),
        h.button({ label: "Poke", onPress: { _tag: "Poke" }, testId: "poke" })
      ])
  })
  return Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const play = yield* Play.make(Clocked, Layer.succeed(Backend, backend))
    expect(play.text("v")).toBe("1")
    yield* play.tap("poke")
    expect(backend.runs).toBe(1)
    yield* play.adjust("5 seconds")
    yield* play.tap("poke")
    expect(play.text("v")).toBe("2")
  })))
})
