import { describe, expect, test } from "bun:test"
import { Effect, Exit, Option } from "effect"
import { checkRoute, fromLabels, type Message, receiver, toLabels } from "@board/messages"

const read = (labels: Record<string, string>) => Effect.runSync(fromLabels(labels))
const readExit = (labels: Record<string, string>) => Effect.runSyncExit(fromLabels(labels))
const route = (sender: Parameters<typeof checkRoute>[0], message: Message) => Effect.runSyncExit(checkRoute(sender, message))

describe("labels", () => {
  test("each kind reads back from the labels it writes", () => {
    const messages: Array<Message> = [
      { msg: "owner", intent: "goal" },
      { msg: "owner", intent: "change", project: "fleet2" },
      { msg: "goal", goal: "fleet2" },
      { msg: "ask", ask: "lead-fleet2" },
      { msg: "ask", ask: "orchestrator" },
      { msg: "report", goal: "fleet2", outcome: "failed" },
      { msg: "task", role: "implementer", type: "fix", risk: "high" },
      { msg: "task", role: "researcher" },
    ]
    for (const message of messages) expect(read(toLabels(message))).toEqual(Option.some(message))
  })

  test("labels other kinds use are ignored", () => {
    expect(read({ msg: "task", role: "reviewer", "board.task": "ready", kind: "x" })).toEqual(
      Option.some({ msg: "task", role: "reviewer" }),
    )
  })

  test("no msg label is a message no rule covers yet", () => {
    expect(read({ role: "implementer" })).toEqual(Option.none())
  })

  test("a known kind with bad fields fails", () => {
    for (const labels of [
      { msg: "task", role: "designer" },
      { msg: "goal", goal: "Fleet 2" },
      { msg: "ask", ask: "worker-7" },
      { msg: "owner" },
      { msg: "gossip" },
    ]) expect(Exit.isFailure(readExit(labels))).toBe(true)
  })
})

describe("receivers", () => {
  test("each kind reaches the level it is for", () => {
    expect(receiver({ msg: "owner", intent: "goal" }, "hq")).toEqual({ level: "orchestrator" })
    expect(receiver({ msg: "owner", intent: "goal", project: "fleet2" }, "hq")).toEqual({ level: "orchestrator" })
    expect(receiver({ msg: "owner", intent: "question" }, "fleet2")).toEqual({ level: "lead", project: "fleet2" })
    expect(receiver({ msg: "goal", goal: "fleet2" }, "hq")).toEqual({ level: "lead", project: "fleet2" })
    expect(receiver({ msg: "ask", ask: "lead-fleet2" }, "hq")).toEqual({ level: "orchestrator" })
    expect(receiver({ msg: "ask", ask: "orchestrator" }, "hq")).toEqual({ level: "owner" })
    expect(receiver({ msg: "report", goal: "fleet2", outcome: "completed" }, "hq")).toEqual({ level: "orchestrator" })
    expect(receiver({ msg: "task", role: "reviewer" }, "fleet2")).toEqual({ level: "worker", project: "fleet2", role: "reviewer" })
  })
})

describe("routes", () => {
  test("each level sends what it may", () => {
    expect(Exit.isSuccess(route({ level: "owner" }, { msg: "owner", intent: "question" }))).toBe(true)
    expect(Exit.isSuccess(route({ level: "orchestrator" }, { msg: "goal", goal: "fleet2" }))).toBe(true)
    expect(Exit.isSuccess(route({ level: "orchestrator" }, { msg: "ask", ask: "orchestrator" }))).toBe(true)
    expect(Exit.isSuccess(route({ level: "lead", project: "fleet2" }, { msg: "ask", ask: "lead-fleet2" }))).toBe(true)
    expect(Exit.isSuccess(route({ level: "lead", project: "fleet2" }, { msg: "report", goal: "fleet2", outcome: "completed" }))).toBe(true)
    expect(Exit.isSuccess(route({ level: "lead", project: "fleet2" }, { msg: "task", role: "implementer" }))).toBe(true)
  })

  test("skipping a level, or speaking for another, is refused", () => {
    // A worker asks only its lead, in the task thread: it never writes an hq ask.
    expect(Exit.isFailure(route({ level: "worker" }, { msg: "ask", ask: "orchestrator" }))).toBe(true)
    // A lead asks the orchestrator, never the owner, and only as itself.
    expect(Exit.isFailure(route({ level: "lead", project: "fleet2" }, { msg: "ask", ask: "orchestrator" }))).toBe(true)
    expect(Exit.isFailure(route({ level: "lead", project: "fleet2" }, { msg: "ask", ask: "lead-other" }))).toBe(true)
    // Only the orchestrator sets goals; a lead reports only on its own.
    expect(Exit.isFailure(route({ level: "lead", project: "fleet2" }, { msg: "goal", goal: "other" }))).toBe(true)
    expect(Exit.isFailure(route({ level: "lead", project: "fleet2" }, { msg: "report", goal: "other", outcome: "completed" }))).toBe(true)
    expect(Exit.isFailure(route({ level: "orchestrator" }, { msg: "task", role: "implementer" }))).toBe(true)
  })
})
