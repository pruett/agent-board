/**
 * The one human gate and phase routing (docs/design/phases.md, "The one human gate"): the release
 * request made from the PRD, `ask --approval`, `approve` (owner only, --agent edits the PRD), one build
 * task per Tasks row honoring `after`, build → verify → review on done, a builder's ask and a second
 * failure starting a plan `change`, and `strict` on and off.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Exit, Layer, Option } from "effect"
import {
  agentFor,
  Approval,
  ApprovalLive,
  Board,
  buildOrder,
  Caller,
  Claims,
  docSection,
  Entries,
  EntriesLive,
  openDecisions,
  parseTasks,
  prOf,
  projectPhases,
  prsText,
  Read,
  type PlanRoutes,
  planSummary,
  prdGate,
  planText,
  type Role,
  rowPhases,
  setRowAgent,
  phaseDocs,
  Talk,
  TalkLive,
  type TaskId,
  MessageId,
  OwnerApprovalLive,
  TakeIn,
  TakeInLive,
} from "@agent-board/protocol"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"
import { sessionOf, World } from "./support/cli-world.ts"

const PRD = `# PRD: CSV export

## Source *

LIN-7

## Goal *

Add a CSV export to the reports page.

## Decisions *

- Delimiter: comma or semicolon? Default: comma (non-blocking)
- Decided: UTF-8 only.
- Retention of exports; default 7 days; blocking

## Tasks *

| id | what | files | after | agent |
|----|------|-------|-------|-------|
| T1 | Export endpoint | backend/export.ts | - | |
| T2 | Export button | web/button.tsx, web/page.tsx | T1 | |
| T3 | Docs | docs/export.md | T1, T2 | codex |

## Log
`

const plan: PlanRoutes = {
  routes: { build: { web: "devin-cloud", backend: "claude" }, verify: "claude", review: "codex" },
  order: ["plan", "build", "verify", "review", "learn"],
}

describe("plan summary: from the PRD", () => {
  test("Tasks rows: id, what, files, after, agent; the area from the file's folder when a build route names it", () => {
    const { rows, problems } = parseTasks(PRD, plan.routes)
    expect(problems).toEqual([])
    expect(rows.map((r) => r.id)).toEqual(["T1", "T2", "T3"])
    expect(rows[1]).toEqual({ id: "T2", what: "Export button", files: ["web/button.tsx", "web/page.tsx"], after: ["T1"], area: "web" })
    expect(rows[2]!.after).toEqual(["T1", "T2"])
    expect(rows[2]!.agent).toBe("codex")
    expect(parseTasks("## Tasks\n\n| id | what | files | after | agent |\n|-|-|-|-|-|\n| T1 | do it | web:src/a.ts | - | claude |\n").rows[0]).toMatchObject({ id: "T1", area: "web", agent: "claude" })
    expect(parseTasks("## Tasks\n\n| id | what | files | after | agent | repo |\n|-|-|-|-|-|-|\n| T9 | x | a.ts | | | backend |\n").rows[0]!.area)
      .toBe("backend")
  })

  test("precedence: the row's agent > the route (build.<repo>, verify, review) > open", () => {
    const [t1, t2, t3] = parseTasks(PRD, plan.routes).rows
    expect(agentFor(t1!, "build", plan.routes)).toBe("claude")
    expect(agentFor(t2!, "build", plan.routes)).toBe("devin-cloud")
    expect(agentFor(t3!, "build", plan.routes)).toBe("codex")
    expect(agentFor(t3!, "review", plan.routes)).toBe("codex")
    expect(agentFor(t2!, "verify", plan.routes)).toBe("claude")
    // docs/ has no build route: open.
    expect(agentFor({ ...t3!, agent: undefined } as never, "build", plan.routes)).toBeUndefined()
    expect(agentFor(t1!, "verify", {})).toBeUndefined()
  })

  test("per-row phases follow [pipeline], from build through review; the project's review and learn close the project", () => {
    expect(rowPhases(plan.order)).toEqual(["build", "verify", "review"])
    expect(rowPhases(["plan", "build", "review", "learn"])).toEqual(["build", "review"])
    expect(projectPhases(plan.order)).toEqual(["review", "learn"])
    expect(projectPhases(["plan", "build", "verify", "review"])).toEqual(["review"])
    expect(projectPhases(["plan", "build"])).toEqual([])
  })

  test("a phase result's PR link and head commit", () => {
    const sha = "4f1c2a9e0b7d3c6a5e8f9b0a1c2d3e4f5a6b7c8d"
    expect(prOf(`PR https://github.com/acme/web/pull/42 at ${sha}; bun test: 12 pass`)).toEqual({ pr: "https://github.com/acme/web/pull/42", head: sha })
    expect(prOf("opened https://github.com/acme/web/pull/7 (head 4f1c2a9)")).toEqual({ pr: "https://github.com/acme/web/pull/7", head: "4f1c2a9" })
    expect(prOf("approve: 1234567 tests, no PR")).toEqual({})
  })

  test("a Tasks row's base column", () => {
    const rows = parseTasks("## Tasks\n\n| id | what | files | after | agent | base |\n|-|-|-|-|-|-|\n| T1 | x | a.ts | | | origin/release |\n| T2 | y | b.ts | | | |\n").rows
    expect(rows[0]!.base).toBe("origin/release")
    expect(rows[1]!.base).toBeUndefined()
  })

  test("open decisions with defaults; decided ones left out", () => {
    expect(openDecisions(PRD)).toEqual([
      { text: "Delimiter: comma or semicolon? Default: comma (non-blocking)", default: "comma", blocking: false },
      { text: "Retention of exports; default 7 days; blocking", default: "7 days", blocking: true },
    ])
  })

  test("after: an unknown row or a circle is a problem; otherwise rows come after what they name", () => {
    const { rows } = parseTasks(PRD)
    expect(buildOrder(rows).order.map((r) => r.id)).toEqual(["T1", "T2", "T3"])
    expect(buildOrder(parseTasks("## Tasks\n\n| id | what | files | after | agent |\n|-|-|-|-|-|\n| A | x | f | B | |\n| B | y | g | A | |\n").rows).problems[0]).toContain("circle")
    expect(buildOrder(parseTasks("## Tasks\n\n| id | what | files | after | agent |\n|-|-|-|-|-|\n| A | x | f | Z | |\n").rows).problems).toEqual(["A runs after Z, which is not a row of Tasks"])
  })

  test("a row id with a '/' is refused: a request's rows are told apart by <request>/<row> (T1 fix round 2)", () => {
    const { rows, problems } = parseTasks("## Tasks\n\n| id | what | files | after | agent |\n|-|-|-|-|-|\n| 3/T1 | x | a.ts | | |\n| T2 | y | b.ts | | |\n")
    expect(rows.map((r) => r.id)).toEqual(["T2"])
    expect(problems).toEqual(["Tasks row id 3/T1 has a '/': row ids can't contain one (use T1, T2, ...)"])
    expect(planSummary("export", 1, PRD.replace("| T1 |", "| 3/T1 |"), plan).problems).toContain(
      "Tasks row id 3/T1 has a '/': row ids can't contain one (use T1, T2, ...)",
    )
  })

  test("the plan summary text: goal, open decisions, the swarm table with each phase's agent", () => {
    const r = planSummary("export", 3, PRD, plan)
    expect(r.problems).toEqual([])
    const text = planText(r)
    expect(text).toContain("Plan: export (PRD v3)")
    expect(text).toContain("Goal: Add a CSV export to the reports page.")
    expect(text).toContain("[default: 7 days] (blocking)")
    expect(text).toMatch(/T2\s+Export button\s+web\/button.tsx, web\/page.tsx\s+devin-cloud\s+claude\s+codex\s+T1/)
    expect(text).toContain("Approve: agent-board approve export")
    expect(planSummary("export", 0, "", plan).problems[0]).toContain("no PRD")
  })

  test("--agent edits that row's agent cell, and only that row", () => {
    const edited = setRowAgent(PRD, "T2", "grok-cloud")!
    expect(parseTasks(edited).rows.map((r) => r.agent)).toEqual([undefined, "grok-cloud", "codex"])
    const changed = edited.split("\n").filter((line, i) => line !== PRD.split("\n")[i])
    expect(changed).toEqual(["| T2 | Export button | web/button.tsx, web/page.tsx | T1 | grok-cloud |"])
    expect(setRowAgent(PRD, "T9", "x")).toBeUndefined()
  })
})

describe("the gate on the board", () => {
  const P = "export"
  let tb: TestBoard
  beforeAll(async () => { tb = await startBoard([P]) })
  afterAll(() => tb.close())

  /** Every service as a role, with Approval, and `strict` as given (true when left out). */
  const layer = (role: Role, opts: { task?: TaskId; project?: string; strict?: boolean } = {}) => {
    const caller = Caller.layer({
      role,
      machine: "mac-1",
      project: Option.fromNullishOr(opts.project),
      task: Option.fromNullishOr(opts.task),
      ...(opts.strict === undefined ? {} : { strict: opts.strict }),
    })
    const base = Layer.merge(tb.boardAs(role), caller)
    return opts.strict === undefined
      ? ApprovalLive.pipe(Layer.provideMerge(tb.as(role, opts)))
      : Layer.mergeAll(TalkLive, ApprovalLive).pipe(Layer.provideMerge(EntriesLive), Layer.provideMerge(base))
  }
  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string; strict?: boolean } = {}) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer(role, opts))) as Effect.Effect<A, E>)
  const exit = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string; strict?: boolean } = {}) =>
    Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer(role, opts)))) as Effect.Effect<Exit.Exit<A, E>>)
  const reason = (e: Exit.Exit<unknown, unknown>) => JSON.stringify(e)
  const task = (id: TaskId) => as("owner", Board.use((b) => b.task(id)))
  const claim = async (role: Role, project: string) => {
    const got = await as(role, Claims.use((c) => c.next([role], { projects: [project] })), { project })
    if (Option.isNone(got)) throw new Error(`nothing ready for the ${role}`)
    return got.value.task.id
  }

  let planTask: TaskId
  let thread: TaskId
  const build: Record<string, TaskId> = {}

  test("the plan saves the PRD and asks once with --approval: the owner sees the project awaiting approval in inbox", async () => {
    await as("owner", Entries.use((e) => e.makeProject(P)))
    const request = await tb.request("add a CSV export")
    thread = request.id
    const orch = await as("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
    planTask = Option.getOrThrow(orch).task.id
    await as("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: "CSV export", projects: [P] })), { task: planTask })
    const prd = await as("orchestrator", Entries.use((e) => e.doc({ project: P })))
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P }, PRD, prd.version, "first draft")))
    // Approval before the PRD is approved builds nothing.
    expect(await as("owner", Board.use((b) => b.listTasks(`p/${P}/work`, { state: "all" })))).toEqual([])

    const ref = await as("orchestrator", Talk.use((t) => t.ask("Approve the CSV export plan?", { approval: true })), { task: planTask })
    expect(ref.channel).toBe("main")
    const root = await as("owner", Board.use((b) => b.thread(thread)))
    const asked = root.replies.find((r) => r.labels["ab.approval"] === P)!
    expect(asked.text).toContain(`approval for ${P}:`)
    expect(asked.labels["ab.owner-call"]).toBe("true")
    expect(root.root.labels["ab.approval"]).toBe(P)
    expect((await as("owner", Approval.use((a) => a.pending())))).toEqual([{ project: P, thread, ask: planTask }])
    const inbox = await as("owner", Read.use((r) => r.inbox()))
    expect(inbox.map((t) => t.id)).toContain(planTask)
    // Only the plan asks the owner for approval: a lead asks the orchestrator.
    expect((await as("orchestrator", Approval.use((a) => a.pending())))).toEqual([])
  })

  test("approve is the owner's alone: an agent is refused, strict or not", async () => {
    for (const role of ["orchestrator", "lead", "implementer"] as const) {
      const refused = await exit(role, Approval.use((a) => a.approve(P, plan)), { project: P })
      expect(Exit.isFailure(refused)).toBe(true)
      expect(reason(refused)).toContain("only the owner approves")
      const loose = await exit(role, Approval.use((a) => a.approve(P, plan)), { project: P, strict: false })
      expect(reason(loose)).toContain("only the owner approves")
    }
    const unknownRow = await exit("owner", Approval.use((a) => a.approve(P, plan, [{ row: "T9", agent: "x" }])))
    expect(reason(unknownRow)).toContain("no row T9")
  })

  test("approve --agent edits the row in a new PRD version, labels the project, starts one build task per row after its after, and answers the ask", async () => {
    const before = await as("owner", Entries.use((e) => e.doc({ project: P })))
    const done = await as("owner", Approval.use((a) => a.approve(P, plan, [{ row: "T2", agent: "grok-cloud" }])))
    expect(done.version).toBe(before.version + 1)
    const after = await as("owner", Entries.use((e) => e.doc({ project: P })))
    expect(parseTasks(after.text).rows.find((r) => r.id === "T2")!.agent).toBe("grok-cloud")
    expect(done.tasks.map((t) => [t.row, t.agent])).toEqual([["T1", "claude"], ["T2", "grok-cloud"], ["T3", "codex"]])
    for (const t of done.tasks) build[t.row] = t.id

    const t1 = await task(build.T1!)
    expect(t1.channel).toBe(`p/${P}/work`)
    expect(t1.text).toBe("T1 | Export endpoint | backend/export.ts | - | claude")
    expect(t1.labels).toMatchObject({
      "ab.for": "implementer",
      "ab.phase": "build",
      "ab.agent": "claude",
      "ab.row": "T1",
      "ab.next": "verify:claude review:codex",
      "ab.prd": String(done.version),
      "ab.project": P,
    })
    expect(t1.state).toBe("ready")
    const t2 = await task(build.T2!)
    expect(t2.needs).toEqual([build.T1!])
    expect(t2.state).toBe("waiting")
    expect([...(await task(build.T3!)).needs].sort()).toEqual([build.T1!, build.T2!].sort())

    // The owner's reply names the ask; the take-in watch lets the plan task go.
    expect(done.answered).toEqual([planTask])
    const root = await as("owner", Board.use((b) => b.thread(thread)))
    expect(root.replies.at(-1)!.labels["ab.answers"]).toBe(planTask)
    expect(root.root.labels["ab.approval"]).toBeUndefined()
    await tb.takeIn(thread)
    expect((await task(planTask)).state).not.toBe("blocked")
    expect(await as("owner", Approval.use((a) => a.pending()))).toEqual([])

    const again = await exit("owner", Approval.use((a) => a.approve(P, plan)))
    expect(reason(again)).toContain("approved already")
  })

  test("a build task done makes its verify task, and verify done its review task, each with phase and agent", async () => {
    const id = await claim("implementer", P)
    expect(id).toBe(build.T1!)
    await as("implementer", Talk.use((t) => t.done("PR #12 opened; bun test passes")), { project: P, task: id })
    const verifyId = await claim("reviewer", P)
    const verify = await task(verifyId)
    expect(verify.labels).toMatchObject({
      "ab.for": "reviewer",
      "ab.phase": "verify",
      "ab.agent": "claude",
      "ab.row": "T1",
      "ab.next": "review:codex",
      "ab.parent": id,
    })
    expect(verify.text).toBe(`T1 | Export endpoint | backend/export.ts | - | claude\n\nbuild #${id} done: PR #12 opened; bun test passes`)
    // T2 waited on T1's build; it is ready now.
    expect((await task(build.T2!)).state).toBe("ready")

    await as("reviewer", Talk.use((t) => t.done("verified: acceptance met")), { project: P, task: verifyId })
    const reviewId = await claim("reviewer", P)
    const review = await task(reviewId)
    expect(review.labels).toMatchObject({ "ab.phase": "review", "ab.agent": "codex", "ab.row": "T1", "ab.parent": verifyId })
    expect(review.labels["ab.next"]).toBeUndefined()
    await as("reviewer", Talk.use((t) => t.done("approve")), { project: P, task: reviewId })
    const all = await as("owner", Board.use((b) => b.listTasks(`p/${P}/work`, { state: "all", labels: { "ab.row": "T1" } })))
    expect(all).toHaveLength(3)
  })

  test("a builder's ask starts a plan task with intent change in the project; its answer wakes the builder", async () => {
    const id = await claim("implementer", P)
    expect(id).toBe(build.T2!)
    const ref = await as("implementer", Talk.use((t) => t.ask("Should the button live in the toolbar? I'd put it there.")), { project: P, task: id })
    expect(ref.channel).toBe(`p/${P}`)
    const plan = await task(ref.id)
    expect(plan.labels).toMatchObject({
      "ab.for": "orchestrator",
      "ab.kind": "ask",
      "ab.phase": "plan",
      "ab.intent": "change",
      "ab.about": id,
      "ab.row": "T2",
      "ab.project": P,
    })
    expect(plan.text).toContain("toolbar")
    expect((await task(id)).state).toBe("blocked")
    await as("orchestrator", Talk.use((t) => t.answer(ref.id, "Toolbar; the PRD says so now (v3).")))
    expect((await task(id)).state).toBe("ready")
    expect(await claim("implementer", P)).toBe(id)
  })

  test("a build task failing once runs again; failing twice starts a plan change about it", async () => {
    const id = build.T2!
    await as("implementer", Talk.use((t) => t.fail("tests flake")), { project: P, task: id })
    expect((await task(id)).state).toBe("ready")
    expect((await task(id)).labels["ab.failures"]).toBe("1")
    const again = await claim("implementer", P)
    expect(again).toBe(id)
    await as("implementer", Talk.use((t) => t.fail("the API has no CSV route")), { project: P, task: id })
    const failed = await task(id)
    expect(failed.state).toBe("failed")
    const plans = await as("owner", Board.use((b) => b.listTasks(`p/${P}`, { state: "open", labels: { "ab.about": id, "ab.kind": "failed" } })))
    expect(plans).toHaveLength(1)
    expect(plans[0]!.labels).toMatchObject({ "ab.for": "orchestrator", "ab.phase": "plan", "ab.intent": "change" })
    expect(plans[0]!.text).toContain("failed 2 times: the API has no CSV route")
    // The plan updates the PRD and answers: the task opens again.
    await as("orchestrator", Talk.use((t) => t.answer(plans[0]!.id, "Added T1b for the route; retry after it.")))
    expect((await task(id)).state).toBe("ready")
  })

  test("strict on refuses a verb the role may not use; strict off allows it, except rules update", async () => {
    const strict = await exit("lead", Talk.use((t) => t.request("a lead files a request")), { project: P, strict: true })
    expect(reason(strict)).toContain("only the owner and the orchestrator request")
    const loose = await exit("lead", Talk.use((t) => t.request("a lead files a request")), { project: P, strict: false })
    expect(Exit.isSuccess(loose)).toBe(true)
    const setting = await exit("implementer", Entries.use((e) => e.set({ project: P }, "repo", "x")), { project: P, strict: true })
    expect(Exit.isFailure(setting)).toBe(true)
    expect(Exit.isSuccess(await exit("implementer", Entries.use((e) => e.set({ project: P }, "repo", "x")), { project: P, strict: false }))).toBe(true)
    const rules = await as("owner", Entries.use((e) => e.doc("org")))
    for (const role of ["orchestrator", "lead"] as const) {
      const refused = await exit(role, Entries.use((e) => e.docUpdate("org", "## Rules\n", rules.version, "x")), { strict: false })
      expect(reason(refused)).toContain("only the owner rewrites the org rules doc")
    }
    expect(Exit.isSuccess(await exit("owner", Entries.use((e) => e.docUpdate("org", "## Rules\n\n- one\n", rules.version, "x"))))).toBe(true)
  })
})

