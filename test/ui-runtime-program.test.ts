import { expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { Demo, Program, TestHost } from "@agent-board/ui-runtime"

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
