/**
 * Read.requests and Read.watch against a real VB board: the owner's requests, newest first, and
 * the live feed of changes a caller may see, which ends when its scope closes.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Cause, Duration, Effect, Exit, Fiber, Option, Stream } from "effect"
import { type BoardChange, Claims, Read, type Role, Talk, type TaskId } from "@agent-board/protocol"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"

const P = "suppco"
let tb: TestBoard
beforeAll(async () => { tb = await startBoard([P]) })
afterAll(() => tb.close())

const layerOf = (role: Role, task?: TaskId) =>
  tb.as(role, { project: role === "owner" || role === "orchestrator" ? undefined : P, ...(task ? { task } : {}) })
const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, task?: TaskId) =>
  Effect.runPromise(effect.pipe(Effect.provide(layerOf(role, task))) as Effect.Effect<A, E>)
const claimed = async (role: Role) => {
  const got = await as(role, Claims.use((c) => c.next([role])))
  if (Option.isNone(got)) throw new Error(`nothing ready for ${role}`)
  return got.value
}
const talk = <A, E>(role: Role, task: TaskId, f: (t: Talk["Service"]) => Effect.Effect<A, E>) =>
  as(role, Talk.use(f), task)

describe("requests", () => {
  test("the owner sees its requests newest first, a just-completed one included; anyone else sees none", async () => {
    const done = await tb.request("first: finish me")
    expect((await claimed("orchestrator")).task.id).toBe(done.id)
    await talk("orchestrator", done.id, (t) => t.done("finished"))
    const open = await tb.request("second: leave me open")

    const mine = await as("owner", Read.use((r) => r.requests()))
    expect(mine.map((t) => t.id)).toEqual([open.id, done.id])
    expect(mine.map((t) => t.state)).toEqual(["ready", "completed"])
    expect(mine.every((t) => t.kind === "request" && t.from === "owner")).toBe(true)

    expect(await as("orchestrator", Read.use((r) => r.requests()))).toEqual([])
    // Tidy: nothing left ready for the next test's runners.
    await claimed("orchestrator")
    await talk("orchestrator", open.id, (t) => t.done("ok"))
  })
})

describe("watch", () => {
  test("the owner sees an assignment, an answered ask and a completion; closing the scope ends it", async () => {
    const seen: Array<BoardChange> = []
    /** Waits until a change after `from` matches, failing after 10 s. */
    const arrives = (from: number, what: string, match: (c: BoardChange) => boolean) =>
      Effect.gen(function*() {
        while (!seen.slice(from).some(match)) yield* Effect.sleep(Duration.millis(20))
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(10),
          orElse: () => Effect.die(new Error(`no change for ${what}; saw ${JSON.stringify(seen)}`)),
        }),
      )
    const about = (id: TaskId, channel: string) => (c: BoardChange) =>
      c.channel === channel && Option.contains(c.task, id)
    const step = <A>(f: () => Promise<A>) => Effect.promise(f)

    const program = Effect.gen(function*() {
      const fiber = yield* Effect.scoped(Effect.gen(function*() {
        const read = yield* Read
        const fiber = yield* read.watch().pipe(
          Stream.runForEach((c) => Effect.sync(() => seen.push(c))),
          Effect.forkScoped,
        )
        // Let the first poll reach the board: the feed starts from now.
        yield* Effect.sleep(Duration.millis(300))

        const request = yield* step(() => tb.request("watch me"))
        yield* arrives(0, "the request", about(request.id, "main"))
        yield* step(() => claimed("orchestrator"))

        yield* step(() => talk("orchestrator", request.id, (t) => t.triage({ intent: "work", summary: "test work", projects: [P] })))
        let mark = seen.length
        const lead = yield* step(() =>
          talk("orchestrator", request.id, (t) => t.assign({ to: "lead", brief: "lead: watch me", project: P }))
        )
        yield* arrives(mark, "the assignment", about(lead.id, `p/${P}`))

        mark = seen.length
        const ask = yield* step(() => talk("orchestrator", request.id, (t) => t.ask("which region?")))
        yield* step(() => as("owner", Talk.use((t) => t.answer(ask.id, "us-east"))))
        yield* arrives(mark, "the answered ask", about(ask.id, "main"))

        yield* step(() => tb.intake(ask.id))
        yield* step(() => claimed("orchestrator"))
        mark = seen.length
        yield* step(() => talk("orchestrator", request.id, (t) => t.done("watched")))
        yield* arrives(mark, "the completion", about(request.id, "main"))
        return fiber
      }))
      // The scope is closed: the pending long poll was interrupted and the stream is over.
      const started = Date.now()
      const exit = yield* Fiber.await(fiber)
      return { exit, took: Date.now() - started }
    }).pipe(Effect.provide(layerOf("owner")))

    const { exit, took } = await Effect.runPromise(
      program.pipe(Effect.timeoutOrElse({ duration: Duration.seconds(20), orElse: () => Effect.die(new Error("timed out")) })),
    )
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    expect(took).toBeLessThan(1_000)
    expect(seen.every((c) => c.channel === "main" || c.channel.startsWith("p/"))).toBe(true)
  }, 30_000)
})
