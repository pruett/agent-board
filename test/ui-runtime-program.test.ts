import { expect, test } from "bun:test"
import { Effect, Schema, Stream } from "effect"
import {
  Command, Component, Demo, type HandlerId, type Host, type HostEvent, Message, type Node, Program, type RenderInfo,
  Subscription, TestHost
} from "@agent-board/ui-runtime"

test("Program.run drives a host and Program.trace reports Message, Command and Render", () => {
  const host = TestHost.make()
  const events: Array<Program.TraceEvent> = []
  return Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    yield* Program.trace.pipe(Stream.runForEach((e) => Effect.sync(() => events.push(e))), Effect.forkScoped)
    yield* Effect.sleep("5 millis")
    yield* Program.run(Demo, host.host).pipe(Effect.forkScoped)
    yield* Effect.sleep("5 millis")
    host.tap("inc")
    host.tap("reset")
    yield* Effect.sleep("5 millis")
    expect(host.text("count")).toBe("1")
    expect(events.map((e) => e._tag)).toEqual(["Render", "Message", "Render", "Message", "Command", "Render"])
  })).pipe(Effect.provide(Program.traceLayer)))
})

const CountMsg = Message.make({ Typed: { value: Schema.String }, Go: {}, Done: {}, Watch: {}, Tick: {} })
const Finish = Command.make("Count/Finish", { overlap: "concurrent" }, () => Effect.succeed(CountMsg.Done()))
const ticks = Subscription.make("Count/ticks", Stream.make(CountMsg.Tick(), CountMsg.Tick(), CountMsg.Tick()))

const counted = (onDone: () => void = () => {}) =>
  Component.make({
    name: "Counted",
    Model: Schema.Struct({ text: Schema.String, done: Schema.Number, ticks: Schema.Number, watching: Schema.Boolean }),
    Message: CountMsg,
    init: () => ({ text: "", done: 0, ticks: 0, watching: false }),
    update: (ctx, message) => {
      switch (message._tag) {
        case "Typed":
          return ctx.evolve({ text: message.value })
        case "Go":
          return ctx.run(Finish)
        case "Done":
          onDone()
          return ctx.evolve({ done: ctx.model.done + 1 })
        case "Watch":
          return ctx.evolve({ watching: true })
        case "Tick":
          return ctx.evolve({ ticks: ctx.model.ticks + 1 })
      }
    },
    subscriptions: (model) => [model.watching && ticks],
    view: (h, model) =>
      h.stack({}, [
        h.field({ value: model.text, onInput: (value) => CountMsg.Typed({ value }), testId: "field" }),
        h.button({ label: "Go", onPress: CountMsg.Go(), testId: "go" }),
        h.button({ label: "Watch", onPress: CountMsg.Watch(), testId: "watch" }),
        h.text({ testId: "done" }, String(model.done)),
        h.text({ testId: "ticks" }, String(model.ticks))
      ])
  })

/** A TestHost that also keeps every RenderInfo with its tree's "done" text. */
const recording = (host: TestHost.TestHost) => {
  const infos: Array<{ processed: number; done: string | undefined }> = []
  const wrapped: Host = {
    mount: (dispatch) =>
      Effect.map(host.host.mount(dispatch), ({ render }) => ({
        render: (tree: Node, info: RenderInfo) =>
          Effect.andThen(render(tree, info), Effect.sync(() => void infos.push({ processed: info.processed, done: host.text("done") })))
      }))
  }
  return { host: wrapped, infos }
}

test("render carries processed: one per host event, unchanged by command and subscription renders", () => {
  const host = TestHost.make()
  return Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const running = yield* Program.start(counted(), host.host, undefined)
    expect(host.info().processed).toBe(0)
    host.type("field", "a")
    host.type("field", "ab")
    yield* running.settle
    expect(host.info().processed).toBe(2)
    expect(host.text("field")).toBe("ab")

    const before = host.trees().length
    host.tap("go")
    yield* running.settle
    expect(host.text("done")).toBe("1")
    expect(host.trees().length).toBe(before + 2)
    expect(host.info().processed).toBe(3)

    host.tap("watch")
    yield* running.settle
    expect(host.text("ticks")).toBe("3")
    expect(host.info().processed).toBe(4)
  })))
})

test("render carries processed: a stale handler still counts", () => {
  const host = TestHost.make()
  return Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    let dispatch: (event: HostEvent) => void = () => {}
    const running = yield* Program.start(counted(), { mount: (d) => ((dispatch = d), host.host.mount(d)) }, undefined)
    dispatch({ handler: "nowhere#gone.press" as HandlerId })
    yield* running.settle
    expect(host.info().processed).toBe(1)
  })))
})

test("render carries processed: a command result rendered while an input is queued reports the lower count", () => {
  const host = TestHost.make()
  const rec = recording(host)
  return Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    // While the loop handles Done, the user types: that input is queued behind Done's render.
    const running = yield* Program.start(counted(() => host.type("field", "late")), rec.host, undefined)
    host.tap("go")
    yield* running.settle
    expect(rec.infos).toEqual([
      { processed: 0, done: "0" },
      { processed: 1, done: "0" },
      { processed: 1, done: "1" },
      { processed: 2, done: "1" }
    ])
    expect(host.text("field")).toBe("late")
  })))
})
