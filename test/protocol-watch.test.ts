/**
 * Read.watch and requests, watch under faults, and Board's errors.
 */
import { afterAll, beforeAll, describe, expect, test, afterEach, beforeEach } from "bun:test"
import { Cause, Duration, Effect, Exit, Fiber, Option, Stream, Layer } from "effect"
import {
  type BoardChange,
  Claims,
  dueAt,
  MessageId,
  parseWorkday,
  Read,
  type Role,
  TakeIn,
  TakeInLive,
  Talk,
  TaskId,
  Board,
  BoardError,
  Caller,
  ReadLive,
  approvalWords,
  isApprovalWord,
} from "@agent-board/protocol"
import { TestClock } from "effect/testing"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"
import { HttpClient, HttpClientResponse } from "effect/http"

/**
 * Read.requests and Read.watch against a real VB board: the owner's requests, newest first, and
 * the live feed of changes a caller may see, which ends when its scope closes.
 */
describe("protocol-watch", () => {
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

          yield* step(() => tb.takeIn(ask.id))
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
})

describe("protocol-watch.check", () => {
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
})

/**
 * Read.watch when the feed fails: transient failures (no status, 5xx) are retried from the last
 * cursor, so nothing posted during an outage is lost; a refusal (4xx) fails the stream at once.
 * The ablation eval of 2026-12-04 found the lost-during-outage case was the one most often missed.
 */
describe("protocol-watch-faults", () => {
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

  /** The owner's request, taken in by the orchestrator's take-in watch so it is a task in main. */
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
})

/**
 * How Board turns each way a VB call can go wrong into a BoardError: VB's own refusal keeps its
 * code and status, a refusal in some other body keeps only the status, a call that never got an
 * answer has neither, and an answer of the wrong shape says so.
 */
describe("protocol-board-errors", () => {
  type Fault = "html502" | "network" | "badShape"
  let fault: Fault | undefined
  let tb: TestBoard

  beforeAll(async () => {
    tb = await startBoard([], {
      fetch: (request, board) => {
        const now = fault
        fault = undefined
        if (now === "network") return Promise.reject(new TypeError("fetch failed"))
        if (now === "html502") return Promise.resolve(new Response("<html>bad gateway</html>", { status: 502 }))
        if (now === "badShape") return Promise.resolve(Response.json({ message: "not a thread" }))
        return board(request)
      },
    })
  })
  afterAll(() => tb.close())

  /** The BoardError reading a task fails with, under `next` (none: VB answers itself). */
  const failure = (next: Fault | undefined, id = "999999") =>
    tb.run(Effect.gen(function*() {
      fault = next
      const board = yield* Board
      return yield* Effect.flip(board.task(TaskId.make(id)))
    }).pipe(Effect.provide(tb.boardAs("owner")))) as Promise<BoardError>

  describe("Board errors", () => {
    test("VB's own refusal keeps its code, message and status", async () => {
      const e = await failure(undefined)
      expect(e.operation).toBe("task")
      expect(e.code).toBe("message_not_found")
      expect(e.status).toBe(404)
    })

    test("a refusal in a body that isn't VB's is HTTP <status>, with no code", async () => {
      const e = await failure("html502")
      expect(e.reason).toBe("HTTP 502")
      expect(e.status).toBe(502)
      expect(e.code).toBeUndefined()
    })

    test("a call that never got an answer has no status", async () => {
      const e = await failure("network")
      expect(e.status).toBeUndefined()
      expect(e.code).toBeUndefined()
    })

    test("an answer of the wrong shape is an unexpected answer", async () => {
      const e = await failure("badShape")
      expect(e.reason).toStartWith("unexpected answer from the board: ")
      expect(e.code).toBeUndefined()
    })
  })
})

/**
 * Questions with a default (PRD A6, D4): the take-in sweep answers a question still waiting on the
 * owner at its due time with the default, as a reply labelled ab.from=default that wakes the asker.
 * Due 2 hours after asking inside the owner's working day (09:00-18:00 local by default), else at the
 * next workday start. The clock is TestClock, for both the ask and the sweep.
 */