describe("review per PR, then the project: send-backs, the project's review, learn", () => {
  const P = "closing"
  const PRD = `## Source *\n\nLIN-9\n\n## Goal *\n\nTwo slices.\n\n## Decisions *\n\n- none\n\n## Tasks *\n\n| id | what | files | after | agent | base |
|----|------|-------|-------|-------|------|
| T1 | one | backend/a.ts | - | | origin/release |
| T2 | two | backend/b.ts | - | | |\n\n## Log\n`
  const closingPlan: PlanRoutes = { routes: { build: "claude", verify: "claude", review: "codex" }, order: ["plan", "build", "verify", "review", "learn"] }
  const SHA = "4f1c2a9e0b7d3c6a5e8f9b0a1c2d3e4f5a6b7c8d"
  let tb: TestBoard
  beforeAll(async () => { tb = await startBoard([P]) })
  afterAll(() => tb.close())

  const layer = (role: Role, opts: { task?: TaskId; project?: string } = {}) => ApprovalLive.pipe(Layer.provideMerge(tb.as(role, opts)))
  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer(role, opts))) as Effect.Effect<A, E>)
  const exit = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
    Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer(role, opts)))) as Effect.Effect<Exit.Exit<A, E>>)
  const task = (id: TaskId) => as("owner", Board.use((b) => b.task(id)))
  const work = () => as("owner", Board.use((b) => b.listTasks(`p/${P}/work`, { state: "all" })))
  /** The open phase task of a row in a phase, claimed by its role, then finished with `verb`. */
  const finish = async (row: string | undefined, phase: string, verb: "done" | "fail", text: string) => {
    const t = (await work()).find((x) =>
      x.labels["ab.row"] === row && x.labels["ab.phase"] === phase && (x.state === "ready" || x.state === "claimed")
    )!
    const role = phase === "build" ? "implementer" : phase === "learn" ? "orchestrator" : "reviewer"
    if (t.state === "ready") await as(role, Board.use((b) => b.claim(t.id)), { project: P })
    await as(role, Talk.use((talk) => (verb === "done" ? talk.done(text) : talk.fail(text))), { project: P, task: t.id })
    return t.id
  }

  test("approve labels each build task with its base and the phases that close the project", async () => {
    await as("owner", Entries.use((e) => e.makeProject(P)))
    await as("owner", Entries.use((e) => e.docUpdate({ project: P }, PRD, 0, "draft")))
    const done = await as("owner", Approval.use((a) => a.approve(P, closingPlan)))
    const [t1, t2] = await Promise.all(done.tasks.map((t) => task(t.id)))
    expect(t1!.labels).toMatchObject({ "ab.base": "origin/release", "ab.close": "review:codex learn:-", "ab.next": "verify:claude review:codex" })
    expect(t2!.labels["ab.base"]).toBeUndefined()
  })

  test("build's done records the PR and head commit, carried to verify", async () => {
    const id = await finish("T1", "build", "done", `PR https://github.com/acme/api/pull/41 at ${SHA}; bun test 40 pass`)
    expect((await task(id)).labels).toMatchObject({ "ab.pr": "https://github.com/acme/api/pull/41", "ab.head": SHA })
    const verify = (await work()).find((t) => t.labels["ab.row"] === "T1" && t.labels["ab.phase"] === "verify")!
    expect(verify.labels).toMatchObject({ "ab.pr": "https://github.com/acme/api/pull/41", "ab.head": SHA, "ab.base": "origin/release" })
    const thread = await as("owner", Read.use((r) => r.thread(verify.id)))
    expect(thread).toMatchObject({ row: "T1", pr: "https://github.com/acme/api/pull/41", head: SHA, base: "origin/release" })
  })

  test("verify failing sends the row back to build, in the same branch, with its findings; review then gets verify's proof", async () => {
    const verifyId = await finish("T1", "verify", "fail", "item 2: the export is empty for a signed-out user")
    expect((await task(verifyId)).state).toBe("failed")
    const back = (await work()).find((t) => t.labels["ab.returned"] === verifyId)!
    expect(back.labels).toMatchObject({
      "ab.phase": "build",
      "ab.row": "T1",
      "ab.agent": "claude",
      "ab.next": "verify:claude review:codex",
      "ab.returns": "1",
      "ab.parent": verifyId,
      "ab.pr": "https://github.com/acme/api/pull/41",
    })
    expect(back.state).toBe("ready")
    expect((await as("owner", Read.use((r) => r.thread(back.id)))).returned).toBe("item 2: the export is empty for a signed-out user")

    await finish("T1", "build", "done", `fixed; PR https://github.com/acme/api/pull/41 at 9e9e9e9`)
    await finish("T1", "verify", "done", "proven: item 1 (shot-1.png), item 2 (shot-2.png)")
    const review = (await work()).find((t) => t.labels["ab.row"] === "T1" && t.labels["ab.phase"] === "review")!
    const thread = await as("owner", Read.use((r) => r.thread(review.id)))
    expect(thread.proof).toBe("proven: item 1 (shot-1.png), item 2 (shot-2.png)")
    expect(thread.head).toBe("9e9e9e9")
  })

  test("the project's review starts once, when the last row's review is done, even with two reviews done at once", async () => {
    await finish("T2", "build", "done", `PR https://github.com/acme/api/pull/42 at ${SHA}`)
    await finish("T2", "verify", "done", "proven")
    const reviews = (await work()).filter((t) => t.labels["ab.phase"] === "review" && t.labels["ab.row"] !== undefined)
    expect(reviews).toHaveLength(2)
    for (const r of reviews) await as("reviewer", Board.use((b) => b.claim(r.id)), { project: P })
    // Nothing is started while any row is still in review.
    expect((await work()).filter((t) => t.labels["ab.row"] === undefined)).toHaveLength(0)
    await Promise.all(reviews.map((r) => as("reviewer", Talk.use((t) => t.done("approve; merge-ready")), { project: P, task: r.id })))
    const project = (await work()).filter((t) => t.labels["ab.row"] === undefined)
    expect(project).toHaveLength(1)
    expect(project[0]!.labels).toMatchObject({ "ab.phase": "review", "ab.for": "reviewer", "ab.agent": "codex", "ab.next": "learn:-", "ab.project": P })
    // project review (the close intent) gives the same task; only the owner and the orchestrator run it.
    expect(await as("orchestrator", Approval.use((a) => a.reviewProject(P)))).toBe(project[0]!.id)
    expect(JSON.stringify(await exit("lead", Approval.use((a) => a.reviewProject(P)), { project: P }))).toContain("only the owner and the orchestrator hand a project to its review")
  })

  test("its owner call is a new thread in main; the owner's answer wakes it; its done starts learn", async () => {
    const id = (await work()).find((t) => t.labels["ab.row"] === undefined)!.id
    await as("reviewer", Board.use((b) => b.claim(id)), { project: P })
    const ref = await as("reviewer", Talk.use((t) => t.ask("Merge PRs 41 and 42, in order T1, T2?", { ownerCall: true })), { project: P, task: id })
    expect(ref.channel).toBe("main")
    expect((await task(id)).state).toBe("blocked")
    const questions = await as("owner", Read.use((r) => r.questions()))
    expect(questions.find((q) => q.task.id === id)?.question).toBe(`${P}: Merge PRs 41 and 42, in order T1, T2?`)
    await as("owner", Talk.use((t) => t.answer(ref.id, "yes, merge them")))
    await tb.takeIn(ref.id as never)
    expect((await task(id)).state).toBe("ready")
    // The take-in watch never takes an agent's thread in as a request.
    expect((await as("owner", Board.use((b) => b.thread(ref.id as never)))).root.labels["ab.for"]).toBeUndefined()

    await finish(undefined, "review", "done", "merged 41, 42; report posted")
    const learn = (await as("owner", Board.use((b) => b.listTasks(`p/${P}`, { state: "all", labels: { "ab.phase": "learn" } }))))
    expect(learn).toHaveLength(1)
    expect(learn[0]!.labels).toMatchObject({ "ab.for": "orchestrator", "ab.parent": id, "ab.project": P })
  })

  test("report: per row its latest task, PR and send-backs; the project-level tasks; the misses", async () => {
    const report = await as("owner", Read.use((r) => r.report(P)))
    expect(report.rows.map((r) => [r.row, r.phase, r.state, r.pr, r.returns])).toEqual([
      ["T1", "review", "completed", "https://github.com/acme/api/pull/41", 1],
      ["T2", "review", "completed", "https://github.com/acme/api/pull/42", 0],
    ])
    expect(report.closing.map((c) => [c.phase, c.state])).toEqual([["review", "completed"]])
    expect(report.misses.some((m) => m.includes("T1 verify failed") && m.includes("signed-out user"))).toBe(true)
    expect(report.misses.some((m) => m.includes("sent back by"))).toBe(true)
    expect(prsText(report)).toContain("T1: https://github.com/acme/api/pull/41 at 9e9e9e9")
  })
})

