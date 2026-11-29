import { describe, expect, test } from "bun:test"
import { Effect, Exit, Stream } from "effect"
import { BoardError } from "@board/agent"
import { make, type Run } from "@board/owner"

const task = (id: string, text: string, last: null | { kind: string; handle: string } = null, replies = last ? 1 : 0) => ({
  message: { id, text, labels: { msg: "ask", ask: "orchestrator", "board.task": "ready" }, createdAt: "2026-11-28T00:00:00.000Z" },
  replies,
  last: last === null ? null : { author: last },
})

/** A fake `vb`: records each command; `tasks` answers with the next page, `wait` returns at once. */
const fakeVb = (pages: Array<Array<ReturnType<typeof task>>>) => {
  const calls: Array<ReadonlyArray<string>> = []
  let page = 0
  const run: Run = (args) =>
    Effect.sync(() => {
      calls.push(args)
      if (args[0] === "tasks") return { tasks: pages[Math.min(page++, pages.length - 1)], cursor: String(100 + page) }
      if (args[0] === "wait") return { event: { cursor: "200" } }
      return { message: { id: "900" } }
    })
  return { calls, owner: make({ run, owner: "pruett", waitSeconds: 1 }) }
}

describe("Owner", () => {
  test("posts to the orchestrator in hq, or to a lead by @mention in its channel", () => {
    const { calls, owner } = fakeVb([])
    expect(Effect.runSync(owner.post("start a docs project"))).toBe("900")
    Effect.runSync(owner.post("how is it going?", "fleet2"))
    expect(calls).toEqual([["post", "hq", "start a docs project"], ["post", "fleet2", "@pruett/lead-fleet2 how is it going?"]])
    expect(Exit.isFailure(Effect.runSyncExit(owner.post("x", "Fleet 2")))).toBe(true)
  })

  test("the inbox is the open asks to the orchestrator; the owner's reply moves one to waiting on the orchestrator", () => {
    const { calls, owner } = fakeVb([[
      task("1", "Deploy now? rec: yes"),
      task("2", "Fridays? rec: no", { kind: "person", handle: "pruett" }),
      task("3", "Region? rec: iad", { kind: "agent", handle: "pruett/orchestrator" }, 2),
    ]])
    const items = Effect.runSync(owner.inbox)
    expect(items.map((i) => [i.id, i.from, i.waitingOn])).toEqual([["1", "orchestrator", "owner"], ["2", "orchestrator", "orchestrator"], ["3", "orchestrator", "owner"]])
    expect(calls[0]).toEqual(["tasks", "hq", "--label", "msg=ask", "--label", "ask=orchestrator", "--limit", "200"])
  })

  test("answer replies in the item's thread", () => {
    const { calls, owner } = fakeVb([])
    expect(Effect.runSync(owner.answer("853", "no"))).toBe("900")
    expect(calls).toEqual([["reply", "853", "no"]])
  })

  test("follow sends the inbox, then only what changed", () => {
    const { calls, owner } = fakeVb([
      [task("1", "a"), task("2", "b")],
      [task("1", "a"), task("2", "b")], // an event that changed nothing a client shows
      [task("2", "b", { kind: "person", handle: "pruett" }), task("3", "c")], // 1 closed, 2 answered, 3 new
    ])
    const updates = Effect.runSync(Stream.runCollect(owner.follow.pipe(Stream.take(5))))
    expect(updates.map((u) => (u.type === "open" ? `open ${u.item.id} ${u.item.waitingOn}` : `closed ${u.id}`))).toEqual([
      "open 1 owner",
      "open 2 owner",
      "open 2 orchestrator",
      "open 3 owner",
      "closed 1",
    ])
    // Each wait starts after the last page's cursor, so no event between them is missed.
    expect(calls.filter((c) => c[0] === "wait").map((c) => c[c.indexOf("--after") + 1])).toEqual(["101", "102"])
  })

  test("a board failure is an error", () => {
    const owner = make({ run: () => Effect.fail(new BoardError({ command: "tasks", reason: "unauthorized", message: "no" })), owner: "pruett", waitSeconds: 1 })
    expect(Exit.isFailure(Effect.runSyncExit(owner.inbox))).toBe(true)
  })
})
