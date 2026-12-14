import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  answer,
  appendDoc,
  approvePlan,
  ask,
  buildOrder,
  claim,
  closeProject,
  done,
  fail,
  inbox,
  listProjects,
  newProject,
  openDecisions,
  parseTasks,
  pendingApprovals,
  planSummary,
  prdGate,
  projectReport,
  projectTasks,
  readDoc,
  readThread,
  remember,
  request,
  startPlan,
  writeDoc,
} from "@agent-board/protocol"
import { startTestBoard, type TestBoard } from "./support/board.ts"

const samplePrd = (
  gate = "deploy",
  rows = "| T1 | Add retry | src/retry.ts | - | claude |\n| T2 | Wire export | src/export.ts | T1 | codex |",
  decisions = "- Max attempts? [default: 3]",
) => `# Retry Export

## Source
LIN-42

## Goal
Add exponential backoff retry to export jobs.

## Gate
${gate}

## Decisions
${decisions}

## Tasks
| id | what | files | after | agent |
|---|---|---|---|---|
${rows}

## Log
- Initial draft
`

describe("pure PRD parsing", () => {
  test("parses tasks, dependencies, cycles, decisions, and gates", () => {
    const { rows, problems } = parseTasks(samplePrd())
    expect(problems).toEqual([])
    expect(rows.map((r) => [r.id, r.after, r.agent])).toEqual([
      ["T1", [], "claude"],
      ["T2", ["T1"], "codex"],
    ])
    expect(buildOrder(rows).order.map((r) => r.id)).toEqual(["T1", "T2"])
    expect(openDecisions(samplePrd())).toEqual([{ text: "Max attempts? [default: 3]", default: "3", blocking: false }])
    expect(prdGate(samplePrd("none"))).toEqual({ kind: "none" })
    expect(prdGate(samplePrd("deploy, secrets"))).toEqual({ kind: "gated", actions: ["deploy", "secrets"] })
    expect(prdGate(samplePrd("magic")).kind).toBe("unknown")

    const cyclic = parseTasks(samplePrd("none", "| A | x | a.ts | B | - |\n| B | y | b.ts | A | - |"))
    expect(buildOrder(cyclic.rows).problems[0]).toContain("circular")
  })
})

