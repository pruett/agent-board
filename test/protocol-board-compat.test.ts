/**
 * Board's client is declared as an HttpApi; the hand-written client before it (14a9dd826) is the
 * oracle. For each request shape and each answer VB might give, the two must end the same way:
 * the same request on the wire, the same success, or the same typed BoardError. No answer from the
 * board may surface as a defect, since the runner retries a BoardError and a defect escapes it.
 */
import { afterAll, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, DateTime, Duration, Effect, Exit, Layer, Option, Result } from "effect"
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http"
import { Board, BoardClaim, BoardTask, MessageId, TaskId } from "../packages/protocol/src/Board.ts"

// The pre-HttpApi client, loaded from git with only its import locations changed.
const directory = mkdtempSync(join(tmpdir(), "protocol-board-compat-"))
const oldSource = execFileSync("git", ["show", "14a9dd826:packages/protocol/src/Board.ts"], { encoding: "utf8" })
const oldPath = join(directory, "Board.ts")
writeFileSync(oldPath, oldSource.replace(/from "([^"]+)"/g, (_, specifier: string) => {
  const target = specifier.startsWith("./")
    ? new URL(`../packages/protocol/src/${specifier.slice(2)}`, import.meta.url).href
    : import.meta.resolve(specifier)
  return `from ${JSON.stringify(target)}`
}))
const { Board: OldBoard }: typeof import("../packages/protocol/src/Board.ts") = await import(oldPath)
afterAll(() => rmSync(directory, { recursive: true, force: true }))

/** A Board layer over an HttpClient that answers every request with `answer`. */
const over = (
  service: typeof Board,
  answer: (request: HttpClientRequest.HttpClientRequest) => Response,
  config: Partial<Parameters<typeof Board.layer>[0]> = {},
) =>
  service.layer({ url: "https://board.test/api/board", token: "test", ...config }).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make((request) =>
      Effect.sync(() => HttpClientResponse.fromWeb(request, answer(request)))
    ))),
  )

/** How an exit ended, with defects and typed failures told apart. */
const outcome = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.map((reason) =>
      Cause.isDieReason(reason)
        ? { kind: "defect", message: reason.defect instanceof Error ? reason.defect.message : String(reason.defect) }
        : Cause.isFailReason(reason)
        ? { kind: "typed", error: reason.error }
        : { kind: "interrupt" }
    )
    : [{ kind: "success" }]

// --- Requests ----------------------------------------------------------------------------------

const notFound = () => Response.json({ error: { code: "message_not_found", message: "not found" } }, { status: 404 })

/** The requests one operation sends, and how it ended, when VB answers every call with 404. */
const capture = async <A, E>(operation: Effect.Effect<A, E, Board>, from?: string, service = Board) => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = []
  const exit = await Effect.runPromiseExit(operation.pipe(Effect.provide(over(service, (request) => {
    requests.push(request)
    return notFound()
  }, { url: "https://example.test/api/board///", token: "check-only", ...(from === undefined ? {} : { from }) }))))
  return { exit, requests }
}

for (const from of [undefined, "owner", "lead", ""]) {
  test(`request headers and mount prefix for from=${JSON.stringify(from)}`, async () => {
    const { requests } = await capture(Board.use((b) => b.addLabels(MessageId.make("a/b?& #ü"), {})), from)
    const request = requests[0]!
    expect(request.url).toBe("https://example.test/api/board/messages/a%2Fb%3F%26%20%23%C3%BC/labels")
    expect(request.headers.authorization).toBe("Bearer check-only")
    expect(request.headers.accept).toBe("application/json")
    expect(request.headers["x-board-profile"]).toBe(from === "owner" ? undefined : from)
    expect(request.body._tag).toBe("Uint8Array")
    if (request.body._tag === "Uint8Array") expect(JSON.parse(new TextDecoder().decode(request.body.body))).toEqual({ set: {} })
  })
}

test("query keeps duplicate label filters, special characters and empty values", async () => {
  const { requests } = await capture(Board.use((b) => b.listTasks("a/b?& #ü", { state: "all", labels: { "x =?": "ü&+", empty: "" } })))
  expect(requests[0]!.urlParams.params).toEqual([
    ["channel", "a/b?& #ü"], ["limit", "200"], ["state", "all"], ["label", "x =?=ü&+"], ["label", "empty="],
  ])
})

test("events query preserves an empty cursor and rounds wait", async () => {
  const { requests } = await capture(Board.use((b) => b.events(Option.some(""), Duration.millis(1001))))
  expect(requests[0]!.urlParams.params).toEqual([["wait", "2"], ["after", ""]])
})

// The old client sent `/messages/.` and `/messages/..`, which URL normalization turns into other
// routes; it got message_not_found only because this test's VB answers everything with it.
// HttpApiClient refuses to build such a path (as a defect), so Board answers locally, without a
// request, with the BoardError VB gives for a missing message. Only the reason text differs.
for (const id of [".", ".."]) {
  test(`task(${JSON.stringify(id)}) is a typed message_not_found 404, as before, without a request`, async () => {
    const before = outcome((await capture(OldBoard.use((b) => b.task(TaskId.make(id))), undefined, OldBoard)).exit)
    const { exit, requests } = await capture(Board.use((b) => b.task(TaskId.make(id))))
    const after = outcome(exit)
    expect(requests).toEqual([])
    const strip = (o: ReturnType<typeof outcome>) => o.map((r) => "error" in r ? { ...r, error: { ...r.error, reason: "" } } : r)
    expect(strip(after)).toEqual(strip(before))
    expect(after).toMatchObject([{ kind: "typed", error: { code: "message_not_found", status: 404 } }])
  })
}

