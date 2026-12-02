import { afterEach, beforeEach, expect, test } from "bun:test"
import { Cause, Duration, Effect, Exit, Fiber, Layer, Option, Stream } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import {
  Board, BoardError, Caller, Claims, Read, ReadLive, Talk,
  type BoardChange, type Role, type TaskId,
} from "@agent-board/protocol"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"

let tb: TestBoard
beforeEach(async () => { tb = await startBoard(["check"]) })
afterEach(() => tb.close())

const as = <A, E>(
  role: Role,
  effect: Effect.Effect<A, E, Board | Caller | Claims | Read | Talk>,
  task?: TaskId,
) => Effect.runPromise(effect.pipe(Effect.provide(tb.as(role, { project: "check", task }))))

const request = (text: string) => tb.request(text)
const until = (ready: () => boolean) => Effect.gen(function*() {
  while (!ready()) yield* Effect.sleep("10 millis")
}).pipe(Effect.timeout("3 seconds"))

test("scope closure includes pending long-poll interruption within one second", async () => {
  const outcome = await as("owner", Effect.gen(function*() {
    const read = yield* Read
    const { fiber, closingAt } = yield* Effect.scoped(Effect.gen(function*() {
      const fiber = yield* read.watch().pipe(Stream.runDrain, Effect.forkScoped)
      yield* Effect.sleep("100 millis")
      return { fiber, closingAt: Date.now() }
    }))
    const exit = yield* Fiber.await(fiber)
    return { exit, elapsed: Date.now() - closingAt }
  }).pipe(Effect.timeout("2 seconds")))
  expect(outcome.elapsed).toBeLessThan(1_000)
  expect(Exit.isFailure(outcome.exit) && Cause.hasInterruptsOnly(outcome.exit.cause)).toBe(true)
})

test("watch excludes history and includes a change 100 ms after starting", async () => {
  const old = await request("before watch")
  await new Promise((resolve) => setTimeout(resolve, 10))
  const startedAt = Date.now()
  const seen: Array<BoardChange> = []
  const fresh = await as("owner", Effect.scoped(Effect.gen(function*() {
    const read = yield* Read
    yield* read.watch().pipe(
      Stream.runForEach((change) => Effect.sync(() => { seen.push(change) })),
      Effect.forkScoped,
    )
    yield* Effect.sleep("100 millis")
    const fresh = yield* Effect.promise(() => request("100 ms after watch"))
    yield* until(() => seen.some((change) => Option.contains(change.task, fresh.id)))
    yield* Effect.sleep("100 millis")
    return fresh
  })))
  expect(seen.some((change) => Option.contains(change.task, old.id))).toBe(false)
  expect(seen.every((change) => change.at.epochMilliseconds >= startedAt)).toBe(true)
  // Taking a thread in is a few writes (labels, the task, 👀), each one change; at least one names the task.
  expect(seen.filter((change) => Option.contains(change.task, fresh.id)).length).toBeGreaterThanOrEqual(1)
})

test("watch delivers twenty concurrent requests exactly once across cursor pages", async () => {
  const baseline = await as("owner", Board.use((b) => b.events(Option.none(), Duration.zero)))
  const seen: Array<BoardChange> = []
  const created = await as("owner", Effect.scoped(Effect.gen(function*() {
    const read = yield* Read
    yield* read.watch().pipe(
      Stream.runForEach((change) => Effect.sync(() => { seen.push(change) })),
      Effect.forkScoped,
    )
    yield* Effect.sleep("100 millis")
    const created = yield* Effect.promise(() => Promise.all(
      Array.from({ length: 20 }, (_, i) => request(`burst ${i}`)),
    ))
    yield* until(() => created.every((task) => seen.some((change) => Option.contains(change.task, task.id))))
    yield* Effect.sleep("150 millis")
    return created
  })))
  const raw = await as("owner", Board.use((b) => b.events(Option.some(baseline.cursor), Duration.zero)))
  const key = (change: BoardChange) => [change.channel, Option.getOrNull(change.task), change.at.epochMilliseconds]
  expect(seen.map(key)).toEqual(raw.events.map(key))
  // Every event once: what the watch saw for each task is exactly what the feed holds for it.
  for (const task of created) {
    const inFeed = raw.events.filter((event) => Option.contains(event.task, task.id)).length
    expect(inFeed).toBeGreaterThanOrEqual(1)
    expect(seen.filter((change) => Option.contains(change.task, task.id))).toHaveLength(inFeed)
  }
})