describe("approve holds under races, failures and malformed tables", () => {
  const prd = (tasks: string) => `## Goal *\n\nDo x.\n\n## Decisions *\n\n- none\n\n## Tasks *\n\n${tasks}\n\n## Log\n`
  const GOOD = prd(`| id | what | files | after | agent |
|----|------|-------|-------|-------|
| T1 | one | backend/a.ts | - | |
| T2 | two | web/b.tsx | T1 | |
| T3 | three | docs/c.md | T1, T2 | codex |`)
  // Every task the board makes is a POST to /tasks; after `failAfter` of them, the board answers 500.
  let failAfter = Infinity
  // When on, every request waits 0-5 ms, so concurrent approves interleave differently each run.
  let jitter = false
  let made = 0
  let tb: TestBoard
  beforeAll(async () => {
    tb = await startBoard([], {
      fetch: async (req, direct) => {
        if (req.method === "POST" && new URL(req.url).pathname.endsWith("/tasks") && ++made > failAfter) {
          return new Response(JSON.stringify({ error: { code: "internal", message: "injected" } }), { status: 500 })
        }
        if (jitter) await new Promise((r) => setTimeout(r, Math.random() * 5))
        return direct(req)
      },
    })
  })
  afterAll(() => tb.close())

  const layer = (role: Role) =>
    ApprovalLive.pipe(Layer.provideMerge(tb.as(role)))
  const exit = <A, E>(role: Role, effect: Effect.Effect<A, E, any>) =>
    Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer(role)))) as Effect.Effect<Exit.Exit<A, E>>)
  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer(role))) as Effect.Effect<A, E>)
  const setup = async (p: string, text: string) => {
    await as("owner", Entries.use((e) => e.makeProject(p)))
    await as("owner", Entries.use((e) => e.docUpdate({ project: p }, text, 0, "draft")))
  }
  const open = (p: string) => as("owner", Board.use((b) => b.listTasks(`p/${p}/work`, { state: "open" })))
  const all = (p: string) => as("owner", Board.use((b) => b.listTasks(`p/${p}/work`, { state: "all" })))
  const why = (e: Exit.Exit<unknown, unknown>) => JSON.stringify(e)

  test("approve and approve --agent at once (two PRD versions): one lands, the other creates nothing", async () => {
    for (let i = 0; i < 8; i++) {
      const p = `versions-${i}`
      await setup(p, GOOD)
      jitter = true
      const [plainApprove, withAgent] = await Promise.all([
        exit("owner", Approval.use((x) => x.approve(p, plan))),
        exit("owner", Approval.use((x) => x.approve(p, plan, [{ row: "T2", agent: "grok" }]))),
      ])
      jitter = false
      expect([Exit.isSuccess(plainApprove), Exit.isSuccess(withAgent)].sort()).toEqual([false, true])
      expect(why(Exit.isFailure(plainApprove) ? plainApprove : withAgent)).toContain(`another approve of ${p} is running now`)
      const won = (Exit.isSuccess(plainApprove) ? plainApprove : withAgent) as Exit.Success<{ version: number; tasks: ReadonlyArray<{ id: TaskId }> }, unknown>
      // The --agent write happens inside the claim: the PRD has a v2 only when --agent won.
      const doc = await as("owner", Entries.use((e) => e.doc({ project: p })))
      expect(doc.version).toBe(Exit.isSuccess(withAgent) ? 2 : 1)
      expect(won.value.version).toBe(doc.version)
      const live = (await all(p)).filter((t) => t.state !== "canceled")
      expect(live.map((t) => t.labels["ab.row"]).sort()).toEqual(["T1", "T2", "T3"])
      expect(live.map((t) => t.id).sort()).toEqual(won.value.tasks.map((t) => t.id).sort())
      for (const t of live) {
        expect(t.labels["ab.prd"]).toBe(String(doc.version))
        expect(t.labels["ab.for"]).toBe("implementer")
      }
      expect(live.find((t) => t.labels["ab.row"] === "T2")!.labels["ab.agent"]).toBe(Exit.isSuccess(withAgent) ? "grok" : "devin-cloud")
    }
  })

  test("two approves at once: one lands, the other is refused; one build task per row", async () => {
    await setup("race", GOOD)
    const [a, b] = await Promise.all([
      exit("owner", Approval.use((x) => x.approve("race", plan))),
      exit("owner", Approval.use((x) => x.approve("race", plan))),
    ])
    expect([Exit.isSuccess(a), Exit.isSuccess(b)].sort()).toEqual([false, true])
    expect(why(Exit.isFailure(a) ? a : b)).toContain("another approve of race is running now")
    expect((await all("race")).map((t) => t.labels["ab.row"]).sort()).toEqual(["T1", "T2", "T3"])
  })

  test("a failure midway leaves the project unapproved; approve again makes only the missing rows", async () => {
    await setup("partial", GOOD)
    made = 0
    failAfter = 1
    const first = await exit("owner", Approval.use((x) => x.approve("partial", plan)))
    failAfter = Infinity
    expect(Exit.isFailure(first)).toBe(true)
    expect((await all("partial")).map((t) => t.labels["ab.row"])).toEqual(["T1"])
    const again = await as("owner", Approval.use((x) => x.approve("partial", plan)))
    expect(again.tasks.map((t) => t.row)).toEqual(["T1", "T2", "T3"])
    const tasks = await open("partial")
    expect(tasks.map((t) => t.labels["ab.row"]).sort()).toEqual(["T1", "T2", "T3"])
    expect(tasks.find((t) => t.labels["ab.row"] === "T1")!.id).toBe(again.tasks[0]!.id)
    for (const t of tasks) expect(t.labels["ab.for"]).toBe("implementer")
    expect(tasks.find((t) => t.labels["ab.row"] === "T2")!.needs).toEqual([again.tasks[0]!.id])
    expect(why(await exit("owner", Approval.use((x) => x.approve("partial", plan))))).toContain("approved already")
  })

  test("a refused approve --agent writes no PRD version", async () => {
    await setup("dup", prd("| id | what | files | after | agent |\n|-|-|-|-|-|\n| T1 | a | a.ts | - | |\n| T1 | b | b.ts | - | |"))
    const r = await exit("owner", Approval.use((x) => x.approve("dup", plan, [{ row: "T1", agent: "claude" }])))
    expect(why(r)).toContain("two rows T1")
    expect((await as("owner", Entries.use((e) => e.doc({ project: "dup" })))).version).toBe(1)
  })

  test("malformed Tasks tables are refused and make no task; columns are found by name", async () => {
    const refused: Record<string, [string, string]> = {
      emptyId: ["| id | what | files | after | agent |\n|-|-|-|-|-|\n| T1 | a | a.ts | - | |\n|  | b | b.ts | T1 | |", "a Tasks row has no id"],
      noHeader: ["| T1 | a | a.ts | - | |\n| T2 | b | b.ts | T1 | |", "needs a header row"],
      noIdColumn: ["| name | what | files |\n|-|-|-|\n| T1 | a | a.ts |", "needs a header row"],
      missingFiles: ["| id | what |\n|-|-|\n| T1 | a |", "header has no files column"],
      unknownAfter: ["| id | what | files | after | agent |\n|-|-|-|-|-|\n| T1 | a | a.ts | T9 | |", "T1 runs after T9"],
      cycle: ["| id | what | files | after | agent |\n|-|-|-|-|-|\n| T1 | a | a.ts | T2 | |\n| T2 | b | b.ts | T1 | |", "circle"],
    }
    for (const [name, [table, reason]] of Object.entries(refused)) {
      const p = `m-${name.toLowerCase()}`
      await setup(p, prd(table))
      expect(why(await exit("owner", Approval.use((x) => x.approve(p, plan))))).toContain(reason)
      expect(await all(p)).toEqual([])
    }
    const reordered = prd("| what | id | files | after | agent |\n|-|-|-|-|-|\n| a | T1 | a.ts | - | |\n| b | T2 | b.ts | T1 | claude |")
    expect(parseTasks(reordered).rows).toEqual([
      { id: "T1", what: "a", files: ["a.ts"], after: [] },
      { id: "T2", what: "b", files: ["b.ts"], after: ["T1"], agent: "claude" },
    ])
    expect(parseTasks(setRowAgent(reordered, "T1", "codex")!).rows[0]!.agent).toBe("codex")
  })
})

