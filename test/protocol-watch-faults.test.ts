/**
 * Read.watch when the feed fails: transient failures (no status, 5xx) are retried from the last
 * cursor, so nothing posted during an outage is lost; a refusal (4xx) fails the stream at once.
 * The ablation eval of 2026-12-04 found the lost-during-outage case was the one most often missed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Cause, Duration, Effect, Exit, Option, Stream } from "effect"
import { type BoardChange, Read, type TaskId } from "@agent-board/protocol"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"

type Fault = "503" | "network" | "403"
const faults: Array<Fault> = []
let feedCalls = 0
let tb: TestBoard

beforeAll(async () => {
  tb = await startBoard([], {
    fetch: (request, board) => {
      if (!new URL(request.url).pathname.endsWith("/events")) return board(request)
      feedCalls++
      const fault = faults.shift()
      if (fault === "network") return Promise.reject(new TypeError("fetch failed"))
      if (fault === "503") return Promise.resolve(Response.json({ error: { code: "unavailable", message: "later" } }, { status: 503 }))
      if (fault === "403") return Promise.resolve(Response.json({ error: { code: "forbidden", message: "no" } }, { status: 403 }))
      return board(request)
    },
  })
})
afterAll(() => tb.close())

/** The owner's request, taken in by the orchestrator's intake so it is a task in main. */
const post = (text: string) => Effect.promise(() => tb.request(text))
const saw = (seen: ReadonlyArray<BoardChange>, id: TaskId) => seen.some((c) => Option.contains(c.task, id))
const until = (what: string, done: () => boolean) =>
  Effect.gen(function*() {
    while (!done()) yield* Effect.sleep(Duration.millis(20))
  }).pipe(Effect.timeoutOrElse({ duration: Duration.seconds(12), orElse: () => Effect.die(new Error(`never saw ${what}`)) }))

/** Watches as the owner while `body` runs, then closes the scope. */
const watching = (body: (seen: ReadonlyArray<BoardChange>) => Effect.Effect<void>) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const seen: Array<BoardChange> = []
    const read = yield* Read
    yield* read.watch().pipe(Stream.runForEach((c) => Effect.sync(() => void seen.push(c))), Effect.forkScoped)
    yield* Effect.sleep(Duration.millis(300))
    yield* body(seen)
  })).pipe(Effect.provide(tb.as("owner"))))

describe("watch under faults", () => {
  test("503s and a network error are retried and the feed keeps flowing", async () => {
    await watching((seen) =>
      Effect.gen(function*() {
        faults.push("503", "network", "503")
        const r = yield* post("after a flaky patch")
        yield* until("the request", () => saw(seen, r.id))
      })
    )
  }, 30_000)

  test("nothing posted during an outage is lost: the retry resumes from the last cursor", async () => {
    await watching((seen) =>
      Effect.gen(function*() {
        const first = yield* post("before the outage")
        yield* until("the first request", () => saw(seen, first.id))
        faults.push("503", "503")
        const during = [yield* post("during 1"), yield* post("during 2"), yield* post("during 3")]
        yield* until("every request from the outage", () => during.every((r) => saw(seen, r.id)))
      })
    )
  }, 30_000)

  test("a 403 fails the stream with a BoardError after one poll", async () => {
    faults.length = 0
    faults.push("403")
    const before = feedCalls
    const exit = await Effect.runPromise(
      Read.use((r) => r.watch().pipe(Stream.runDrain, Effect.exit, Effect.timeout(Duration.seconds(5)))).pipe(
        Effect.provide(tb.as("owner")),
      ),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none()
    expect(Option.isSome(error) && error.value._tag === "BoardError").toBe(true)
    expect(feedCalls - before).toBe(1)
  }, 15_000)
})