describe("protocol end-to-end 5-phase SDLC", () => {
  let tb: TestBoard
  beforeAll(async () => { tb = await startTestBoard() })
  afterAll(async () => { await tb.close() })

  test("projects, versioned PRD/rules OCC, running-task notifications, and remember", async () => {
    await tb.runAs("owner", newProject("alpha", "https://github.com/acme/alpha"))
    const projects = await tb.runAs("owner", listProjects())
    expect(projects.map((p) => p.name)).toContain("alpha")

    const v0 = await tb.runAs("orchestrator", readDoc({ project: "alpha" }))
    expect(v0.version).toBe(0)
    const v1 = await tb.runAs("orchestrator", writeDoc({ project: "alpha" }, samplePrd("none", "| T1 | Task | a.ts | - | claude |"), 0, "initial PRD"))
    expect(v1).toEqual({ doc: "prd", from: 0, version: 1, notified: 0 })

    const stale = await tb.runAs("orchestrator", Effect.result(writeDoc({ project: "alpha" }, "x", 0, "stale")))
    expect(stale._tag).toBe("Failure")
    if (stale._tag === "Failure") {
      expect(stale.failure._tag).toBe("Protocol.StaleVersion")
      if (stale.failure._tag === "Protocol.StaleVersion") {
        expect(stale.failure.expected).toBe(0)
        expect(stale.failure.current).toBe(1)
      }
    }

    await tb.runAs("orchestrator", startPlan("alpha"))
    const claimed = await tb.runAs("implementer", claim({ project: "alpha" }))
    expect(claimed).not.toBeNull()

    const v2 = await tb.runAs("orchestrator", appendDoc({ project: "alpha" }, "Log", "- Updated scope", 1, "scope tweak"))
    expect(v2).toEqual({ doc: "prd", from: 1, version: 2, notified: 1 })
    const threadAfterUpdate = await tb.runAs("implementer", readThread(claimed!.task.id))
    expect(threadAfterUpdate.messages.some((m) => m.text === "PRD v1 → v2: scope tweak")).toBe(true)

    const v3 = await tb.runAs("implementer", remember("Remembered something", "alpha"))
    expect(v3.version).toBe(3)
    expect((await tb.runAs("owner", readDoc({ project: "alpha" }))).text).toContain("Remembered something")

    const denied = await tb.runAs("orchestrator", Effect.result(writeDoc("org", "# Rules", 0, "nope")))
    expect(denied._tag).toBe("Failure")
    if (denied._tag === "Failure") expect(denied.failure._tag).toBe("Protocol.NotAllowed")

    const r1 = await tb.runAs("owner", writeDoc("org", "# Rules\n\n## Log\n", 0, "init rules"))
    expect(r1.version).toBe(1)
    const orgLog = await tb.runAs("implementer", remember("Agent learned org rule"))
    expect(orgLog.version).toBe(2)
    expect((await tb.runAs("owner", readDoc("org"))).text).toContain("Agent learned org rule")
  })

  test("full chain with DAG dependency ordering, approval gate, and closing review -> learn", async () => {
    await tb.runAs("owner", newProject("beta"))
    const req = await tb.runAs("owner", request("Build export retry", "beta"))
    expect(req.channel).toBe("main")

    const planClaim = await tb.runAs("orchestrator", claim())
    expect(planClaim?.task.id).toBe(req.id)
    expect(planClaim?.task.phase).toBe("plan")

    await tb.runAs("orchestrator", writeDoc({ project: "beta" }, samplePrd("deploy"), 0, "plan"))
    const summary = await tb.runAs("owner", planSummary("beta", { routes: { verify: "claude", review: "codex" } }))
    expect(summary.problems).toEqual([])
    expect(summary.swarm.map((s) => [s.id, s.agents])).toEqual([
      ["T1", { build: "claude", verify: "claude", review: "codex" }],
      ["T2", { build: "codex", verify: "claude", review: "codex" }],
    ])

    const gatedStart = await tb.runAs("orchestrator", Effect.result(startPlan("beta")))
    expect(gatedStart._tag).toBe("Failure")
    if (gatedStart._tag === "Failure") expect(gatedStart.failure._tag).toBe("Protocol.NotAllowed")

    await tb.runAs("orchestrator", ask("Approve beta plan?", { task: req.id, ownerCall: true, approval: true, project: "beta" }))
    expect((await tb.runAs("owner", pendingApprovals())).map((p) => p.project)).toContain("beta")
    expect((await tb.runAs("owner", inbox())).some((t) => t.id === req.id && t.awaitingApproval)).toBe(true)

    const nonOwnerApprove = await tb.runAs("orchestrator", Effect.result(approvePlan("beta")))
    expect(nonOwnerApprove._tag).toBe("Failure")
    if (nonOwnerApprove._tag === "Failure") expect(nonOwnerApprove.failure._tag).toBe("Protocol.NotAllowed")

    const approved = await tb.runAs(
      "owner",
      approvePlan("beta", { routes: { verify: "claude", review: "codex" } }, [{ row: "T1", agent: "codex" }]),
    )
    expect(approved.tasks.map((t) => [t.row, t.agent])).toEqual([
      ["T1", "codex"],
      ["T2", "codex"],
    ])
    expect(approved.answered).toContain(req.id)

    const doubleApprove = await tb.runAs("owner", Effect.result(approvePlan("beta")))
    expect(doubleApprove._tag).toBe("Failure")
    if (doubleApprove._tag === "Failure") expect(doubleApprove.failure._tag).toBe("Protocol.NotAllowed")

    const initialTasks = await tb.runAs("owner", projectTasks("beta", "all"))
    expect(initialTasks.find((t) => t.row === "T1")?.state).toBe("ready")
    expect(initialTasks.find((t) => t.row === "T2")?.state).toBe("waiting")

    const b1 = await tb.runAs("implementer", claim({ project: "beta" }))
    expect(b1?.task.row).toBe("T1")
    await tb.runAs("implementer", done("Opened https://github.com/acme/beta/pull/7 at 1234567abcdef", b1!.task.id))

    const b2 = await tb.runAs("implementer", claim({ project: "beta" }))
    expect(b2?.task.row).toBe("T2")
    await tb.runAs("implementer", done("Opened https://github.com/acme/beta/pull/8 at fedcba7654321", b2!.task.id))

    for (const expectedRow of ["T1", "T2"]) {
      const v = await tb.runAs("reviewer", claim({ project: "beta" }))
      expect(v?.task.phase).toBe("verify")
      expect(v?.task.row).toBe(expectedRow)
      await tb.runAs("reviewer", done(`Verified ${expectedRow}: all checks green`, v!.task.id))
    }

    for (const expectedRow of ["T1", "T2"]) {
      const r = await tb.runAs("reviewer", claim({ project: "beta" }))
      expect(r?.task.phase).toBe("review")
      expect(r?.task.row).toBe(expectedRow)
      expect((await tb.runAs("reviewer", readThread(r!.task.id))).proof).toContain(`Verified ${expectedRow}`)
      await tb.runAs("reviewer", done("LGTM", r!.task.id))
    }

    const closing = await tb.runAs("reviewer", claim({ project: "beta" }))
    expect(closing?.task.phase).toBe("review")
    expect(closing?.task.row).toBeUndefined()
    await tb.runAs("reviewer", done("Merged PRs #7 and #8", closing!.task.id))

    const learn = await tb.runAs("orchestrator", claim({ project: "beta" }))
    expect(learn?.task.phase).toBe("learn")
    await tb.runAs("orchestrator", done("Logged lessons", learn!.task.id))

    const rep = await tb.runAs("owner", projectReport("beta"))
    expect(rep.rows.map((r) => [r.row, r.pr])).toEqual([
      ["T1", "https://github.com/acme/beta/pull/7"],
      ["T2", "https://github.com/acme/beta/pull/8"],
    ])
    expect(rep.closing.map((c) => c.phase)).toEqual(["review", "learn"])

    const closed = await tb.runAs("owner", closeProject("beta", "shipped"))
    expect(closed).toEqual({ project: "beta", canceled: 0 })
  })

  test("build failure retry-then-escalate, verify send-back-then-escalate, and invalid PRD refusal", async () => {
    await tb.runAs("owner", newProject("gamma"))
    await tb.runAs(
      "orchestrator",
      writeDoc({ project: "gamma" }, samplePrd("none", "| T1 | Fix | a.ts | - | claude |", "- Blocking choice with no fallback (blocking)"), 0, "bad"),
    )
    const refusedBlocking = await tb.runAs("owner", Effect.result(approvePlan("gamma")))
    expect(refusedBlocking._tag).toBe("Failure")
    if (refusedBlocking._tag === "Failure") expect(refusedBlocking.failure._tag).toBe("Protocol.NotAllowed")

    await tb.runAs("orchestrator", writeDoc({ project: "gamma" }, samplePrd("none", "| T1 | Fix | a.ts | - | claude |"), 1, "fixed"))
    const started = await tb.runAs("orchestrator", startPlan("gamma"))
    expect(started.tasks.length).toBe(1)

    const b1 = await tb.runAs("implementer", claim({ project: "gamma" }))
    await tb.runAs("implementer", fail("flaky test run 1", b1!.task.id))

    const b1Retry = await tb.runAs("implementer", claim({ project: "gamma" }))
    expect(b1Retry?.task.id).toBe(b1!.task.id)

    const q = await tb.runAs("implementer", ask("Log at warn?", { task: b1Retry!.task.id }))
    await tb.runAs("orchestrator", answer(q.id, "Yes"))

    const b1AfterAnswer = await tb.runAs("implementer", claim({ project: "gamma" }))
    expect(b1AfterAnswer?.task.id).toBe(b1!.task.id)
    await tb.runAs("implementer", done("PR https://github.com/acme/gamma/pull/2 at deadbeef1234", b1AfterAnswer!.task.id))

    const v1 = await tb.runAs("reviewer", claim({ project: "gamma" }))
    await tb.runAs("reviewer", fail("Missing timeout check", v1!.task.id))

    const b2 = await tb.runAs("implementer", claim({ project: "gamma" }))
    expect(b2?.task.phase).toBe("build")
    expect((await tb.runAs("implementer", readThread(b2!.task.id))).returned).toContain("Missing timeout check")
    await tb.runAs("implementer", done("PR https://github.com/acme/gamma/pull/2 at cafebabe1234", b2!.task.id))

    const v2 = await tb.runAs("reviewer", claim({ project: "gamma" }))
    await tb.runAs("reviewer", fail("Still broken on edge case", v2!.task.id))

    const escalated = await tb.runAs("orchestrator", claim({ project: "gamma" }))
    expect(escalated?.task.phase).toBe("plan")
    expect(escalated?.task.text).toContain("2 send-backs")
  })

  test("orchestrator claim --project finds main plan tasks and closing review preserves learn on close", async () => {
    await tb.runAs("owner", newProject("other"))
    await tb.runAs("owner", newProject("delta"))
    await tb.runAs("owner", request("Unrelated work", "other"))
    const deltaReq = await tb.runAs("owner", request("Launch delta", "delta"))

    // Claiming with --project finds delta's plan task in main instead of other's older task
    const claimed = await tb.runAs("orchestrator", claim({ project: "delta" }))
    expect(claimed?.task.id).toBe(deltaReq.id)
    expect(claimed?.task.phase).toBe("plan")

    await tb.runAs("orchestrator", writeDoc({ project: "delta" }, samplePrd("none", "| T1 | Ship | a.ts | - | claude |"), 0, "plan"))
    await tb.runAs("orchestrator", startPlan("delta"))
    await tb.runAs("orchestrator", done("Started T1", deltaReq.id))

    const b = await tb.runAs("implementer", claim({ project: "delta" }))
    await tb.runAs("implementer", done("PR https://github.com/acme/delta/pull/1 at 1111111aaaaaa", b!.task.id))
    const v = await tb.runAs("reviewer", claim({ project: "delta" }))
    await tb.runAs("reviewer", done("Verified", v!.task.id))
    const r = await tb.runAs("reviewer", claim({ project: "delta" }))
    await tb.runAs("reviewer", done("LGTM", r!.task.id))

    // Claim closing review; calling closeProject before done does not cancel the claimed closing review
    const closing = await tb.runAs("reviewer", claim({ project: "delta" }))
    expect(closing?.task.phase).toBe("review")
    expect(closing?.task.row).toBeUndefined()

    const preClose = await tb.runAs("owner", closeProject("delta", "launched"))
    expect(preClose.canceled).toBe(0)

    await tb.runAs("reviewer", done("Merged PR #1", closing!.task.id))

    // Project is closed and learn is still spawned and claimable
    expect((await tb.runAs("owner", listProjects())).map((p) => p.name)).not.toContain("delta")
    const learn = await tb.runAs("orchestrator", claim({ project: "delta" }))
    expect(learn?.task.phase).toBe("learn")

    // Re-closing while learn is active also preserves learn
    const postClose = await tb.runAs("owner", closeProject("delta", "launched"))
    expect(postClose.canceled).toBe(0)
    await tb.runAs("orchestrator", done("Logged lesson", learn!.task.id))
  })

  test("phase and agent routing filters inbox and claim across build, verify, and review", async () => {
    await tb.runAs("owner", newProject("routed"))
    const rows = [
      "| T1 | Web feature | web/app.tsx | - | devin-cloud |",
      "| T2 | API endpoint | api/routes.ts | - | claude |",
      "| T3 | Shared docs | README.md | - | - |",
    ].join("\n")
    await tb.runAs("orchestrator", writeDoc({ project: "routed" }, samplePrd("none", rows), 0, "plan"))
    await tb.runAs("orchestrator", startPlan("routed", { routes: { verify: "claude", review: "codex" } }))

    // Agent filter sees matching agent + open tasks, skips other agents
    const devinInbox = await tb.runAs("implementer", inbox({ project: "routed", agents: ["devin-cloud"] }))
    expect(devinInbox.map((t) => t.row)).toEqual(["T1", "T3"])

    const claudeBuild = await tb.runAs("implementer", claim({ project: "routed", phases: ["build"], agents: ["claude"] }))
    expect(claudeBuild?.task.row).toBe("T2")
    await tb.runAs("implementer", done("PR https://github.com/acme/routed/pull/2 at 2222222aaaaaa", claudeBuild!.task.id))

    const devinBuild = await tb.runAs("implementer", claim({ project: "routed", phases: ["build"], agents: ["devin-cloud"] }))
    expect(devinBuild?.task.row).toBe("T1")
    await tb.runAs("implementer", done("PR https://github.com/acme/routed/pull/1 at 1111111aaaaaa", devinBuild!.task.id))

    // Move T2 through verify so both verify (T1, claude) and review (T2, codex) are ready at the same time
    const verifyT2 = await tb.runAs("reviewer", claim({ project: "routed", phases: ["verify"], agents: ["claude"] }))
    expect(verifyT2?.task.phase).toBe("verify")
    expect(verifyT2?.task.row).toBe("T2")
    await tb.runAs("reviewer", done("Verified T2", verifyT2!.task.id))

    // Now T1 is ready in verify (claude) and T2 is ready in review (codex) — both have ab.for = reviewer
    const reviewOnlyInbox = await tb.runAs("reviewer", inbox({ project: "routed", phases: ["review"] }))
    expect(reviewOnlyInbox.map((t) => [t.row, t.phase, t.agent])).toEqual([["T2", "review", "codex"]])

    const verifyOnlyInbox = await tb.runAs("reviewer", inbox({ project: "routed", phases: ["verify"] }))
    expect(verifyOnlyInbox.map((t) => [t.row, t.phase, t.agent])).toEqual([["T1", "verify", "claude"]])

    const claimedReview = await tb.runAs("reviewer", claim({ project: "routed", phases: ["review"], agents: ["codex"] }))
    expect(claimedReview?.task.row).toBe("T2")
    expect(claimedReview?.task.phase).toBe("review")

    const claimedVerify = await tb.runAs("reviewer", claim({ project: "routed", phases: ["verify"], agents: ["claude"] }))
    expect(claimedVerify?.task.row).toBe("T1")
    expect(claimedVerify?.task.phase).toBe("verify")
  })
})