describe("the gate: the CLI", () => {
  const w = new World("approve", { roles: "orchestrator,lead,implementer", projects: ["csv"] })
  beforeAll(async () => { await w.setup() })
  afterAll(() => w.close())

  test("plan show prints the request from the PRD; approve is refused in an agent's session and works for the owner with --agent", async () => {
    const file = join(w.dir, "prd.md")
    writeFileSync(file, PRD)
    await w.ok(["prd", "update", "--project", "csv", "--reason", "draft", "--file", file, "--version", "0"])
    const shown = await w.ok(["plan", "show", "csv"])
    expect(shown).toContain("Plan: csv (PRD v1)")
    expect(shown).toContain("Add a CSV export to the reports page.")
    // The built-in routes: build.backend claude, build.web devin-cloud, verify claude, review codex.
    expect(shown).toMatch(/T1\s+Export endpoint\s+backend\/export.ts\s+claude\s+claude\s+codex/)
    const asJson = JSON.parse(await w.ok(["plan", "show", "csv", "--json"]))
    expect(asJson.swarm[1]).toMatchObject({ task: "T2", agents: { build: "devin-cloud", verify: "claude", review: "codex" } })

    // report --request: one request's tasks only (none here: no request was approved in csv).
    const scoped = await w.ok(["report", "--project", "csv", "--request", "999"])
    expect(scoped).toContain("Report: request #999 in csv")
    expect(scoped).toContain("No approved tasks.")

    const agent = await w.ab(["approve", "csv"], sessionOf(w, "lead", "csv"))
    expect(agent.code).toBe(1)
    expect(agent.stderr).toContain("only the owner approves")

    const approved = await w.ok(["approve", "csv", "--agent", "T2=grok-cloud"])
    expect(approved).toContain("approved csv at PRD v2")
    expect(approved).toContain("build T2 #")
    expect(approved).toContain("→ grok-cloud")
    const prd = JSON.parse(await w.ok(["prd", "show", "--project", "csv", "--json"]))
    expect(docSection(prd.text, "Tasks")).toContain("| T2 | Export button | web/button.tsx, web/page.tsx | T1 | grok-cloud |")
    const bad = await w.ab(["approve", "csv", "--agent", "T2"])
    expect(bad.code).toBe(2)
  })
})

describe("the gate per request: each request's PRD approved on its own (A2)", () => {
  const P = "multi"
  const prd = (goal: string) => `## Goal *\n\n${goal}\n\n## Decisions *\n\n- none\n\n## Tasks *\n\n| id | what | files | after | agent |\n|----|------|-------|-------|-------|\n| T1 | ${goal} | backend/a.ts | - | |\n\n## Log\n`
  let tb: TestBoard
  beforeAll(async () => { tb = await startBoard([P]) })
  afterAll(() => tb.close())

  const layer = (role: Role, opts: { task?: TaskId; project?: string } = {}) => ApprovalLive.pipe(Layer.provideMerge(tb.as(role, opts)))
  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer(role, opts))) as Effect.Effect<A, E>)
  const exit = <A, E>(role: Role, effect: Effect.Effect<A, E, any>) =>
    Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer(role)))) as Effect.Effect<Exit.Exit<A, E>>)
  const rootLabels = (id: TaskId) => as("owner", Board.use((b) => b.thread(id))).then((t) => t.root.labels)

  /** A request in P, triaged, its PRD saved under its own key, asking the owner for approval. */
  const planned = async (goal: string) => {
    const request = await tb.request(goal)
    const orch = Option.getOrThrow(await as("orchestrator", Claims.use((c) => c.next(["orchestrator"]))))
    const planTask = orch.task.id
    await as("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: goal, projects: [P] })), { task: planTask })
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P, request: request.id }, prd(goal), 0, "draft")))
    await as("orchestrator", Talk.use((t) => t.ask(`Approve ${goal}?`, { approval: true })), { task: planTask })
    return { request: request.id, planTask }
  }

  test("approving request B after request A starts B's build tasks; A's stay, and neither touches the project's approval", async () => {
    await as("owner", Entries.use((e) => e.makeProject(P)))
    const a = await planned("Export A")
    const b = await planned("Export B")

    const doneA = await as("owner", Approval.use((x) => x.approve(P, plan, [], a.request)))
    expect(doneA).toMatchObject({ project: P, request: a.request, version: 1, answered: [a.planTask] })
    expect((await rootLabels(a.request))[`ab.approved.${P}`]).toBe("1")
    // B's ask still waits: approving A answered only A's thread.
    expect((await as("owner", Approval.use((x) => x.pending()))).map((p) => p.ask)).toEqual([b.planTask])

    const doneB = await as("owner", Approval.use((x) => x.approve(P, plan, [], b.request)))
    expect(doneB).toMatchObject({ project: P, request: b.request, version: 1, answered: [b.planTask] })
    expect(doneB.tasks).toHaveLength(1)
    const tB = await as("owner", Board.use((t) => t.task(doneB.tasks[0]!.id)))
    expect(tB.text).toContain("Export B")
    expect(tB.labels).toMatchObject({ "ab.phase": "build", "ab.row": "T1", "ab.request": b.request, "ab.project": P })
    // A's build task is still open: B's approve withdrew nothing of A's.
    const tA = await as("owner", Board.use((t) => t.task(doneA.tasks[0]!.id)))
    expect(tA.state).toBe("ready")
    expect(tA.labels["ab.request"]).toBe(a.request)

    // Each request is approved once; the project's own PRD is untouched and unapproved.
    expect(JSON.stringify(await exit("owner", Approval.use((x) => x.approve(P, plan, [], b.request)))))
      .toContain(`request #${b.request} in ${P} is approved already`)
    const org = await as("owner", Entries.use((e) => e.show("org")))
    const noteId = org.flatMap((e) => (e.kind === "note" && e.text.startsWith(`Project ${P} exists`) ? [e.id as TaskId] : []))[0]!
    expect((await rootLabels(noteId))["ab.approved"]).toBeUndefined()
    expect(await as("owner", Entries.use((e) => e.doc({ project: P })))).toMatchObject({ version: 0 })
  })

  test("plan show for a request reads its own PRD and names --request in the approve line", async () => {
    const request = await tb.request("Export C")
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P, request: request.id }, prd("Export C"), 0, "draft")))
    const summary = await as("owner", Approval.use((x) => x.summary(P, plan, request.id)))
    expect(summary).toMatchObject({ project: P, request: request.id, version: 1, goal: "Export C" })
    const text = planText(summary)
    expect(text).toContain(`Plan: ${P}, request #${request.id} (PRD v1)`)
    expect(text).toContain(`Approve: agent-board approve ${P} --request ${request.id}`)
  })
})

