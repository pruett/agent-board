/**
 * What the owner sees as "needs you": an owner-bound question on a real board reaches the palette's
 * rows, and a failed board read shows as an error, in the map and the palette, never as "nothing
 * needs you".
 */
import { expect, test } from "bun:test"
import { Effect, Option, Result } from "effect"
import { Claims, Read, Talk } from "@agent-board/protocol"
import { render, type Snapshot } from "@agent-board/host-rex/map"
import { afterRead, needsYouRows, reasonOf, toOwnerAsks } from "../packages/cli/src/commands/map.ts"
import { startBoard } from "./support/protocol-board.ts"

const plain = (lines: ReadonlyArray<string>) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "")
const empty: Snapshot = { hqContributors: [], projects: [] }

test("an owner-bound question from a lead's ask appears in needs-you's rows", async () => {
  const tb = await startBoard(["a"])
  try {
    function runAs<A, E, R>(role: "owner" | "orchestrator" | "lead", effect: Effect.Effect<A, E, R>, task?: string): Promise<A> {
      const layer = tb.as(role, { ...(role === "lead" ? { project: "a" } : {}), ...(task ? { task: task as never } : {}) })
      return Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, E>)
    }
    const root = await tb.request("owner request")
    await runAs("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
    await runAs("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: "w", projects: ["a"] })), root.id)
    const lead = await runAs("orchestrator", Talk.use((t) => t.assign({ to: "lead", project: "a", brief: "lead task" })), root.id)
    await runAs("orchestrator", Talk.use((t) => t.wait()), root.id)
    await runAs("lead", Claims.use((c) => c.next(["lead"], { projects: ["a"] })))
    const q = await runAs("lead", Talk.use((t) => t.ask("staging or prod?")), lead.id)
    const held = await runAs("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
    expect(Option.getOrThrow(held).task.id).toBe(q.id)
    await runAs("orchestrator", Talk.use((t) => t.ask("staging or prod, for a?")), q.id)

    const asks = toOwnerAsks(await runAs("owner", Read.use((r) => r.questions())))
    const rows = needsYouRows({ ...empty, ...afterRead(Result.succeed(asks), []) }, new Date())
    expect(rows.map((r) => r.id)).toEqual([`q:${q.id}`, "map"])
    expect(rows[0]!.title).toContain(`#${q.id} 📁 a`)
    expect(rows[0]!.subtitle).toBe("staging or prod, for a?")
    expect(rows.at(-1)!.title).toBe("Open the HQ map")
  } finally {
    tb.close()
  }
})

test("a board read error renders as an error line in the map, never 'nothing needs you'", () => {
  const read = afterRead(Result.fail("connect ECONNREFUSED 127.0.0.1:8788"), [])
  const text = plain(render({ ...empty, ...read }, { width: 100, frame: 0, now: new Date(0) }))
  expect(text).toContain("⚠ the board could not be read: connect ECONNREFUSED 127.0.0.1:8788")
  expect(text).not.toContain("nothing needs you")
  // With nothing wrong, it does say so.
  expect(plain(render(empty, { width: 100, frame: 0, now: new Date(0) }))).toContain("📥 nothing needs you")
})

test("a failed read keeps the last questions it had, with the error over them", () => {
  const last = [{ task: "412", project: "a", question: "staging or prod?", at: new Date(0) }]
  const read = afterRead(Result.fail("timed out"), last)
  expect(read).toEqual({ questions: last, questionsError: "timed out" })
  const text = plain(render({ ...empty, ...read }, { width: 100, frame: 0, now: new Date(60_000) }))
  expect(text.indexOf("⚠ the board could not be read: timed out")).toBeLessThan(text.indexOf("📥 needs you (1)"))
  expect(text).toContain("#412 📁 a")
})

test("needs-you's rows: a read error is the first row, and the map row never says nothing needs you", () => {
  const rows = needsYouRows({ ...empty, ...afterRead(Result.fail("401 unauthorized"), []) }, new Date(0))
  expect(rows).toEqual([
    { id: "error", title: "⚠ The board could not be read: questions for you may be missing", subtitle: "401 unauthorized" },
    { id: "map", title: "Open the HQ map", icon: "terminal" },
  ])
  expect(needsYouRows(empty, new Date(0))).toEqual([{ id: "map", title: "Nothing needs you · open the HQ map", icon: "terminal" }])
})

test("reasonOf: a board error's reason, else the message, on one line", () => {
  expect(reasonOf({ reason: "board unreachable\nmore" })).toBe("board unreachable")
  expect(reasonOf(new Error("boom"))).toBe("boom")
})