test("malformed surrogate IDs were already defects before the refactor", async () => {
  for (const id of ["\uD800", "\uDC00"]) {
    const before = outcome((await capture(OldBoard.use((b) => b.task(TaskId.make(id))), undefined, OldBoard)).exit)
    const after = outcome((await capture(Board.use((b) => b.task(TaskId.make(id))))).exit)
    expect(after).toEqual(before)
  }
})

// --- Answers -----------------------------------------------------------------------------------

/** How createChannel (an answer it ignores) or task (an answer it reads) ends under `answer`. */
const run = async (before: boolean, answer: () => Response, operation: "createChannel" | "task" = "createChannel") => {
  const service = before ? OldBoard : Board
  const result = await Effect.runPromise(service.use((board) =>
    operation === "task" ? board.task(TaskId.make("1")).pipe(Effect.asVoid) : board.createChannel("main")
  ).pipe(Effect.provide(over(service, answer)), Effect.result))
  return Result.isSuccess(result)
    ? { outcome: "success" }
    : { outcome: "failure", operation: result.failure.operation, code: result.failure.code, status: result.failure.status, reason: result.failure.reason }
}

for (const status of [200, 201, 202, 206, 299, 400, 401, 403, 404, 409, 422, 429, 500, 502, 599]) {
  test(`JSON answer at ${status} ends as before`, async () => {
    const answer = () => Response.json(status >= 400 ? { error: { code: "claim_lost", message: "lease lost" } } : {}, { status })
    expect(await run(false, answer)).toEqual(await run(true, answer))
  })
}

for (const [name, body] of [["empty", ""], ["HTML", "<html>oops</html>"], ["malformed JSON", "{"]] as const) {
  for (const status of [200, 201, 400, 409, 502]) {
    for (const operation of ["createChannel", "task"] as const) {
      test(`${name} answer at ${status} to ${operation} ends as before`, async () => {
        const answer = () => new Response(body, { status })
        expect(await run(false, answer, operation)).toEqual(await run(true, answer, operation))
      })
    }
  }
}

for (const status of [204, 205, 304]) {
  test(`bodiless answer at ${status} ends as before`, async () => {
    const answer = () => new Response(null, { status })
    expect(await run(false, answer)).toEqual(await run(true, answer))
  })
}

for (const body of [{}, { message: null }, { message: "not a thread" }]) {
  test(`wrong-shape task body ${JSON.stringify(body)} keeps the exact reason`, async () => {
    const answer = () => Response.json(body)
    expect(await run(false, answer, "task")).toEqual(await run(true, answer, "task"))
  })
}

// --- Claims ------------------------------------------------------------------------------------

const claimId = TaskId.make("claim-check")
const held = new BoardClaim({
  task: new BoardTask({
    id: claimId, channel: "main", text: "claim", labels: { "ab.claim": "1.nonce" },
    state: "claimed", needs: [], result: Option.none(), author: "owner",
    createdAt: DateTime.makeUnsafe("2026-12-07T00:00:00Z"), epoch: 1,
  }),
  lease: "1.nonce",
})

test("claim refusals keep VB's code, reason and status at every 4xx and 5xx", async () => {
  let status = 400
  let code = "claim_not_held"
  const layer = over(Board, () => Response.json({ error: { code, message: "claim proof refused" } }, { status }), { token: "check" })
  await Effect.runPromise(Effect.gen(function*() {
    const board = yield* Board
    for (status = 400; status < 600; status++) {
      for (code of ["claim_not_held", "claim_lost", "task_claimed"]) {
        const error = yield* Effect.flip(board.renew(held))
        expect({ code: error.code, reason: error.reason, status: error.status }).toEqual({ code, reason: "claim proof refused", status })
      }
    }
  }).pipe(Effect.provide(layer)))
})

test("local proof refusals keep the claim_not_held reason and no status", async () => {
  for (const state of ["ready", "claimed"] as const) {
    for (const labels of [{}, { "ab.claim": "2.nonce" }]) {
      let calls = 0
      const layer = over(Board, () => {
        calls++
        return Response.json({
          message: {
            id: claimId, channel: "main", text: "claim", re: null, labels, by: { actor: "owner" },
            createdAt: "2026-12-07T00:00:00Z",
            task: { state, owner: "owner", by: "owner", needs: [], epoch: 1, claim: null, result: null, reason: null },
          },
          replies: [],
        })
      }, { token: "check" })
      await Effect.runPromise(Effect.gen(function*() {
        const board = yield* Board
        for (const operation of ["complete", "fail"] as const) {
          const error = yield* Effect.flip(board[operation](claimId, "result"))
          expect({ operation: error.operation, code: error.code, reason: error.reason, status: error.status }).toEqual({
            operation, code: "claim_not_held", reason: `#${claimId} is ${state}, not claimed by an Agent Board runner`, status: undefined,
          })
        }
      }).pipe(Effect.provide(layer)))
      expect(calls).toBe(2)
    }
  }
})