describe("protocol-default-answers", () => {
  let tb: TestBoard
  beforeAll(async () => { tb = await startBoard([]) })
  afterAll(() => tb.close())

  /** Local time on a fixed day, so the cases read the same in any time zone. */
  const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime()
  const atTime = <A, E>(now: number, effect: Effect.Effect<A, E, any>) =>
    Effect.runPromise(
      Effect.gen(function*() {
        yield* TestClock.setTime(now)
        return yield* effect
      }).pipe(Effect.provide(TestClock.layer())) as Effect.Effect<A, E>,
    )
  const board = <A>(f: (b: Board["Service"]) => Effect.Effect<A, BoardError>) =>
    Effect.runPromise(Board.use(f).pipe(Effect.provide(tb.boardAs("owner"))))
  /** The orchestrator asks the owner in its request's thread, at `now`. */
  const askAt = (now: number, task: TaskId, question: string, options: { readonly default?: string; readonly ownerCall?: boolean }) =>
    atTime(now, Talk.use((t) => t.ask(question, options)).pipe(Effect.provide(tb.as("orchestrator", { task }))))
  /** The take-in sweep of one thread in main, at `now`. */
  const sweepAt = (now: number, thread: TaskId) =>
    atTime(now, TakeIn.use((i) => i.thread(MessageId.make(thread))).pipe(Effect.provide(TakeInLive.pipe(Layer.provide(tb.boardAs("orchestrator"))))))
  const defaults = async (thread: TaskId) =>
    (await board((b) => b.thread(MessageId.make(thread)))).replies.filter((m) => m.labels["ab.from"] === "default")
  const stateOf = async (id: TaskId) => (await board((b) => b.task(id))).state
  /** A request, claimed by the orchestrator, so it can ask. */
  const claimedRequest = async (text: string) => {
    const request = await tb.request(text)
    const got = await Effect.runPromise(Claims.use((c) => c.next(["orchestrator"])).pipe(Effect.provide(tb.as("orchestrator"))))
    expect(Option.getOrThrow(got).task.id).toBe(request.id)
    return request.id
  }
  /** Close the request, so nothing is left ready for the next test. */
  const finish = (id: TaskId) =>
    Effect.runPromise(Effect.gen(function*() {
      const got = yield* Claims.use((c) => c.next(["orchestrator"]))
      expect(Option.getOrThrow(got).task.id).toBe(id)
      yield* Talk.use((t) => t.done("ok"))
    }).pipe(Effect.provide(tb.as("orchestrator", { task: id }))))

  test("dueAt: 2 hours inside the working day, else the next workday start", () => {
    const hours = Option.getOrThrow(parseWorkday("09:00-18:00"))
    expect(dueAt(at(14, 10), hours)).toBe(at(14, 12))
    expect(dueAt(at(14, 16), hours)).toBe(at(14, 18))
    expect(dueAt(at(14, 16, 1), hours)).toBe(at(15, 9))
    expect(dueAt(at(14, 23), hours)).toBe(at(15, 9))
    expect(dueAt(at(14, 3), hours)).toBe(at(14, 9))
    expect(dueAt(at(14, 7, 30), hours)).toBe(at(14, 9, 30))
    expect(Option.isNone(parseWorkday("18:00-09:00"))).toBe(true)
    expect(Option.isNone(parseWorkday("9-18"))).toBe(true)
  })

  test("inside the working day: answered with the default 2 hours after asking, waking the asker", async () => {
    const id = await claimedRequest("default inside the workday")
    await askAt(at(14, 10), id, "which region?", { default: "us-east-1", ownerCall: true })
    const asked = (await board((b) => b.thread(MessageId.make(id)))).replies.find((m) => m.text.startsWith("❓ which region?"))!
    expect(asked.labels["ab.default"]).toBe("us-east-1")
    expect(asked.labels["ab.due"]).toBe(String(at(14, 12)))
    expect(asked.text).toContain("Default if nobody answers by 2026-12-14 12:00: us-east-1")
    expect(await stateOf(id)).toBe("blocked")

    await sweepAt(at(14, 11, 59), id)
    expect(await defaults(id)).toEqual([])
    expect(await stateOf(id)).toBe("blocked")

    await sweepAt(at(14, 12), id)
    const posted = await defaults(id)
    expect(posted.map((m) => [m.text, m.labels["ab.answers"], m.labels["ab.relayed"]])).toEqual([["us-east-1", id, id]])
    expect(await stateOf(id)).toBe("ready")
    expect((await board((b) => b.thread(MessageId.make(id)))).root.labels["ab.asking"]).toBeUndefined()

    // Another sweep posts nothing more.
    await sweepAt(at(14, 15), id)
    expect((await defaults(id)).length).toBe(1)
    await finish(id)
  })

  test("after hours: answered at the next workday start", async () => {
    const id = await claimedRequest("default after hours")
    await askAt(at(14, 17), id, "ship tonight?", { default: "no, tomorrow" })
    await sweepAt(at(14, 19), id)
    await sweepAt(at(15, 8, 59), id)
    expect(await defaults(id)).toEqual([])
    expect(await stateOf(id)).toBe("blocked")

    await sweepAt(at(15, 9), id)
    expect((await defaults(id)).map((m) => m.text)).toEqual(["no, tomorrow"])
    expect(await stateOf(id)).toBe("ready")
    await finish(id)
  })

  test("answered before it is due: no default is posted", async () => {
    const id = await claimedRequest("default not needed")
    await askAt(at(14, 10), id, "which table?", { default: "prices_v1" })
    await Effect.runPromise(Talk.use((t) => t.answer(id, "prices_v2")).pipe(Effect.provide(tb.as("owner"))))
    await sweepAt(at(14, 11), id)
    expect(await stateOf(id)).toBe("ready")

    await sweepAt(at(14, 13), id)
    expect(await defaults(id)).toEqual([])
    await finish(id)
  })

  test("an owner call without a default never auto-answers", async () => {
    const id = await claimedRequest("no default")
    await askAt(at(14, 10), id, "merge it?", { ownerCall: true })
    await sweepAt(at(20, 12), id)
    expect(await defaults(id)).toEqual([])
    expect(await stateOf(id)).toBe("blocked")
    await Effect.runPromise(Talk.use((t) => t.answer(id, "yes")).pipe(Effect.provide(tb.as("owner"))))
    await sweepAt(at(20, 12), id)
    await finish(id)
  })

  test("--default is refused with --approval, and when it is empty", async () => {
    const id = await claimedRequest("refusals")
    const refused = (options: { readonly default: string; readonly approval?: boolean }) =>
      atTime(at(14, 10), Talk.use((t) => t.ask("approve?", options)).pipe(Effect.provide(tb.as("orchestrator", { task: id })), Effect.flip))
    expect((await refused({ default: "yes", approval: true })).reason).toContain("--default does not go with --approval")
    expect((await refused({ default: "  " })).reason).toContain("--default needs an answer")
    expect(await stateOf(id)).toBe("claimed")
    await Effect.runPromise(Talk.use((t) => t.done("ok")).pipe(Effect.provide(tb.as("orchestrator", { task: id }))))
  })
})

describe("the owner's approval words (PRD D1)", () => {
  test("the whole trimmed reply, case and trailing punctuation ignored; anything longer is an answer", () => {
    for (const yes of ["approve", "Approved", " YES ", "ok.", "Go!", "lgtm!!", "Approve."]) expect(isApprovalWord(yes)).toBe(true)
    for (const no of ["yes but use B", "approve it", "okay", "go ahead", "", "not ok", "¿ok"]) expect(isApprovalWord(no)).toBe(false)
    expect(approvalWords).toEqual(["approve", "approved", "yes", "ok", "go", "lgtm"])
  })
})
