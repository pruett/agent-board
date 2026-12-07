/**
 * How Board turns each way a VB call can go wrong into a BoardError: VB's own refusal keeps its
 * code and status, a refusal in some other body keeps only the status, a call that never got an
 * answer has neither, and an answer of the wrong shape says so.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Board, type BoardError, TaskId } from "@agent-board/protocol"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"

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