describe("requests in one project stay apart: rows, asks, approvals, prompts and notices (T1 fix round)", () => {
  const P = "duo"
  const Q = "duo-beta"
  const R = "trio"
  const S = "quad"
  const prd = (goal: string) => `## Goal *\n\n${goal}\n\n## Decisions *\n\n- none\n\n## Tasks *\n\n| id | what | files | after | agent |\n|----|------|-------|-------|-------|\n| T1 | ${goal} | backend/a.ts | - | |\n\n## Log\n`
  let tb: TestBoard
  beforeAll(async () => { tb = await startBoard([P, Q, R, S]) })
  afterAll(() => tb.close())

  type Opts = { task?: TaskId; project?: string }
  const layer = (role: Role, opts: Opts = {}) => ApprovalLive.pipe(Layer.provideMerge(tb.as(role, opts)))
  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: Opts = {}) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer(role, opts))) as Effect.Effect<A, E>)
  const exit = <A, E>(role: Role, effect: Effect.Effect<A, E, any>) =>
    Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer(role)))) as Effect.Effect<Exit.Exit<A, E>>)
  const thread = (id: TaskId) => as("owner", Board.use((b) => b.thread(id)))
  const work = (project: string) => as("owner", Board.use((b) => b.listTasks(`p/${project}/work`, { state: "all" })))

  /**
   * A request triaged into `projects`, its plan asking the owner for approval from `asks` (one ask per
   * project). With `own`, each project holds the request's own PRD; without, the project's PRD is the plan.
   */
  const planned = async (goal: string, projects: ReadonlyArray<string>, own: boolean) => {
    const request = await tb.request(goal)
    const planTask = Option.getOrThrow(await as("orchestrator", Claims.use((c) => c.next(["orchestrator"])))).task.id
    await as("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: goal, projects: [...projects] })), { task: planTask })
    for (const project of projects) {
      if (own) await as("orchestrator", Entries.use((e) => e.docUpdate({ project, request: request.id }, prd(goal), 0, "draft")))
    }
    return { request: request.id, planTask }
  }
  const askApproval = (planTask: TaskId, project: string, question: string) =>
    as("orchestrator", Talk.use((t) => t.ask(question, { approval: true })), { task: planTask, project })

  test("approving the project's PRD answers only its own ask; a request's ask keeps waiting and names --request", async () => {
    for (const p of [P, Q, R, S]) await as("owner", Entries.use((e) => e.makeProject(p)))
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P }, prd("Project plan"), 0, "draft")))
    const x = await planned("Project plan", [P], false)
    await askApproval(x.planTask, P, "Approve the project plan?")
    const r = await planned("Request plan", [P], true)
    await askApproval(r.planTask, P, "Approve the request plan?")

    const askOf = async (root: TaskId) => (await thread(root)).replies.find((m) => m.labels["ab.approval"] === P)!
    const xAsk = await askOf(x.request)
    expect(xAsk.text).toContain(`agent-board plan approve ${P}\``)
    expect(xAsk.labels["ab.request"]).toBeUndefined()
    const rAsk = await askOf(r.request)
    expect(rAsk.text).toContain(`approval for ${P}, request #${r.request}`)
    expect(rAsk.text).toContain(`agent-board plan show ${P} --request ${r.request}`)
    expect(rAsk.text).toContain(`agent-board plan approve ${P} --request ${r.request}`)
    expect(rAsk.labels["ab.request"]).toBe(r.request)
    expect(await as("owner", Approval.use((a) => a.pending()))).toEqual([
      { project: P, thread: x.request, ask: x.planTask },
      { project: P, thread: r.request, ask: r.planTask, request: r.request },
    ])

    const project = await as("owner", Approval.use((a) => a.approve(P, plan)))
    expect(project.answered).toEqual([x.planTask])
    expect((await thread(r.request)).replies.some((m) => m.text.startsWith(`approved ${P} `))).toBe(false)
    expect((await thread(r.request)).root.labels["ab.approval"]).toBe(P)
    expect((await thread(x.request)).root.labels["ab.approval"]).toBeUndefined()
    expect(await as("owner", Approval.use((a) => a.pending()))).toEqual([{ project: P, thread: r.request, ask: r.planTask, request: r.request }])

    const own = await as("owner", Approval.use((a) => a.approve(P, plan, [], r.request)))
    expect(own.answered).toEqual([r.planTask])
    expect(await as("owner", Approval.use((a) => a.pending()))).toEqual([])
  })

  test("a plan task that asked about the project PRD, was answered and asks again about its request's PRD waits on the second ask only", async () => {
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: S }, prd("Quad project plan"), 0, "draft")))
    const r = await planned("Quad request", [S], false)
    // No prd:<request> yet: the first ask is about the project's PRD.
    const first = await askApproval(r.planTask, S, "Approve the quad plan?")
    expect(await as("owner", Approval.use((a) => a.pending()))).toEqual([{ project: S, thread: r.request, ask: r.planTask }])
    await as("owner", Talk.use((t) => t.answer(first.id, "Please put this request in its own PRD instead.")))
    await tb.takeIn(first.id as never)
    await as("orchestrator", Board.use((b) => b.claim(r.planTask)), { project: S })
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: S, request: r.request }, prd("Quad request"), 0, "own PRD")))
    await askApproval(r.planTask, S, "Approve the request's own plan?")

    const waiting = [{ project: S, thread: r.request, ask: r.planTask, request: r.request }]
    expect(await as("owner", Approval.use((a) => a.pending()))).toEqual(waiting)
    // Approving the project's PRD answers nobody: the task waits on its request's PRD now.
    const project = await as("owner", Approval.use((a) => a.approve(S, plan)))
    expect(project.answered).toEqual([])
    expect((await thread(r.request)).root.labels["ab.approval"]).toBe(S)
    expect(await as("owner", Approval.use((a) => a.pending()))).toEqual(waiting)
    const own = await as("owner", Approval.use((a) => a.approve(S, plan, [], r.request)))
    expect(own.answered).toEqual([r.planTask])
    expect(await as("owner", Approval.use((a) => a.pending()))).toEqual([])
  })

  test("one request triaged into two projects is approved in each; a second approve in one is refused", async () => {
    const s = await planned("Shared plan", [P, Q], true)
    await askApproval(s.planTask, P, "Approve it in duo?")
    const alpha = await as("owner", Approval.use((a) => a.approve(P, plan, [], s.request)))
    expect(alpha).toMatchObject({ project: P, request: s.request, version: 1, answered: [s.planTask] })
    const beta = await as("owner", Approval.use((a) => a.approve(Q, plan, [], s.request)))
    expect(beta).toMatchObject({ project: Q, request: s.request, version: 1 })
    expect(beta.tasks).toHaveLength(1)
    // One label per project on the request's root: both approvals persist.
    expect((await thread(s.request)).root.labels).toMatchObject({ [`ab.approved.${P}`]: "1", [`ab.approved.${Q}`]: "1" })
    expect((await thread(s.request)).root.labels["ab.approved"]).toBeUndefined()
    expect(JSON.stringify(await exit("owner", Approval.use((a) => a.approve(Q, plan, [], s.request)))))
      .toContain(`request #${s.request} in ${Q} is approved already (PRD v1)`)
  })

  test("phase prompts read the task's request PRD; a PRD change tells only the tasks working from it", async () => {
    const a = await planned("Prompt A", [R], true)
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: R }, prd("Project R plan"), 0, "draft")))
    expect((await as("implementer", phaseDocs(Option.some(R), a.request))).prd?.text).toContain("Prompt A")
    expect((await as("implementer", phaseDocs(Option.some(R)))).prd?.text).toContain("Project R plan")

    const forA = (await as("owner", Approval.use((x) => x.approve(R, plan, [], a.request)))).tasks[0]!.id
    const forProject = (await as("owner", Approval.use((x) => x.approve(R, plan)))).tasks[0]!.id
    for (const id of [forA, forProject]) await as("implementer", Board.use((b) => b.claim(id)), { project: R })
    // The runner fills the prompt from the thread's request.
    expect((await as("owner", Read.use((r) => r.thread(forA)))).request).toBe(a.request)

    const toA = await as("orchestrator", Entries.use((e) => e.docUpdate({ project: R, request: a.request }, `${prd("Prompt A")}\nmore`, 1, "A narrowed")))
    expect(toA.notified).toEqual([forA])
    const toProject = await as("orchestrator", Entries.use((e) => e.docUpdate({ project: R }, `${prd("Project R plan")}\nmore`, 1, "R narrowed")))
    expect(toProject.notified).toEqual([forProject])
    for (const id of [forA, forProject]) await as("implementer", Board.use((b) => b.cancel(id, "done with this test")))
  })
})

