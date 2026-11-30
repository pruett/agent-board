import { describe, expect, test } from "bun:test"
import { Effect, Exit, Option } from "effect"
import { checkRoute, fromLabels, type Labeled, receiver, toLabels } from "@board/messages"

const read = (labels: Record<string, string>) => Effect.runSync(fromLabels(labels))
const readExit = (labels: Record<string, string>) => Effect.runSyncExit(fromLabels(labels))
const route = (sender: Parameters<typeof checkRoute>[0], message: Labeled) => Effect.runSyncExit(checkRoute(sender, message))

describe("labels", () => {
  test("each kind reads back from the labels it writes", () => {
    const messages: Array<Labeled> = [
      { intent: "goal" },
      { intent: "project", project: "sup-5296" },
      { intent: "goal", project: "fleet2", due: "2026-12-04" },
      { intent: "change", project: "fleet2" },
      { msg: "ask", ask: "lead-fleet2" },
      { msg: "ask", ask: "orchestrator" },
      { msg: "report", project: "fleet2", outcome: "failed" },
      { msg: "task", role: "implementer", type: "fix", risk: "high" },
      { msg: "task", role: "researcher" },
      { msg: "rule", scope: "org" },
      { msg: "rule", scope: "fleet2" },
    ]
    for (const message of messages) expect(read(toLabels(message))).toEqual(Option.some(message))
  })

  test("labels other kinds use are ignored", () => {
    expect(read({ msg: "task", role: "reviewer", "board.task": "ready", kind: "x" })).toEqual(
      Option.some({ msg: "task", role: "reviewer" }),
    )
  })

  test("msg wins over intent: an agent's message keeps its kind", () => {
    expect(read({ msg: "task", role: "implementer", intent: "goal" })).toEqual(Option.some({ msg: "task", role: "implementer" }))
  })

  test("no msg or intent label is a message no rule covers yet", () => {
    expect(read({ role: "implementer" })).toEqual(Option.none())
  })

  test("a known kind with bad fields fails", () => {
    for (const labels of [
      { msg: "task", role: "designer" },
      { msg: "goal", goal: "fleet2" },
      { msg: "owner", intent: "goal" },
      { intent: "gossip" },
      { intent: "goal", project: "Fleet 2" },
      { intent: "goal", due: "Dec 4" },
      { msg: "report", goal: "fleet2", outcome: "completed" },
      { msg: "ask", ask: "worker-7" },
      { msg: "gossip" },
      { msg: "rule" },
      { msg: "rule", scope: "Fleet 2" },
    ]) expect(Exit.isFailure(readExit(labels))).toBe(true)
  })
})

describe("receivers", () => {
  test("each kind reaches the level it is for", () => {
    // The owner's request goes to the orchestrator in hq, to the lead in a project channel; the hand-off goes to the lead.
    expect(receiver({ intent: "project" }, "hq", "owner")).toEqual({ level: "orchestrator" })
    expect(receiver({ intent: "goal", project: "fleet2" }, "hq", "owner")).toEqual({ level: "orchestrator" })
    expect(receiver({ intent: "question" }, "fleet2", "owner")).toEqual({ level: "lead", project: "fleet2" })
    expect(receiver({ intent: "goal", project: "fleet2", due: "2026-12-04" }, "hq", "orchestrator")).toEqual({ level: "lead", project: "fleet2" })
    expect(receiver({ msg: "ask", ask: "lead-fleet2" }, "hq", "lead")).toEqual({ level: "orchestrator" })
    expect(receiver({ msg: "ask", ask: "orchestrator" }, "hq", "orchestrator")).toEqual({ level: "owner" })
    expect(receiver({ msg: "report", project: "fleet2", outcome: "completed" }, "hq", "lead")).toEqual({ level: "orchestrator" })
    expect(receiver({ msg: "task", role: "reviewer" }, "fleet2", "lead")).toEqual({ level: "worker", project: "fleet2", role: "reviewer" })
    // A rule is read at launch by every agent in its scope: all of them for org, one project's otherwise.
    expect(receiver({ msg: "rule", scope: "org" }, "hq", "orchestrator")).toEqual({ level: "everyone" })
    expect(receiver({ msg: "rule", scope: "fleet2" }, "hq", "orchestrator")).toEqual({ level: "everyone", project: "fleet2" })
  })
})

describe("routes", () => {
  test("each level sends what it may", () => {
    expect(Exit.isSuccess(route({ level: "owner" }, { intent: "question" }))).toBe(true)
    expect(Exit.isSuccess(route({ level: "orchestrator" }, { intent: "project", project: "fleet2" }))).toBe(true)
    expect(Exit.isSuccess(route({ level: "orchestrator" }, { msg: "ask", ask: "orchestrator" }))).toBe(true)
    expect(Exit.isSuccess(route({ level: "lead", project: "fleet2" }, { msg: "ask", ask: "lead-fleet2" }))).toBe(true)
    expect(Exit.isSuccess(route({ level: "lead", project: "fleet2" }, { msg: "report", project: "fleet2", outcome: "completed" }))).toBe(true)
    expect(Exit.isSuccess(route({ level: "lead", project: "fleet2" }, { msg: "task", role: "implementer" }))).toBe(true)
    expect(Exit.isSuccess(route({ level: "orchestrator" }, { msg: "rule", scope: "org" }))).toBe(true)
    expect(Exit.isSuccess(route({ level: "orchestrator" }, { msg: "rule", scope: "fleet2" }))).toBe(true)
  })

  test("skipping a level, or speaking for another, is refused", () => {
    // A worker asks only its lead, in the task thread: it never writes an hq ask.
    expect(Exit.isFailure(route({ level: "worker" }, { msg: "ask", ask: "orchestrator" }))).toBe(true)
    // A lead asks the orchestrator, never the owner, and only as itself.
    expect(Exit.isFailure(route({ level: "lead", project: "fleet2" }, { msg: "ask", ask: "orchestrator" }))).toBe(true)
    expect(Exit.isFailure(route({ level: "lead", project: "fleet2" }, { msg: "ask", ask: "lead-other" }))).toBe(true)
    // Only the owner and the orchestrator make requests; a hand-off names its project; a lead reports only on its own.
    expect(Exit.isFailure(route({ level: "lead", project: "fleet2" }, { intent: "goal", project: "other" }))).toBe(true)
    expect(Exit.isFailure(route({ level: "worker" }, { intent: "change", project: "fleet2" }))).toBe(true)
    expect(Exit.isFailure(route({ level: "orchestrator" }, { intent: "goal" }))).toBe(true)
    expect(Exit.isFailure(route({ level: "lead", project: "fleet2" }, { msg: "report", project: "other", outcome: "completed" }))).toBe(true)
    expect(Exit.isFailure(route({ level: "orchestrator" }, { msg: "task", role: "implementer" }))).toBe(true)
    // Only the orchestrator posts the owner's rules, the owner included: the owner says it, the orchestrator writes it down.
    for (const sender of [{ level: "owner" as const }, { level: "lead" as const, project: "fleet2" }, { level: "worker" as const }]) {
      expect(Exit.isFailure(route(sender, { msg: "rule", scope: "fleet2" }))).toBe(true)
    }
  })
})
