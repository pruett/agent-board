import { describe, expect, test } from "bun:test"
import { type Duration, Effect, Fiber, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { TestClock } from "effect/testing"
import {
  Command, Component, Message, type HostEvent, type Node, Play, Program, Query, Subscription, TestHost
} from "@agent-board/ui-runtime"

const run = (effect: Effect.Effect<void>) => Effect.runPromise(effect)
const yields = Effect.gen(function*() {
  for (let i = 0; i < 30; i++) yield* Effect.yieldNow
})

describe("checker: command overlap", () => {
  for (const overlap of ["switch", "queue", "concurrent"] satisfies Array<Command.Overlap>) {
    test(overlap, () => {
      const started: number[] = []
      const completed: number[] = []
      const finalized: number[] = []
      const M = Message.make({ Fire: { id: Schema.Number }, Done: { id: Schema.Number } })
      const work = Command.make(`check-${overlap}`, { overlap }, (id: number) =>
        Effect.gen(function*() {
          started.push(id)
          yield* Effect.sleep("1 second")
          completed.push(id)
          return M.Done({ id })
        }).pipe(Effect.ensuring(Effect.sync(() => void finalized.push(id))))
      )
      const C = Component.make({
        name: `Overlap-${overlap}`,
        Model: Schema.Struct({ received: Schema.Array(Schema.Number) }),
        Message: M,
        init: (): { received: ReadonlyArray<number> } => ({ received: [] }),
        update: (ctx, m) => m._tag === "Fire"
          ? ctx.run(work(m.id))
          : ctx.evolve({ received: (ids) => [...ids, m.id] }),
        view: (h, model) => h.stack({}, [
          h.button({ testId: "first", label: "1", onPress: M.Fire({ id: 1 }) }),
          h.button({ testId: "second", label: "2", onPress: M.Fire({ id: 2 }) }),
          h.text({ testId: "received" }, model.received.join(","))
        ])
      })
      return run(Effect.scoped(Effect.gen(function*() {
        const p = yield* Play.make(C)
        yield* p.tap("first")
        yield* p.adjust("250 millis")
        yield* p.tap("second")
        expect(started).toEqual(overlap === "queue" ? [1] : [1, 2])
        if (overlap === "switch") expect(finalized).toEqual([1])
        yield* p.adjust("750 millis")
        expect(p.text("received")).toBe(overlap === "switch" ? "" : "1")
        yield* p.adjust(overlap === "queue" ? "1 second" : "250 millis")
        expect(started).toEqual([1, 2])
        expect(completed).toEqual(overlap === "switch" ? [2] : [1, 2])
        expect(p.text("received")).toBe(overlap === "switch" ? "2" : "1,2")
        yield* p.adjust("2 seconds")
        expect(p.text("received")).toBe(overlap === "switch" ? "2" : "1,2")
      })))
    })
  }
})

test("checker: a removed subscription key starts a fresh stream when listed again", () => {
  let starts = 0
  let stops = 0
  const M = Message.make({ Toggle: {}, Tick: {} })
  const sub = Subscription.make("restart", Stream.unwrap(Effect.sync(() => {
    starts++
    return Stream.fromEffectRepeat(Effect.as(Effect.sleep("1 second"), M.Tick()))
  })).pipe(Stream.ensuring(Effect.sync(() => void stops++))))
  const C = Component.make({
    name: "RestartSubscription",
    Model: Schema.Struct({ on: Schema.Boolean, count: Schema.Number }),
    Message: M,
    init: () => ({ on: false, count: 0 }),
    update: (ctx, m) => m._tag === "Toggle"
      ? ctx.evolve({ on: (on) => !on }) : ctx.evolve({ count: (n) => n + 1 }),
    subscriptions: (m) => [m.on && sub],
    view: (h, m) => h.stack({}, [
      h.button({ testId: "toggle", label: "Toggle", onPress: M.Toggle() }),
      h.text({ testId: "count" }, String(m.count))
    ])
  })
  return run(Effect.scoped(Effect.gen(function*() {
    const p = yield* Play.make(C)
    yield* p.tap("toggle")
    yield* p.adjust("1 second")
    expect(p.text("count")).toBe("1")
    yield* p.tap("toggle")
    expect(stops).toBe(1)
    yield* p.adjust("3 seconds")
    expect(p.text("count")).toBe("1")
    yield* p.tap("toggle")
    expect(starts).toBe(2)
    yield* p.adjust("999 millis")
    expect(p.text("count")).toBe("1")
    yield* p.adjust("1 millis")
    expect(p.text("count")).toBe("2")
  })))
})

test("checker: a subscription failure leaves the message loop alive", () => {
  const M = Message.make({ Inc: {}, Toggle: {} })
  const C = Component.make({
    name: "FailedSubscription",
    Model: Schema.Struct({ count: Schema.Number, on: Schema.Boolean }),
    Message: M,
    init: () => ({ count: 0, on: true }),
    update: (ctx, m) => m._tag === "Inc"
      ? ctx.evolve({ count: (n) => n + 1 }) : ctx.evolve({ on: (on) => !on }),
    subscriptions: (m) => [m.on && Subscription.make("failure", Stream.die("check subscription failure"))],
    view: (h, m) => h.stack({}, [
      h.button({ testId: "inc", label: "+", onPress: M.Inc() }),
      h.button({ testId: "toggle", label: "Toggle", onPress: M.Toggle() }),
      h.text({ testId: "count" }, String(m.count))
    ])
  })
  return run(Effect.scoped(Effect.gen(function*() {
    const p = yield* Play.make(C)
    yield* p.tap("inc")
    yield* p.tap("toggle")
    yield* p.tap("toggle")
    yield* p.tap("inc")
    expect(p.text("count")).toBe("2")
  })))
})

const queryFixture = (options: { failFirst?: boolean; staleTime?: Duration.Input } = {}) => {
  const backend = { runs: 0 }
  const Q = Query.make("check-query", {
    args: Schema.Struct({ id: Schema.Number }),
    ...(options.staleTime === undefined ? {} : { staleTime: options.staleTime }),
    run: ({ id }) => Effect.gen(function*() {
      const n = ++backend.runs
      yield* Effect.sleep("1 second")
      if (options.failFirst && n === 1) return yield* Effect.fail("query failed")
      return `${id}:${n}`
    })
  })
  const M = Message.make({ Refresh: {}, Poke: {} })
  const states: Array<AsyncResult.AsyncResult<string, string>> = []
  const Viewer = Component.make({
    name: "QueryChecker",
    Model: Schema.Struct({}),
    Message: M,
    init: (_props: { name: string }) => ({}),
    update: (ctx, m) => m._tag === "Refresh" ? ctx.invalidate(Q) : ctx,
    queries: { value: { query: Q, args: () => ({ id: 7 }) } },
    view: (h, _m, props) => {
      states.push(h.queries.value)
      const value = AsyncResult.match(h.queries.value, {
        onInitial: () => "initial",
        onFailure: () => "failure",
        onSuccess: (r) => `${r.value}${r.waiting ? " waiting" : ""}`
      })
      return h.stack({}, [
        h.text({ testId: props.name }, value),
        h.button({ testId: `${props.name}-refresh`, label: "Refresh", onPress: M.Refresh() }),
        h.button({ testId: `${props.name}-poke`, label: "Poke", onPress: M.Poke() })
      ])
    }
  })
  const Root = Component.make({
    name: "QueryPair",
    Model: Schema.Struct({}),
    Message: Message.make({ Noop: {} }),
    init: () => ({}),
    update: (ctx) => ctx,
    view: (h) => h.stack({}, [
      h.child(Viewer, { name: "a" }, "a"), h.child(Viewer, { name: "b" }, "b")
    ])
  })
  return { backend, Root, states }
}

test("checker: identical query args share one run and invalidation retains the old value", () => {
  const { backend, Root, states } = queryFixture()
  return run(Effect.scoped(Effect.gen(function*() {
    const p = yield* Play.make(Root)
    expect(p.text("a")).toBe("initial")
    expect(p.text("b")).toBe("initial")
    expect(backend.runs).toBe(1)
    yield* p.adjust("1 second")
    expect(p.text("a")).toBe("7:1")
    expect(p.text("b")).toBe("7:1")
    yield* p.tap("a-refresh")
    expect(p.text("a")).toBe("7:1 waiting")
    expect(p.text("b")).toBe("7:1 waiting")
    expect(states.at(-1)).toMatchObject({ _tag: "Success", value: "7:1", waiting: true })
    expect(backend.runs).toBe(2)
    yield* p.adjust("1 second")
    expect(p.text("a")).toBe("7:2")
    expect(p.text("b")).toBe("7:2")
  })))
})

test("checker: invalidating an in-flight query is not lost when that run completes", () => {
  const { backend, Root } = queryFixture()
  return run(Effect.scoped(Effect.gen(function*() {
    const p = yield* Play.make(Root)
    yield* p.adjust("500 millis")
    yield* p.tap("a-refresh")
    yield* p.adjust("2 seconds")
    expect(backend.runs).toBe(2)
    expect(p.text("a")).toBe("7:2")
    expect(p.text("b")).toBe("7:2")
  })))
})

test("checker: staleTime expires at the exact boundary measured from completion", () => {
  const { backend, Root } = queryFixture({ staleTime: "5 seconds" })
  return run(Effect.scoped(Effect.gen(function*() {
    const p = yield* Play.make(Root)
    yield* p.adjust("1 second")
    yield* p.adjust("4999 millis")
    yield* p.tap("a-poke")
    expect(backend.runs).toBe(1)
    expect(p.text("a")).toBe("7:1")
    yield* p.adjust("1 millis")
    yield* p.tap("b-poke")
    expect(backend.runs).toBe(2)
    expect(p.text("a")).toBe("7:1 waiting")
    yield* p.adjust("1 second")
    expect(p.text("a")).toBe("7:2")
  })))
})

test("checker: a failed query exposes AsyncResult failure and invalidate recovers", () => {
  const { backend, Root, states } = queryFixture({ failFirst: true })
  return run(Effect.scoped(Effect.gen(function*() {
    const p = yield* Play.make(Root)
    yield* p.adjust("1 second")
    expect(p.text("a")).toBe("failure")
    expect(AsyncResult.isFailure(states.at(-1)!)).toBe(true)
    yield* p.tap("b-refresh")
    expect(states.at(-1)).toMatchObject({ _tag: "Failure", waiting: true })
    yield* p.adjust("1 second")
    expect(backend.runs).toBe(2)
    expect(p.text("a")).toBe("7:2")
  })))
})

test("checker: synchronously resolving commands enqueue 1,000 updates without re-entry or loss", () => {
  const seen: number[] = []
  const snapshots: number[] = []
  let updating = false
  const M = Message.make({ Start: {}, Next: { n: Schema.Number } })
  const step = Command.make("sync-step", { overlap: "concurrent" }, (n: number) => Effect.succeed(M.Next({ n })))
  const C = Component.make({
    name: "MailboxChecker",
    Model: Schema.Struct({ n: Schema.Number }),
    Message: M,
    init: () => ({ n: 0 }),
    update: (ctx, m) => {
      expect(updating).toBe(false)
      updating = true
      try {
        if (m._tag === "Start") return ctx.run(step(1))
        expect(ctx.model.n).toBe(m.n - 1)
        seen.push(m.n)
        const next = ctx.evolve({ n: m.n })
        return m.n < 1000 ? next.run(step(m.n + 1)) : next
      } finally {
        updating = false
      }
    },
    view: (h, m) => {
      snapshots.push(m.n)
      return h.stack({}, [
        h.button({ testId: "start", label: "Start", onPress: M.Start() }),
        h.text({ testId: "n" }, String(m.n))
      ])
    }
  })
  return run(Effect.scoped(Effect.gen(function*() {
    const p = yield* Play.make(C)
    yield* p.tap("start")
    expect(p.text("n")).toBe("1000")
    expect(seen).toEqual(Array.from({ length: 1000 }, (_, i) => i + 1))
    expect(snapshots).toEqual([0, 0, ...seen])
  })))
})

test("checker: a previous tree's handler never dispatches a different message after re-render", () => {
  const received: string[] = []
  const M = Message.make({ Hide: {}, Add: {}, Delete: {} })
  const C = Component.make({
    name: "HandlerChecker",
    Model: Schema.Struct({ hidden: Schema.Boolean }),
    Message: M,
    init: () => ({ hidden: false }),
    update: (ctx, m) => {
      if (m._tag === "Hide") return ctx.evolve({ hidden: true })
      received.push(m._tag)
      return ctx
    },
    view: (h, m) => h.stack({}, [
      ...m.hidden ? [] : [h.button({ label: "Add", onPress: M.Add() })],
      h.button({ label: "Delete", onPress: M.Delete() }),
      h.button({ testId: "hide", label: "Hide Add", onPress: M.Hide() })
    ])
  })
  const host = TestHost.make()
  let dispatch: (event: HostEvent) => void = () => { throw new Error("not mounted") }
  return run(Effect.scoped(Effect.gen(function*() {
    const running = yield* Program.start(C, {
      mount: (send) => {
        dispatch = send
        return host.host.mount(send)
      }
    }, undefined)
    const tree = host.tree()
    if (tree.kind !== "stack") throw new Error("expected stack")
    const add = tree.children[0]
    if (add?.kind !== "button") throw new Error("expected Add button")
    const delayedEvent: HostEvent = { handler: add.onPress }
    host.tap("hide")
    yield* running.settle
    dispatch(delayedEvent)
    yield* running.settle
    expect(received).not.toContain("Delete")
    expect(received.length).toBeLessThanOrEqual(1)
  })))
})

test("checker: child keys retain separate models; unmount stops subscriptions and remount initializes", () => {
  const starts: string[] = []
  const stops: string[] = []
  const M = Message.make({ Inc: {} })
  const Child = Component.make({
    name: "KeyedChild",
    Model: Schema.Struct({ n: Schema.Number }),
    Message: M,
    init: (_props: { id: string }) => ({ n: 0 }),
    update: (ctx) => ctx.evolve({ n: (n) => n + 1 }),
    subscriptions: (_m, props) => [Subscription.make("tick", Stream.unwrap(Effect.sync(() => {
      starts.push(props.id)
      return Stream.fromEffectRepeat(Effect.as(Effect.sleep("1 second"), M.Inc()))
    })).pipe(Stream.ensuring(Effect.sync(() => void stops.push(props.id)))))],
    view: (h, m, props) => h.stack({}, [
      h.text({ testId: `${props.id}-n` }, String(m.n)),
      h.button({ testId: `${props.id}-inc`, label: "+", onPress: M.Inc() })
    ])
  })
  const ParentM = Message.make({ Toggle: {} })
  const Parent = Component.make({
    name: "KeyedParent",
    Model: Schema.Struct({ left: Schema.Boolean }),
    Message: ParentM,
    init: () => ({ left: true }),
    update: (ctx) => ctx.evolve({ left: (left) => !left }),
    view: (h, m) => h.stack({}, [
      h.button({ testId: "toggle", label: "Toggle", onPress: ParentM.Toggle() }),
      ...m.left ? [h.child(Child, { id: "left" }, "left")] : [],
      h.child(Child, { id: "right" }, "right")
    ])
  })
  return run(Effect.scoped(Effect.gen(function*() {
    const p = yield* Play.make(Parent)
    yield* p.tap("left-inc")
    expect(p.text("left-n")).toBe("1")
    expect(p.text("right-n")).toBe("0")
    yield* p.adjust("1 second")
    expect(p.text("left-n")).toBe("2")
    expect(p.text("right-n")).toBe("1")
    yield* p.tap("toggle")
    expect(stops).toEqual(["left"])
    yield* p.adjust("2 seconds")
    expect(p.find("left-n")).toBeUndefined()
    expect(p.text("right-n")).toBe("3")
    yield* p.tap("toggle")
    expect(p.text("left-n")).toBe("0")
    expect(p.text("right-n")).toBe("3")
    expect(starts).toEqual(["left", "right", "left"])
  })))
})

test("checker: interrupting Program.run ends subscription, command, and query fibers", () => {
  const active = { subscription: 0, command: 0, query: 0 }
  const finished: string[] = []
  const M = Message.make({ Start: {}, Done: {}, Tick: {} })
  const tracked = (kind: "command" | "query") => Effect.gen(function*() {
    active[kind]++
    yield* Effect.sleep("10 seconds")
    finished.push(kind)
    return M.Done()
  }).pipe(Effect.ensuring(Effect.sync(() => void active[kind]--)))
  const command = Command.make("scope-command", { overlap: "concurrent" }, () => tracked("command"))
  const query = Query.make("scope-query", { args: Schema.Struct({}), run: () => tracked("query") })
  const C = Component.make({
    name: "ScopeChecker",
    Model: Schema.Struct({}),
    Message: M,
    init: () => ({}),
    update: (ctx, m) => m._tag === "Start" ? ctx.run(command) : ctx,
    subscriptions: () => [Subscription.make("scope-sub", Stream.unwrap(Effect.sync(() => {
      active.subscription++
      return Stream.fromEffectRepeat(Effect.gen(function*() {
        yield* Effect.sleep("1 second")
        finished.push("subscription")
        return M.Tick()
      }))
    })).pipe(Stream.ensuring(Effect.sync(() => void active.subscription--))))],
    queries: { data: { query, args: () => ({}) } },
    view: (h) => h.button({ testId: "start", label: "Start", onPress: M.Start() })
  })
  const host = TestHost.make()
  return run(Effect.scoped(Effect.gen(function*() {
    const fiber = yield* Program.run(C, host.host).pipe(Effect.forkScoped)
    yield* yields
    host.tap("start")
    yield* yields
    expect(active).toEqual({ subscription: 1, command: 1, query: 1 })
    yield* Fiber.interrupt(fiber)
    yield* yields
    expect(active).toEqual({ subscription: 0, command: 0, query: 0 })
    yield* TestClock.adjust("20 seconds")
    expect(finished).toEqual([])
  })).pipe(Effect.provide(TestClock.layer())))
})

test("checker: all nine node kinds JSON round-trip, field submit works, split detail is absent", () => {
  const M = Message.make({ Typed: { value: Schema.String }, Submit: {}, Press: {} })
  const C = Component.make({
    name: "NodeVocabulary",
    Model: Schema.Struct({ value: Schema.String, submits: Schema.Number }),
    Message: M,
    init: () => ({ value: "", submits: 0 }),
    update: (ctx, m) => m._tag === "Typed" ? ctx.evolve({ value: m.value })
      : m._tag === "Submit" ? ctx.evolve({ submits: (n) => n + 1 }) : ctx,
    view: (h, m) => h.split({
      sidebar: h.empty({ text: "Empty" }),
      main: h.stack({ gap: undefined }, [
        h.text({ testId: "submits", role: "title" }, String(m.submits)),
        h.field({ testId: "field", value: m.value, multiline: true, onInput: (value) => M.Typed({ value }), onSubmit: M.Submit() }),
        h.button({ testId: "press", label: "Press", onPress: M.Press(), disabled: false }),
        h.list({}, [
          h.row({ onPress: M.Press(), selected: true }, [h.badge({ tone: "done", text: "Done" })]),
          h.row({}, [])
        ])
      ])
    })
  })
  return run(Effect.scoped(Effect.gen(function*() {
    const p = yield* Play.make(C)
    yield* p.type("field", "hello\n\"world\" 🐈")
    expect(p.text("submits")).toBe("0")
    yield* p.submit("field")
    expect(p.text("submits")).toBe("1")
    const kinds = new Set<Node["kind"]>()
    const walk = (n: Node): void => {
      kinds.add(n.kind)
      if ("children" in n) n.children.forEach(walk)
      if (n.kind === "split") {
        expect("detail" in n).toBe(false)
        walk(n.sidebar)
        walk(n.main)
      }
    }
    for (const tree of p.trees()) {
      expect(JSON.parse(JSON.stringify(tree))).toStrictEqual(tree)
      walk(tree)
    }
    expect([...kinds].sort()).toEqual(["badge", "button", "empty", "field", "list", "row", "split", "stack", "text"])
  })))
})