describe("a closing review per request: each request's rows close on their own; the project PRD's apart (T1 fix round 2)", () => {
  const prd = (goal: string) => `## Goal *\n\n${goal}\n\n## Decisions *\n\n- none\n\n## Tasks *\n\n| id | what | files | after | agent |\n|----|------|-------|-------|-------|\n| T1 | ${goal} | backend/a.ts | - | |\n\n## Log\n`
  const projects = ["pair", "pair-rev", "pair-mix"]
  let tb: TestBoard
  beforeAll(async () => { tb = await startBoard(projects) })
  afterAll(() => tb.close())

  const layer = (role: Role, opts: { task?: TaskId; project?: string } = {}) => ApprovalLive.pipe(Layer.provideMerge(tb.as(role, opts)))
  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer(role, opts))) as Effect.Effect<A, E>)
  const work = (P: string) => as("owner", Board.use((b) => b.listTasks(`p/${P}/work`, { state: "all" })))
  /** Claim and finish the open task of `phase` for the request (the project PRD's, with none), its row's or the closing one. */
  const finish = async (P: string, request: TaskId | undefined, phase: string, text: string, closing = false) => {
    const t = (await work(P)).find((x) =>
      x.labels["ab.request"] === request && x.labels["ab.phase"] === phase && (x.labels["ab.row"] === undefined) === closing &&
      (x.state === "ready" || x.state === "claimed")
    )!
    const role = phase === "build" ? "implementer" : "reviewer"
    if (t.state === "ready") await as(role, Board.use((b) => b.claim(t.id)), { project: P })
    await as(role, Talk.use((talk) => talk.done(text)), { project: P, task: t.id })
    return t
  }
  const finishRow = async (P: string, request: TaskId | undefined, pr: number) => {
    await finish(P, request, "build", `PR https://github.com/acme/api/pull/${pr} at 4f1c2a9e0b7d3c6a5e8f9b0a1c2d3e4f5a6b7c${pr}`)
    await finish(P, request, "verify", "proven")
    return finish(P, request, "review", "approve")
  }
  const closingReviews = async (P: string) => (await work(P)).filter((t) => t.labels["ab.row"] === undefined && t.labels["ab.phase"] === "review")
  const approveRequest = async (P: string, goal: string) => {
    const request = await tb.request(goal)
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P, request: request.id }, prd(goal), 0, "draft")))
    await as("owner", Approval.use((x) => x.approve(P, plan, [], request.id)))
    return request.id
  }

  test("B's rows done while A's build is open start B's closing review only; A's done start A's", async () => {
    const P = projects[0]!
    await as("owner", Entries.use((e) => e.makeProject(P)))
    const a = await approveRequest(P, "Pair A")
    const b = await approveRequest(P, "Pair B")

    const review = await finishRow(P, b, 7)
    expect(review.labels).toMatchObject({ "ab.request": b, "ab.row": "T1" })
    const [ofB, ...none] = await closingReviews(P)
    expect(none).toEqual([])
    expect(ofB!.labels).toMatchObject({ "ab.request": b, "ab.phase": "review", "ab.project": P })
    expect(ofB!.text).toContain(`review of request #${b} in ${P}`)
    expect(ofB!.text).toContain("close the request (not the project)")
    const buildA = (await work(P)).find((t) => t.labels["ab.request"] === a && t.labels["ab.phase"] === "build")!
    expect(buildA.state).toBe("ready")

    // The report keeps the two T1 rows apart; B's closing review lists only B's PR.
    const report = await as("owner", Read.use((r) => r.report(P)))
    expect(report.rows.map((r) => [r.request, r.row, r.phase, r.state]).sort()).toEqual(
      [[a, "T1", "build", "ready"], [b, "T1", "review", "completed"]].sort(),
    )
    expect(prsText(report, b)).toBe(`#${b} T1: https://github.com/acme/api/pull/7 at 4f1c2a9e0b7d3c6a5e8f9b0a1c2d3e4f5a6b7c7 (task #${review.id}, review completed)`)
    expect(prsText(report, a)).toContain(`#${a} T1: no PR recorded`)
    expect(prsText(report)).toBe("No task of this project has a PR recorded.")

    await finishRow(P, a, 8)
    const all = await closingReviews(P)
    expect(all.map((t) => t.labels["ab.request"]).sort()).toEqual([a, b].sort())
  })

  for (const [name, P] of [["A then B", projects[0]!], ["B then A", projects[1]!]] as const) {
    test(`${name}: the first request finishes through its closing review, then the second is approved and gets its own`, async () => {
      if (P === projects[1]) await as("owner", Entries.use((e) => e.makeProject(P)))
      const first = await approveRequest(P, `${name} first`)
      await finishRow(P, first, 11)
      const [one] = (await closingReviews(P)).filter((t) => t.labels["ab.request"] === first)
      expect(one!.state).toBe("ready")
      await finish(P, first, "review", "merged #11; request closed", true)

      const second = await approveRequest(P, `${name} second`)
      const buildSecond = (await work(P)).find((t) => t.labels["ab.request"] === second && t.labels["ab.phase"] === "build")!
      expect(buildSecond.state).toBe("ready")
      // The first's closing review is done; the second has none until its rows are reviewed.
      expect((await closingReviews(P)).filter((t) => t.labels["ab.request"] === second)).toEqual([])
      await finishRow(P, second, 12)
      const [two] = (await closingReviews(P)).filter((t) => t.labels["ab.request"] === second)
      expect(two!.state).toBe("ready")
      expect(two!.id).not.toBe(one!.id)
      expect(two!.text).toContain(`review of request #${second} in ${P}`)
    })
  }

  test("the project PRD's rows ignore a request's rows: each closes with its own review, the project's as before", async () => {
    const P = projects[2]!
    await as("owner", Entries.use((e) => e.makeProject(P)))
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P }, prd("Project plan"), 0, "draft")))
    await as("owner", Approval.use((x) => x.approve(P, plan)))
    const r = await approveRequest(P, "Mixed request")

    // The request's T1 done first: its closing review, not the project's (whose T1 build is open).
    await finishRow(P, r, 21)
    expect((await closingReviews(P)).map((t) => t.labels["ab.request"])).toEqual([r])

    await finishRow(P, undefined, 22)
    const project = (await closingReviews(P)).filter((t) => t.labels["ab.request"] === undefined)
    expect(project).toHaveLength(1)
    expect(project[0]!.text).toBe(
      `review of ${P}: every task's review is done. Ask the owner once to merge all its PRs, merge them in order, and close the project.`,
    )
    const report = await as("owner", Read.use((x) => x.report(P)))
    expect(prsText(report)).toContain("T1: https://github.com/acme/api/pull/22")
    expect(prsText(report)).not.toContain("pull/21")
    expect(prsText(report, r)).not.toContain("pull/22")
    // `project review` run again finds the project's own review, not the request's.
    expect(await as("orchestrator", Approval.use((x) => x.reviewProject(P)))).toBe(project[0]!.id)
  })
})

describe("a request's report, a later ordinary ask, the project review's guard and a long project name (T1 fix round 3)", () => {
  const prd = (goal: string) => `## Goal *\n\n${goal}\n\n## Decisions *\n\n- none\n\n## Tasks *\n\n| id | what | files | after | agent |\n|----|------|-------|-------|-------|\n| T1 | ${goal} | backend/a.ts | - | |\n\n## Log\n`
  const SCOPE = "scope-report"
  const ASKS = "asks-later"
  const ONLY = "request-only"
  const LONG = "p".repeat(53)
  const FITS = "q".repeat(52)
  let tb: TestBoard
  beforeAll(async () => { tb = await startBoard([SCOPE, ASKS, ONLY, LONG, FITS]) })
  afterAll(() => tb.close())

  type Opts = { task?: TaskId; project?: string }
  const layer = (role: Role, opts: Opts = {}) => ApprovalLive.pipe(Layer.provideMerge(tb.as(role, opts)))
  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: Opts = {}) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer(role, opts))) as Effect.Effect<A, E>)
  const exit = <A, E>(role: Role, effect: Effect.Effect<A, E, any>) =>
    Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer(role)))) as Effect.Effect<Exit.Exit<A, E>>)
  const work = (P: string) => as("owner", Board.use((b) => b.listTasks(`p/${P}/work`, { state: "all" })))
  const approveRequest = async (P: string, goal: string) => {
    const request = await tb.request(goal)
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P, request: request.id }, prd(goal), 0, "draft")))
    await as("owner", Approval.use((x) => x.approve(P, plan, [], request.id)))
    return request.id
  }
  const open = async (P: string, request: TaskId | undefined, phase: string) =>
    (await work(P)).find((t) => t.labels["ab.request"] === request && t.labels["ab.phase"] === phase && (t.state === "ready" || t.state === "claimed"))!

  // First: the orchestrator's next claim is this test's request, the oldest.
  test("an answered approval ask followed by an ordinary ask is not pending, and plan approve doesn't answer it", async () => {
    const P = ASKS
    await as("owner", Entries.use((e) => e.makeProject(P)))
    const request = await tb.request("Later ask")
    const planTask = Option.getOrThrow(await as("orchestrator", Claims.use((c) => c.next(["orchestrator"])))).task.id
    await as("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: "Later ask", projects: [P] })), { task: planTask })
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P, request: request.id }, prd("Later ask"), 0, "draft")))
    const first = await as("orchestrator", Talk.use((t) => t.ask("Approve it?", { approval: true })), { task: planTask, project: P })
    expect(await as("owner", Approval.use((a) => a.pending()))).toEqual([{ project: P, thread: request.id, ask: planTask, request: request.id }])

    await as("owner", Talk.use((t) => t.answer(first.id, "Need to clarify first.")))
    await tb.takeIn(first.id as never)
    await as("orchestrator", Board.use((b) => b.claim(planTask)), { project: P })
    await as("orchestrator", Talk.use((t) => t.ask("Should this request delete data or preserve it?")), { task: planTask, project: P })
    const latest = (await as("owner", Board.use((b) => b.thread(request.id)))).replies.findLast((m) => m.labels["ab.kind"] === "ask")!
    expect(latest.labels["ab.approval"]).toBeUndefined()

    expect(await as("owner", Approval.use((a) => a.pending()))).toEqual([])
    const approved = await as("owner", Approval.use((a) => a.approve(P, plan, [], request.id)))
    expect(approved.answered).toEqual([])
    expect((await as("owner", Board.use((b) => b.task(planTask)))).state).toBe("blocked")
  })

  test("report --request: only that request's rows and misses; without it, the whole project as before", async () => {
    const P = SCOPE
    await as("owner", Entries.use((e) => e.makeProject(P)))
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P }, prd("Project plan"), 0, "draft")))
    await as("owner", Approval.use((x) => x.approve(P, plan)))
    const a = await approveRequest(P, "Scope A")
    const b = await approveRequest(P, "Scope B")
    // B's build fails: a miss of B's only.
    const buildB = await open(P, b, "build")
    await as("implementer", Board.use((x) => x.claim(buildB.id)), { project: P })
    await as("implementer", Talk.use((t) => t.fail("the export crashes")), { project: P, task: buildB.id })

    const whole = await as("owner", Read.use((r) => r.report(P)))
    expect(whole.request).toBeUndefined()
    expect(whole.rows.map((r) => r.request ?? "project").sort()).toEqual([a, b, "project"].sort())
    const ofBuildB = (m: string) => m.startsWith(`#${buildB.id} T1 build failed`)
    expect(whole.misses.some(ofBuildB)).toBe(true)

    const ofA = await as("owner", Read.use((r) => r.report(P, a)))
    expect(ofA.request).toBe(a)
    expect(ofA.rows.map((r) => [r.request, r.row])).toEqual([[a, "T1"]])
    expect(ofA.misses).toEqual([])
    const ofB = await as("owner", Read.use((r) => r.report(P, b)))
    expect(ofB.rows.map((r) => r.request)).toEqual([b])
    expect(ofB.misses.some(ofBuildB)).toBe(true)
  })

  test("project review counts only the project PRD's rows: a project with only a request's rows is refused", async () => {
    const P = ONLY
    await as("owner", Entries.use((e) => e.makeProject(P)))
    await approveRequest(P, "Only a request")
    const refused = JSON.stringify(await exit("orchestrator", Approval.use((x) => x.reviewProject(P))))
    expect(refused).toContain(`${P} has no approved tasks`)
    expect((await work(P)).filter((t) => t.labels["ab.row"] === undefined && t.labels["ab.phase"] === "review")).toEqual([])
  })

  test("a request in a project whose ab.approved.<project> is over 64 characters is refused before any build task", async () => {
    for (const P of [LONG, FITS]) await as("owner", Entries.use((e) => e.makeProject(P)))
    const request = await tb.request("Long name")
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: LONG, request: request.id }, prd("Long name"), 0, "draft")))
    const refused = JSON.stringify(await exit("owner", Approval.use((x) => x.approve(LONG, plan, [], request.id))))
    expect(refused).toContain(`ab.approved.${LONG} is over Board's 64-character label key`)
    expect(refused).toContain("a project name of at most 52 characters fits")
    expect(await work(LONG)).toEqual([])
    // 52 characters fit: approved, labelled.
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: FITS, request: request.id }, prd("Long name"), 0, "draft")))
    const done = await as("owner", Approval.use((x) => x.approve(FITS, plan, [], request.id)))
    expect(done.tasks).toHaveLength(1)
    expect((await as("owner", Board.use((b) => b.thread(request.id)))).root.labels[`ab.approved.${FITS}`]).toBe("1")
  })
})