test("requests sorts newest first and days=0 excludes closed requests while retaining open ones", async () => {
  const done = await request("finish this request")
  const claimed = await as("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
  expect(Option.isSome(claimed) && claimed.value.task.id).toBe(done.id)
  await as("orchestrator", Talk.use((t) => t.done("complete")), done.id)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const open = await request("keep this request open")
  expect((await as("owner", Read.use((r) => r.requests(0)))).map((t) => t.id)).toEqual([open.id])
  expect((await as("owner", Read.use((r) => r.requests(100_000)))).map((t) => t.id)).toEqual([open.id, done.id])
  for (const role of ["orchestrator", "lead", "implementer", "reviewer", "researcher"] satisfies Array<Role>) {
    expect(await as(role, Read.use((r) => r.requests()))).toEqual([])
  }
})

test("Board.events returns BoardError promptly for a real board 4xx", async () => {
  const result = await as("owner", Board.use((b) => b.events(Option.none(), Duration.seconds(-1))).pipe(
    Effect.result,
    Effect.timeout("1 second"),
  ))
  expect(result._tag).toBe("Failure")
  if (result._tag === "Failure") {
    expect(result.failure).toBeInstanceOf(BoardError)
    expect(result.failure.status).toBe(400)
  }
})

const errorLayer = (status: () => number, body: "json" | "text" = "json") => {
  const http = HttpClient.make((req) => Effect.sync(() => {
    const code = status()
    return HttpClientResponse.fromWeb(req, body === "text"
      ? new Response("Forbidden", { status: code })
      : Response.json({ error: { code: "check_failure", message: "injected check response" } }, { status: code }))
  }))
  return ReadLive.pipe(Layer.provide(Layer.merge(
    Board.layer({ url: "http://127.0.0.1/check", token: "local-check-only" }).pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    ),
    Caller.layer({ role: "owner", machine: "check", task: Option.none(), project: Option.none() }),
  )))
}

test("watch fails with BoardError on 403 rather than retrying forever", async () => {
  let calls = 0
  const result = await Effect.runPromise(Read.use((r) => r.watch().pipe(Stream.runDrain)).pipe(
    Effect.provide(errorLayer(() => { calls++; return 403 })),
    Effect.result,
    Effect.timeout("1 second"),
  ))
  expect(result._tag).toBe("Failure")
  if (result._tag === "Failure") {
    expect(result.failure).toBeInstanceOf(BoardError)
    expect(result.failure.status).toBe(403)
  }
  expect(calls).toBe(1)
})

test("watch retries a transient 503 then propagates the subsequent 403", async () => {
  let calls = 0
  const result = await Effect.runPromise(Read.use((r) => r.watch().pipe(Stream.runDrain)).pipe(
    Effect.provide(errorLayer(() => ++calls === 1 ? 503 : 403)),
    Effect.result,
    Effect.timeout("2 seconds"),
  ))
  expect(result._tag).toBe("Failure")
  if (result._tag === "Failure") expect(result.failure.status).toBe(403)
  expect(calls).toBe(2)
})

test("watch fails with BoardError on a plain-text 403 rather than retrying forever", async () => {
  let calls = 0
  const result = await Effect.runPromise(Read.use((r) => r.watch().pipe(Stream.runDrain)).pipe(
    Effect.provide(errorLayer(() => { calls++; return 403 }, "text")),
    Effect.timeout("1200 millis"),
    Effect.result,
  ))
  expect(result._tag).toBe("Failure")
  if (result._tag === "Failure") {
    expect({ error: result.failure._tag, calls }).toEqual({ error: "BoardError", calls: 1 })
  }
})