describe("the owner's plain replies approve (PRD A1, D1): the take-in watch approves for the owner", () => {
  const P = "replies"
  const prd = (goal: string) => `## Goal *\n\n${goal}\n\n## Decisions *\n\n- none\n\n## Tasks *\n\n| id | what | files | after | agent |\n|----|------|-------|-------|-------|\n| T1 | ${goal} | backend/a.ts | - | |\n\n## Log\n`
  let tb: TestBoard
  beforeAll(async () => {
    tb = await startBoard([P])
    await as("owner", Entries.use((e) => e.makeProject(P)))
  })
  afterAll(() => tb.close())

  const layer = (role: Role, opts: { task?: TaskId; project?: string } = {}) => ApprovalLive.pipe(Layer.provideMerge(tb.as(role, opts)))
  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer(role, opts))) as Effect.Effect<A, E>)
  /** The take-in watch on one thread, as the orchestrator's runner runs it: with this machine's routes, so it may approve. */
  const takeIn = (thread: TaskId, routes: boolean = true) =>
    Effect.runPromise(
      TakeIn.use((i) => i.thread(MessageId.make(thread))).pipe(
        Effect.provide(
          TakeInLive.pipe(
            Layer.provide(routes ? OwnerApprovalLive(Effect.succeed(plan)) : Layer.empty),
            Layer.provide(tb.as("orchestrator")),
          ),
        ),
      ),
    )
  /** The owner replies in the request's thread, as the web app or Rex writes: no `ab.from`. */
  const ownerReplies = (thread: TaskId, text: string) =>
    Effect.runPromise(Board.use((b) => b.reply(MessageId.make(thread), text)).pipe(Effect.provide(tb.web)))
  const buildTasks = (request: TaskId) =>
    as("owner", Board.use((b) => b.listTasks(`p/${P}/work`, { state: "all" }))).then((ts) => ts.filter((t) => t.labels["ab.request"] === request))
  const stateOf = (id: TaskId) => as("owner", Board.use((b) => b.task(id))).then((t) => t.state)
  const thread = (id: TaskId) => as("owner", Board.use((b) => b.thread(MessageId.make(id))))

  /** The woken plan task, claimed and closed, so the next test's claim gets its own request. */
  const finish = async (planTask: TaskId) => {
    const got = Option.getOrThrow(await as("orchestrator", Claims.use((c) => c.next(["orchestrator"]))))
    expect(got.task.id).toBe(planTask)
    await as("orchestrator", Talk.use((t) => t.done("ok")), { task: planTask })
  }

  /** A request in P, triaged, its PRD saved under its own key, asking the owner for approval. */
  const planned = async (goal: string) => {
    const request = await tb.request(goal)
    const orch = Option.getOrThrow(await as("orchestrator", Claims.use((c) => c.next(["orchestrator"]))))
    const planTask = orch.task.id
    expect(planTask).toBe(request.id)
    await as("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: goal, projects: [P] })), { task: planTask })
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P, request: request.id }, prd(goal), 0, "draft")))
    await as("orchestrator", Talk.use((t) => t.ask(`Approve ${goal}?`, { approval: true })), { task: planTask })
    expect(await stateOf(planTask)).toBe("blocked")
    return { request: request.id, planTask }
  }

  test("the approval ask says a plain reply approves", async () => {
    const { request } = await planned("Export ask text")
    const asked = (await thread(request)).replies.find((r) => r.labels["ab.approval"] === P)!
    expect(asked.text).toContain("reply `approve` here, or approve with `agent-board plan approve")
  })

  test("the owner's inbox reply \"Approve.\" approves the request's plan: build tasks, a line saying so, the plan task woken", async () => {
    const { request, planTask } = await planned("Export by reply")
    await ownerReplies(request, "Approve.")
    await takeIn(request)

    const tasks = await buildTasks(request)
    expect(tasks.map((t) => [t.labels["ab.row"], t.labels["ab.phase"]])).toEqual([["T1", "build"]])
    const after = await thread(request)
    expect(after.root.labels[`ab.approved.${P}`]).toBe("1")
    const said = after.replies.find((r) => r.text.startsWith("✅"))!
    expect(said.text).toContain(`approved request #${request} in ${P} at PRD v1 on the owner's reply`)
    expect(said.labels["ab.from"]).toBe("orchestrator")
    // Approve answered the ask, as plan approve does; the watch's next pass lets the plan task go.
    expect(after.replies.some((r) => r.labels["ab.answers"] === planTask && r.text.startsWith("approved "))).toBe(true)
    await takeIn(request)
    expect(await stateOf(planTask)).not.toBe("blocked")
    expect((await as("owner", Approval.use((a) => a.pending()))).filter((p) => p.thread === request)).toEqual([])
    // The word itself was never passed to the plan as an answer.
    const answers = (await as("owner", Board.use((b) => b.thread(MessageId.make(planTask))))).replies.filter((r) => r.text.startsWith("answer: Approve"))
    expect(answers).toEqual([])
    await finish(planTask)
  })

  test("\"yes but use B\" approves nothing: it is the plan's answer, as today", async () => {
    const { request, planTask } = await planned("Export with a but")
    await ownerReplies(request, "yes but use B")
    await takeIn(request)
    expect(await buildTasks(request)).toEqual([])
    expect((await thread(request)).root.labels[`ab.approved.${P}`]).toBeUndefined()
    expect(await stateOf(planTask)).not.toBe("blocked")
    // The plan task is the thread's own: the reply is already in its thread, and nothing says approved.
    expect((await thread(request)).replies.some((r) => r.text.startsWith("✅"))).toBe(false)
    await finish(planTask)
  })

  test("a relayed \"approve\" (agent-board relay) approves as the owner's own reply would", async () => {
    const { request, planTask } = await planned("Export by relay")
    await as("orchestrator", Talk.use((t) => t.relay(planTask, "approve")))
    await takeIn(request)
    expect((await buildTasks(request)).map((t) => t.labels["ab.row"])).toEqual(["T1"])
    await takeIn(request)
    expect(await stateOf(planTask)).not.toBe("blocked")
    await finish(planTask)
  })

  test("a refused approve says why in the thread and the reply goes on as an answer; without routes nothing approves", async () => {
    const { request, planTask } = await planned("Export refused")
    // A PRD that isn't ready: a row after one that doesn't exist.
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P, request }, prd("Export refused").replace("| - |", "| T9 |"), 1, "broken")))
    await ownerReplies(request, "lgtm")
    await takeIn(request)
    expect(await buildTasks(request)).toEqual([])
    const after = await thread(request)
    expect(after.replies.find((r) => r.text.startsWith("⚠️"))!.text).toContain(`could not approve request #${request} in ${P}`)
    expect(await stateOf(planTask)).not.toBe("blocked")
    await finish(planTask)

    const other = await planned("Export no routes")
    await ownerReplies(other.request, "ok")
    await takeIn(other.request, false)
    expect(await buildTasks(other.request)).toEqual([])
    expect(await stateOf(other.planTask)).not.toBe("blocked")
    await finish(other.planTask)
  })
})

describe("the Gate line (PRD A4, D2): prdGate and the plan summary", () => {
  const withGate = (line: string) => PRD.replace("## Tasks *", `${line}\n\n## Tasks *`)

  test("none, reserved actions, missing and unknown", () => {
    expect(prdGate(withGate("Gate: none"))).toEqual({ kind: "none" })
    expect(prdGate(withGate("Gate: `none` (docs only)"))).toEqual({ kind: "none" })
    expect(prdGate(withGate("## Gate\n\nnone"))).toEqual({ kind: "none" })
    expect(prdGate(withGate("Gate: deploy, secrets"))).toEqual({ kind: "gated", actions: ["deploy", "secrets"] })
    expect(prdGate(withGate("Gate: prod-write and delete-remote"))).toEqual({ kind: "gated", actions: ["prod-write", "delete-remote"] })
    expect(prdGate(PRD)).toEqual({ kind: "missing" })
    expect(prdGate(withGate("Gate: risky"))).toMatchObject({ kind: "unknown", words: ["risky"] })
    expect(prdGate(withGate("Gate: none, deploy"))).toMatchObject({ kind: "unknown", words: ["none"] })
  })

  test("a missing or unknown Gate is a gate problem, not an approve problem; none and reserved actions are none", () => {
    const missing = planSummary("export", 1, PRD, plan)
    expect(missing.problems).toEqual([])
    expect(missing.gate).toEqual({ kind: "missing" })
    expect(missing.gateProblems).toEqual(["the PRD has no Gate line: `Gate: none`, or `Gate:` and the reserved actions it takes (deploy, secrets, spending, delete-remote, prod-write)"])
    expect(planText(missing)).toContain("Gate: missing\n- the PRD has no Gate line")
    expect(planText(missing)).toContain("Approve: agent-board approve export")
    const unknown = planSummary("export", 1, withGate("Gate: risky, deploy"), plan)
    expect(unknown.gateProblems).toEqual(["the PRD's Gate says \"risky, deploy\": not none, and risky is not a reserved action (deploy, secrets, spending, delete-remote, prod-write)"])
    expect(planSummary("export", 1, withGate("Gate: none"), plan).gateProblems).toEqual([])
    expect(planText(planSummary("export", 1, withGate("Gate: none"), plan))).toContain("Gate: none (agents start it with plan start; no approval needed)")
    expect(planText(planSummary("export", 1, withGate("Gate: spending"), plan))).toContain("Gate: spending (needs the owner's approval)")
    expect(planSummary("export", 1, withGate("Gate: spending"), plan).gateProblems).toEqual([])
    expect(planSummary("export", 0, "", plan).gateProblems).toEqual([])
  })
})

describe("plan start: a Gate: none plan builds without approval (PRD A4, A10, D2, D3)", () => {
  const P = "light"
  const Q = "whole"
  const row = (id: string, what: string, after = "-") => `| ${id} | ${what} | backend/${id.toLowerCase()}.ts | ${after} | |`
  const prd = (gate: string | undefined, rows: ReadonlyArray<string> = [row("T1", "Fix the key"), row("T2", "Test the key", "T1")]) =>
    `## Source *\n\nOwner request.\n\n## Goal *\n\nOne small fix.\n\n## Kind *\n\nbug, short\n\n${gate === undefined ? "" : `${gate}\n\n`}## Acceptance\n\n- A1. It works. Check: bun test\n\n## Tasks *\n\n| id | what | files | after | agent |\n|----|------|-------|-------|-------|\n${rows.join("\n")}\n\n## Log\n`
  const open = prd("Gate: none")
  const askOwner = "ask the owner: agent-board ask --approval"
  let tb: TestBoard
  beforeAll(async () => {
    tb = await startBoard([P, Q])
    for (const p of [P, Q]) await Effect.runPromise(Entries.use((e) => e.makeProject(p)).pipe(Effect.provide(ApprovalLive.pipe(Layer.provideMerge(tb.as("owner"))))))
  })
  afterAll(() => tb.close())

  const layer = (role: Role, opts: { task?: TaskId; project?: string } = {}) => ApprovalLive.pipe(Layer.provideMerge(tb.as(role, opts)))
  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer(role, opts))) as Effect.Effect<A, E>)
  const exit = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
    Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer(role, opts)))) as Effect.Effect<Exit.Exit<A, E>>)
  const work = (request: TaskId) =>
    as("owner", Board.use((b) => b.listTasks(`p/${P}/work`, { state: "all", labels: { "ab.request": request } })))
  /** A request with its own PRD saved. */
  const planned = async (text: string) => {
    const request = await tb.request(`plan start: ${text.slice(0, 30)}`)
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P, request: request.id }, text, 0, "draft")))
    return request.id
  }

  test("A4: Gate none: the build tasks as approve makes them, labelled ab.started-by; one line in the request's thread naming them and cancel; not approved", async () => {
    const request = await planned(open)
    const started = await as("orchestrator", Approval.use((a) => a.start(P, plan, request)))
    expect(started).toMatchObject({ project: P, request, version: 1 })
    expect(started.tasks.map((t) => t.row)).toEqual(["T1", "T2"])
    const [t1, t2] = started.tasks.map((t) => t.id)
    const tasks = await work(request)
    expect(tasks.map((t) => t.id).sort()).toEqual([t1!, t2!].sort())
    const first = tasks.find((t) => t.id === t1)!
    expect(first.labels).toMatchObject({ "ab.phase": "build", "ab.row": "T1", "ab.request": request, "ab.project": P, "ab.prd": "1", "ab.from": "orchestrator", "ab.started-by": "orchestrator", "ab.next": "verify:claude review:codex" })
    // As approve: T2 runs after T1.
    expect(tasks.find((t) => t.id === t2)!.needs).toEqual([t1!])

    const thread = await as("owner", Board.use((b) => b.thread(request)))
    const notices = thread.replies.filter((r) => r.text.startsWith("started "))
    expect(notices.map((n) => n.id)).toEqual([started.notice])
    expect(notices[0]!.text).toBe(
      `started request #${request} in ${P} without approval (Gate: none, PRD v1): build T1 #${t1} (claude), T2 #${t2} (claude). To stop it: agent-board cancel ${t1}; agent-board cancel ${t2}`,
    )
    expect(notices[0]!.text.split("\n")).toHaveLength(1)
    // "approved" stays the owner's word (D3).
    expect(thread.root.labels[`ab.approved.${P}`]).toBeUndefined()

    // Run again: the same tasks, no second notice.
    const again = await as("orchestrator", Approval.use((a) => a.start(P, plan, request)))
    expect(again.tasks.map((t) => t.id)).toEqual([t1!, t2!])
    expect(again.notice).toBe(started.notice)
    expect(await work(request)).toHaveLength(2)
    expect((await as("owner", Board.use((b) => b.thread(request)))).replies.filter((r) => r.text.startsWith("started "))).toHaveLength(1)
  })

  test("A4: a Gate naming a reserved action, or a missing or unknown Gate, is refused with ask the owner; nothing is made", async () => {
    const gated = await planned(prd("Gate: deploy, secrets"))
    const refused = JSON.stringify(await exit("orchestrator", Approval.use((a) => a.start(P, plan, gated))))
    expect(refused).toContain(`the PRD of request #${gated} in ${P} (v1) says Gate: deploy, secrets, a reserved action; ${askOwner}`)
    for (const action of ["spending", "delete-remote", "prod-write"]) {
      const r = await planned(prd(`Gate: ${action}`))
      expect(JSON.stringify(await exit("orchestrator", Approval.use((a) => a.start(P, plan, r))))).toContain(`says Gate: ${action}, a reserved action; ${askOwner}`)
      expect(await work(r)).toEqual([])
    }
    const missing = await planned(prd(undefined))
    const refusedMissing = JSON.stringify(await exit("orchestrator", Approval.use((a) => a.start(P, plan, missing))))
    expect(refusedMissing).toContain("can't start: the PRD has no Gate line")
    expect(refusedMissing).toContain(askOwner)
    const unknown = await planned(prd("Gate: maybe"))
    expect(JSON.stringify(await exit("orchestrator", Approval.use((a) => a.start(P, plan, unknown))))).toContain(`can't start: the PRD's Gate says \\"maybe\\"`)
    for (const r of [gated, missing, unknown]) {
      expect(await work(r)).toEqual([])
      expect((await as("owner", Board.use((b) => b.thread(r)))).replies.filter((m) => m.text.startsWith("started "))).toEqual([])
    }
  })

  test("A10: plan approve works as today: a gated PRD, and one with no Gate line, are approved by the owner", async () => {
    const gated = await planned(prd("Gate: deploy"))
    const approved = await as("owner", Approval.use((a) => a.approve(P, plan, [], gated)))
    expect(approved.tasks.map((t) => t.row)).toEqual(["T1", "T2"])
    const missing = await planned(prd(undefined))
    expect((await as("owner", Approval.use((a) => a.approve(P, plan, [], missing)))).tasks).toHaveLength(2)
    for (const t of await work(missing)) {
      expect(t.labels["ab.from"]).toBe("owner")
      expect(t.labels["ab.started-by"]).toBeUndefined()
    }
    expect((await as("owner", Board.use((b) => b.thread(missing)))).root.labels[`ab.approved.${P}`]).toBe("1")
  })

  test("only the orchestrator (the plan) and the owner start", async () => {
    const request = await planned(open)
    for (const role of ["lead", "implementer", "reviewer"] as const) {
      expect(JSON.stringify(await exit(role, Approval.use((a) => a.start(P, plan, request))))).toContain("only the orchestrator (the plan) or the owner starts a plan")
    }
    expect(await work(request)).toEqual([])
    const started = await as("owner", Approval.use((a) => a.start(P, plan, request)))
    expect(started.tasks).toHaveLength(2)
    expect((await work(request)).every((t) => t.labels["ab.started-by"] === "owner")).toBe(true)
  })

  test("a request approved already, or started at another PRD version, is refused", async () => {
    const approved = await planned(open)
    await as("owner", Approval.use((a) => a.approve(P, plan, [], approved)))
    expect(JSON.stringify(await exit("orchestrator", Approval.use((a) => a.start(P, plan, approved))))).toContain("is approved already (PRD v1)")
    const moved = await planned(open)
    const first = await as("orchestrator", Approval.use((a) => a.start(P, plan, moved)))
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P, request: moved }, open.replace("Fix the key", "Fix the other key"), 1, "redo")))
    expect(JSON.stringify(await exit("orchestrator", Approval.use((a) => a.start(P, plan, moved))))).toContain(`was started already at PRD v1 (#${first.tasks[0]!.id})`)
    expect(await work(moved)).toHaveLength(2)
  })

  test("without --request: the project's PRD, the notice in the thread the plan task serves; without a task, refused", async () => {
    const request = await tb.request("Whole project")
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: Q }, open, 0, "draft")))
    expect(JSON.stringify(await exit("orchestrator", Approval.use((a) => a.start(Q, plan))))).toContain(`${Q}'s own PRD is started from its plan task`)
    const started = await as("orchestrator", Approval.use((a) => a.start(Q, plan)), { task: request.id })
    expect(started.request).toBeUndefined()
    expect(started.tasks.map((t) => t.row)).toEqual(["T1", "T2"])
    const tasks = await as("owner", Board.use((b) => b.listTasks(`p/${Q}/work`, { state: "all" })))
    expect(tasks.every((t) => t.labels["ab.request"] === undefined && t.labels["ab.started-by"] === "orchestrator")).toBe(true)
    const notice = (await as("owner", Board.use((b) => b.thread(request.id)))).replies.find((r) => r.id === started.notice)!
    expect(notice.text).toStartWith(`started ${Q} without approval (Gate: none, PRD v1): build T1 #`)
  })

  test("a started build still goes through verify and review: its done makes the verify task", async () => {
    const request = await planned(prd("Gate: none", [row("T1", "Fix the key")]))
    const { tasks: [build] } = await as("orchestrator", Approval.use((a) => a.start(P, plan, request)))
    const got = await as("implementer", Claims.use((c) => c.next(["implementer"], { projects: [P] })), { project: P })
    // Earlier tests' builds wait too; claim until this one comes up.
    let id = Option.getOrThrow(got).task.id
    while (id !== build!.id) {
      await as("implementer", Talk.use((t) => t.done("PR #1 opened")), { project: P, task: id })
      id = Option.getOrThrow(await as("implementer", Claims.use((c) => c.next(["implementer"], { projects: [P] })), { project: P })).task.id
    }
    await as("implementer", Talk.use((t) => t.done("PR #9 opened; bun test passes")), { project: P, task: id })
    const verify = (await work(request)).filter((t) => t.labels["ab.phase"] === "verify")
    expect(verify).toHaveLength(1)
    expect(verify[0]!.labels).toMatchObject({ "ab.for": "reviewer", "ab.row": "T1", "ab.request": request, "ab.parent": build!.id, "ab.next": "review:codex" })
  })
})

describe("plan start: the CLI", () => {
  const w = new World("plan-start", { roles: "orchestrator,lead,implementer", projects: ["tiny"] })
  beforeAll(async () => { await w.setup() })
  afterAll(() => w.close())
  const PRD_OPEN = "## Goal *\n\nRename one key.\n\nGate: none\n\n## Tasks *\n\n| id | what | files | after | agent |\n|-|-|-|-|-|\n| T1 | Rename it | backend/a.ts | - | |\n"

  test("a lead is refused; the orchestrator starts a Gate: none request and is told the task and how to stop it; a gated one is refused", async () => {
    const request = await w.request("Rename one key")
    const file = join(w.dir, "open.md")
    writeFileSync(file, PRD_OPEN)
    await w.ok(["prd", "update", "--project", "tiny", "--request", request, "--reason", "draft", "--file", file, "--version", "0"])
    const lead = await w.ab(["plan", "start", "tiny", "--request", request], sessionOf(w, "lead", "tiny"))
    expect(lead.code).toBe(1)
    expect(lead.stderr).toContain("only the orchestrator (the plan) or the owner starts a plan")
    const started = await w.ab(["plan", "start", "tiny", "--request", request], sessionOf(w, "orchestrator"))
    expect(started.code).toBe(0)
    expect(started.stdout).toContain(`started request #${request} in tiny at PRD v1, without approval (Gate: none)`)
    expect(started.stdout).toMatch(/build T1 #(\d+) → claude; stop it with agent-board cancel \1/)

    const other = await w.request("Ship it")
    writeFileSync(file, PRD_OPEN.replace("Gate: none", "Gate: deploy"))
    await w.ok(["prd", "update", "--project", "tiny", "--request", other, "--reason", "draft", "--file", file, "--version", "0"])
    const gated = await w.ab(["plan", "start", "tiny", "--request", other], sessionOf(w, "orchestrator"))
    expect(gated.code).toBe(1)
    expect(gated.stderr).toContain("ask the owner: agent-board ask --approval")
  })
})
