/**
 * The phases wired end to end (docs/design/phases.md): what each session gets from the runner once
 * the pieces meet. Focused runner tests on the fakes: the board's documents in every phase prompt,
 * ab.phase choosing the prompt with no role setting, the worktree written on the build task and
 * inherited by verify and review, and claims only for agents this machine runs. Then one owner
 * request on a real board in memory, with runners on a fake host and the test playing each agent:
 * plan → approval → two builds → verify → review; a one-line request that goes to closed with no
 * owner action (Gate none, plan start, merge = auto); and one in a merge = owner project, still asked.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Duration, Effect, Fiber, Layer, Option } from "effect"
import { TestClock } from "effect/testing"
import {
  Approval,
  ApprovalLive,
  Board,
  Claims,
  Classifier,
  Entries,
  TakeIn,
  TakeInLive,
  MessageId,
  type PlanRoutes,
  type Role,
  Talk,
  Task,
  type TaskId,
} from "@agent-board/protocol"
import { type AgentsConfig, localAgents, type PhaseSet, run, Runner, type RunnerConfig, worktreePath } from "@agent-board/runner"
import { baseConfig, captureLogs, defaultAgents, FakeBoard, FakeHost, layers, makeTask, withLabels } from "./support/runner/fakes.ts"
import { tempDir } from "./support/cli-board.ts"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"
import { completed, folderPhases } from "./support/config-folder.ts"
import { loadAgents } from "../packages/cli/src/agentsConfig.ts"
import { platformLayer } from "../packages/cli/src/settings.ts"

const git = (cwd: string, ...args: Array<string>): string => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

/** A bare repo with one commit on main, standing in for the project's remote. */
const bareRepo = (): string => {
  const root = realpathSync(tempDir("ab-pipe-remote"))
  const seed = join(root, "seed")
  git(root, "init", "--quiet", "-b", "main", seed)
  Bun.spawnSync(["sh", "-c", "echo hello > README.md"], { cwd: seed })
  git(seed, "add", ".")
  git(seed, "commit", "--quiet", "-m", "first")
  git(root, "clone", "--quiet", "--bare", seed, join(root, "remote.git"))
  return join(root, "remote.git")
}

const phases = () => folderPhases(completed(tempDir("ab-pipe-phases")))

/** The agents config with these roles, and phases with any prompt replaced. */
const agentsWith = (set: PhaseSet, roles: Record<string, { phase: string }> = {}, prompts: Record<string, string> = {}): () => Effect.Effect<AgentsConfig> => {
  const overridden: PhaseSet = {
    ...set,
    phases: Object.fromEntries(Object.entries(set.phases).map(([name, phase]) => [
      name,
      prompts[name] === undefined ? phase : { ...phase, prompt: prompts[name]! },
    ])),
  }
  return () => Effect.succeed({ file: { ...defaultAgents.file, roles }, prompts: {}, phases: overridden })
}

const withRunner = async (board: FakeBoard, host: FakeHost, body: Effect.Effect<void>, config: Partial<RunnerConfig>) => {
  const logs = captureLogs()
  await Effect.gen(function*() {
    const runner = yield* Effect.forkChild(run)
    yield* TestClock.adjust("10 millis")
    yield* body.pipe(Effect.ensuring(Fiber.interrupt(runner)))
  }).pipe(Effect.provide(Layer.mergeAll(layers(board, host, config), logs.layer, TestClock.layer())), Effect.runPromise)
  return logs.lines
}

/** Wait, in real time, for work the runner does outside the test clock (git). */
const until = (done: () => boolean) =>
  Effect.promise(async () => {
    for (let i = 0; i < 2500 && !done(); i++) await Bun.sleep(10)
  })

describe("pipeline: what the runner gives each phase session", () => {
  test("the board's documents fill the phase prompt: {{prd}}, {{prd_version}}, {{org_rules}}, {{open_projects}}", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(withLabels(makeTask("9", "reviewer", "suppco"), { "ab.phase": "verify" }))
    board.prds.set("suppco", { text: "## Goal *\n\nFaster checkout.\n", version: 3 })
    board.rules = "- Branch per task."
    board.projects = ["suppco"]
    const agents = agentsWith(await phases(), {}, { verify: "PRD v{{prd_version}}:\n<prd>\n{{prd}}\n</prd>\n{{org_rules}}\n{{open_projects}}" })
    await withRunner(board, host, TestClock.adjust("1 second"), { agents })
    expect(host.starts[0]!.prompt).toBe(
      "PRD v3:\n<prd>\n## Goal *\n\nFaster checkout.\n</prd>\n## Org rules\n\n- Branch per task.\n## Open projects\n\n- suppco: Faster checkout.\n",
    )
  })

  test("a task labelled ab.phase gets that phase's prompt with no role setting; a task without one keeps its role's prompt", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(withLabels(makeTask("9", "reviewer", "suppco"), { "ab.phase": "review", "ab.row": "T1" }))
    board.add(makeTask("10", "reviewer", "suppco"))
    await withRunner(board, host, TestClock.adjust("1 second"), { agents: agentsWith(await phases()) })
    const byTask = (id: string) => host.starts.find((s) => s.env.AGENT_BOARD_TASK === id)!
    expect(byTask("9").prompt.startsWith("You are at the review phase of agent-board.")).toBe(true)
    expect(byTask("10").prompt).toContain("DEFAULT reviewer description.")
    expect(byTask("10").prompt).not.toContain("review phase")
  })

  test("a phase prompt edited in the config folder is the one a session gets", async () => {
    const home = completed(tempDir("ab-pipe-folder"))
    writeFileSync(join(home, "agent-board", "phases", "review", "prompt.md"), "MY REVIEW of {{task_row}}\n")
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(withLabels(makeTask("9", "reviewer", "suppco"), { "ab.phase": "review", "ab.row": "T1" }))
    // The runner reads the folder as the CLI's runner does, for each session.
    const agents = () => loadAgents({ env: { XDG_CONFIG_HOME: home } }).pipe(Effect.provide(platformLayer), Effect.orDie)
    await withRunner(board, host, until(() => host.starts.length > 0), { agents })
    expect(host.starts[0]!.prompt.startsWith("MY REVIEW of ")).toBe(true)
    expect(host.starts[0]!.prompt).not.toContain("You are at the review phase")
  })

  test("a build session's worktree is written on its task (ab.branch, ab.workspace)", async () => {
    const remote = bareRepo()
    const checkout = join(realpathSync(tempDir("ab-pipe-run")), "suppco")
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(withLabels(makeTask("412", "implementer", "suppco"), { "ab.phase": "build" }))
    board.resolved = () => ({ settings: { repo: remote }, workingDirectory: Option.some(checkout), roleDescription: Option.none(), notes: [] })
    await withRunner(board, host, until(() => host.starts.length > 0), { agents: agentsWith(await phases()) })
    const worktree = worktreePath(checkout, "412")
    // Cut from the remote's default branch, recorded as the task's base.
    expect(board.calls.started[0]!.workspace).toEqual({ path: worktree, branch: "ab-412", base: "origin/HEAD" })
  }, 30_000)

  test("a verify task that inherited ab.branch and ab.workspace runs in that worktree, with both in its env and prompt", async () => {
    const worktree = realpathSync(tempDir("ab-pipe-wt"))
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(withLabels(makeTask("13", "reviewer", "suppco", "T1 | Export | backend/x.ts | - | claude"), {
      "ab.phase": "verify",
      "ab.row": "T1",
      "ab.branch": "ab-12",
      "ab.workspace": worktree,
    }))
    // A worktree that is not on this machine: the checkout as before, the labels still in the prompt.
    board.add(withLabels(makeTask("14", "reviewer", "suppco"), { "ab.phase": "review", "ab.row": "T2", "ab.branch": "ab-11", "ab.workspace": "/nowhere/ab-11" }))
    board.resolved = () => ({ settings: {}, workingDirectory: Option.some("/srv/suppco"), roleDescription: Option.none(), notes: [] })
    await withRunner(board, host, TestClock.adjust("1 second"), { agents: agentsWith(await phases()) })
    const verify = host.starts.find((s) => s.env.AGENT_BOARD_TASK === "13")!
    expect(verify.cwd).toBe(worktree)
    expect(verify.env.AGENT_BOARD_WORKSPACE).toBe(worktree)
    expect(verify.env.AGENT_BOARD_BRANCH).toBe("ab-12")
    expect(verify.prompt).toContain(`You are in ${worktree}, checked out at that commit.`)
    expect(board.calls.started.find((s) => s.task === "13")!.workspace).toBeUndefined()
    const review = host.starts.find((s) => s.env.AGENT_BOARD_TASK === "14")!
    expect(review.cwd).toBe("/srv/suppco")
    expect(review.env.AGENT_BOARD_WORKSPACE).toBeUndefined()
    expect(review.prompt).toContain("You are in /nowhere/ab-11, checked out at that commit.")
  })

  test("the runner claims only tasks for an agent it runs (reach = local) or for none; a cloud agent's stay", async () => {
    expect(localAgents(defaultAgents)).toEqual(["claude", "codex"])
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(withLabels(makeTask("1", "implementer", "suppco"), { "ab.phase": "build", "ab.agent": "devin-cloud" }))
    board.add(withLabels(makeTask("2", "reviewer", "suppco"), { "ab.phase": "review", "ab.agent": "codex" }))
    board.add(makeTask("3", "reviewer", "suppco"))
    await withRunner(board, host, TestClock.adjust("1 second"), { agents: agentsWith(await phases()) })
    expect(host.starts.map((s) => s.env.AGENT_BOARD_TASK).sort()).toEqual(["2", "3"])
    expect(board.state("1")).toBe("ready")
    expect(board.calls.nextAgents[0]).toEqual(["claude", "codex"])
  })

  test("the project's review prompt says to remove the worktrees after merge", async () => {
    expect((await phases()).phases.review!.files.project).toContain("`agent-board worktree remove <task>`")
  })

  test("a review task with no Tasks row (the project's review) gets review's project.md, with the project's PRs from its report", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(withLabels(makeTask("30", "reviewer", "suppco", "review of suppco: every task's review is done."), { "ab.phase": "review" }))
    await withRunner(board, host, TestClock.adjust("1 second"), { agents: agentsWith(await phases()) })
    const prompt = host.starts.find((s) => s.env.AGENT_BOARD_TASK === "30")!.prompt
    expect(prompt.startsWith("You are at the review phase of agent-board, for the whole project.")).toBe(true)
    expect(prompt).toContain("<prs>\nNo task of this project has a PR recorded.\n</prs>")
    expect(prompt).toContain("`agent-board report --project suppco`")
  })

  test("a task routed to an agent that names a harness runs that harness: review routed to codex runs codex", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(withLabels(makeTask("40", "reviewer", "suppco"), { "ab.phase": "review", "ab.row": "T1", "ab.agent": "codex" }))
    board.add(withLabels(makeTask("41", "reviewer", "suppco"), { "ab.phase": "verify", "ab.row": "T1", "ab.agent": "claude" }))
    await withRunner(board, host, TestClock.adjust("1 second"), { agents: agentsWith(await phases()) })
    expect(host.starts.find((s) => s.env.AGENT_BOARD_TASK === "40")!.command[0]).toBe("codex")
    expect(host.starts.find((s) => s.env.AGENT_BOARD_TASK === "41")!.command[0]).toBe("claude")
  })
})

describe("pipeline: standing sessions (orchestrator, lead) and phase prompts", () => {
  const orchestratorTask = (id: string, plan: boolean) => {
    // The owner's request, as take-in makes it: a request in main from the owner.
    const t = new Task({ ...makeTask(id, "orchestrator", undefined, `Owner request ${id}: add a dark mode`), kind: "request" })
    return plan ? withLabels(t, { "ab.phase": "plan" }) : t
  }

  test("a standing orchestrator's plan tasks have no time box: held past 30 minutes, none is failed", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    for (const id of ["1", "2", "3"]) board.add(orchestratorTask(id, true))
    await withRunner(board, host, TestClock.adjust("31 minutes"), { roles: ["orchestrator"], maxSessions: 5, agents: agentsWith(await phases()) })
    expect(host.starts).toHaveLength(3)
    expect(board.calls.fail).toEqual([])
    expect(host.stops).toEqual([])
    expect(["1", "2", "3"].map((id) => board.state(id))).toEqual(["claimed", "claimed", "claimed"])
  })

  test("a plan task's follow-up (what a running standing session is sent) is its filled plan prompt, with the standing text and its id", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(orchestratorTask("7", true))
    board.add(orchestratorTask("8", false))
    await withRunner(board, host, TestClock.adjust("1 second"), { roles: ["orchestrator"], maxSessions: 5, agents: agentsWith(await phases()) })
    const by = (id: string) => host.starts.find((s) => s.env.AGENT_BOARD_TASK === id)!
    const plan = by("7")
    expect(plan.prompt.startsWith("You are at the plan phase of agent-board.")).toBe(true)
    expect(plan.prompt).toContain("<owner_request>\nOwner request 7: add a dark mode\n</owner_request>")
    expect(plan.followUp).toBe(plan.prompt)
    expect(plan.prompt).toContain("Standing session (no AGENT_BOARD_TASK)")
    expect(plan.prompt.trimEnd().endsWith("This is task #7: pass `--task 7` to assign, ask, wait, done and fail for it.")).toBe(true)
    // A task without ab.phase keeps the role's prompt and its plain task message, standing text included.
    const plain = by("8")
    expect(plain.prompt).toContain("Standing session (no AGENT_BOARD_TASK)")
    expect(plain.followUp).not.toContain("plan phase")
    expect(plain.followUp).toContain("pass `--task 8`")
  })

  test("a one-task session's phase prompt has no standing text, and its follow-up is the same prompt", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(withLabels(makeTask("9", "reviewer", "suppco"), { "ab.phase": "review" }))
    await withRunner(board, host, TestClock.adjust("1 second"), { agents: agentsWith(await phases()) })
    expect(host.starts[0]!.prompt).not.toContain("Standing session")
    expect(host.starts[0]!.followUp).toBe(host.starts[0]!.prompt)
  })

  test("a one-task session's time box counts only while the task is claimed: waiting on an answer after ask does not count", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(withLabels(makeTask("9", "reviewer", "suppco"), { "ab.phase": "verify" }))
    const set = await phases()
    const boxed: PhaseSet = { ...set, phases: { ...set.phases, verify: { ...set.phases.verify!, config: { ...set.phases.verify!.config, time_box: "2m" } } } }
    const agents = () => Effect.succeed({ file: { ...defaultAgents.file, roles: {} }, prompts: {}, phases: boxed } as AgentsConfig)
    await withRunner(board, host, Effect.gen(function*() {
      yield* TestClock.adjust("90 seconds")
      board.set("9", "blocked") // ask: the task waits on the answer; its session is stopped
      yield* TestClock.adjust("30 minutes")
      expect(board.calls.fail).toEqual([])
      board.set("9", "ready") // answered: the next session takes it
      yield* TestClock.adjust("90 seconds")
      expect(host.starts).toHaveLength(2)
      expect(board.calls.fail).toEqual([])
      yield* TestClock.adjust("40 seconds")
    }), { agents })
    expect(board.calls.fail).toHaveLength(1)
    expect(board.calls.fail[0]!.timedOut).toBe("2m")
  })
})

describe("pipeline: Claims.next on the board honors ab.agent", () => {
  let tb: TestBoard
  beforeAll(async () => { tb = await startBoard(["routed"]) })
  afterAll(() => tb.close())

  test("a runner naming its agents claims tasks for them or for none; one naming none claims any", async () => {
    const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
      Effect.runPromise(effect.pipe(Effect.provide(tb.as(role, opts))) as Effect.Effect<A, E>)
    const made = await as("owner", Board.use((b) =>
      Effect.forEach(["devin-cloud", "claude", undefined] as const, (agent, i) =>
        b.createTask({
          channel: "p/routed/work",
          text: `task ${i}`,
          labels: {
            "ab.for": "implementer",
            "ab.from": "lead",
            "ab.kind": "assign",
            "ab.project": "routed",
            ...(agent === undefined ? {} : { "ab.agent": agent }),
          },
        }))
    ))
    const next = (agents?: ReadonlyArray<string>) =>
      as("implementer", Claims.use((c) => c.next(["implementer"], { projects: ["routed"], ...(agents === undefined ? {} : { agents }) })), { project: "routed" })
        .then((o) => Option.getOrUndefined(o)?.task.id)
    expect(await next(["claude", "codex"])).toBe(made[1]!.id)
    expect(await next(["claude", "codex"])).toBe(made[2]!.id)
    expect(await next(["claude", "codex"])).toBeUndefined()
    expect(await next()).toBe(made[0]!.id)
  })
})

describe("pipeline: one owner request, end to end on the board", () => {
  const P = "shop"
  const REQUEST = "Add a CSV export and a PDF export to the reports page"
  const PRD = [
    "# PRD: exports", "", "## Source *", "", "LIN-42", "", "## Goal *", "", "Exports on the reports page.", "",
    "## Decisions *", "", "- Decided: UTF-8 only.", "", "## Tasks *", "",
    "| id | what | files | after | agent |", "|----|------|-------|-------|-------|",
    "| T1 | CSV export | backend/csv.ts | - | |", "| T2 | PDF export | backend/pdf.ts | - | |", "", "## Log", "",
  ].join("\n")
  const plan: PlanRoutes = {
    routes: { build: { web: "devin-cloud", backend: "claude" }, verify: "claude", review: "codex" },
    order: ["plan", "build", "verify", "review", "learn"],
  }

  let tb: TestBoard
  const host = new FakeHost()
  const runners: Array<Fiber.Fiber<never>> = []
  let root: string

  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
    Effect.runPromise(effect.pipe(Effect.provide(Layer.mergeAll(tb.as(role, opts), ApprovalLive.pipe(Layer.provide(tb.as(role, opts)))))) as Effect.Effect<A, E>)
  const task = (id: string) => as("owner", Board.use((b) => b.task(id as TaskId)))
  /** The sessions started for a task, oldest first. */
  const sessions = (id: string) => host.starts.filter((s) => s.env.AGENT_BOARD_TASK === id)
  const waitFor = async <A>(what: string, get: () => A | undefined | Promise<A | undefined>): Promise<A> => {
    for (let i = 0; i < 1500; i++) {
      const got = await get()
      if (got !== undefined && got !== false) return got
      await Bun.sleep(20)
    }
    throw new Error(`timed out waiting for ${what}`)
  }

  beforeAll(async () => {
    tb = await startBoard([P])
    root = realpathSync(tempDir("ab-pipe-root"))
    const remote = bareRepo()
    await as("owner", Entries.use((e) => e.makeProject(P)))
    await as("owner", Entries.use((e) => e.set({ project: P }, "repo", remote)))
    const set = await phases()
    // No role has a phase: each task's ab.phase picks its prompt, the owner's request's included.
    const agents = agentsWith(set)
    // One runner per role, as `agent-board up` starts them, all on one (fake) host.
    for (const role of ["orchestrator", "implementer", "reviewer"] as const) {
      const config: RunnerConfig = { ...baseConfig, roles: [role], defaultRoot: root, agents, checkEvery: Duration.millis(50) }
      runners.push(Effect.runFork(run.pipe(Effect.provide(Layer.mergeAll(tb.as(role), host.layer, Runner.layer(config), captureLogs().layer)))))
    }
  })
  afterAll(async () => {
    for (const f of runners) await Effect.runPromise(Fiber.interrupt(f))
    tb.close()
  })

  test("plan → approval → two builds in their own worktrees → verify → review, each session with its phase prompt", async () => {
    // The owner's request; Jev's proposal goes in before the orchestrator's task is made.
    const posted = await as("owner", Talk.use((t) => t.request(REQUEST)))
    const jev = Layer.succeed(Classifier, Classifier.of({ propose: () => Effect.succeed(Option.some({ intent: "work" as const, probability: 0.93, project: Option.some(P) })) }))
    await Effect.runPromise(TakeIn.use((i) => i.thread(MessageId.make(posted.id))).pipe(Effect.provide(TakeInLive.pipe(Layer.provide(Layer.merge(tb.boardAs("orchestrator"), jev))))))
    const planTask = posted.id as TaskId

    // Take-in labels the request ab.phase = plan, so the orchestrator's session gets the plan
    // prompt with the owner's words and Jev's line.
    expect((await task(planTask)).labels).toMatchObject({ "ab.phase": "plan", "ab.intent.proposed": `work 0.93 ${P}` })
    const planSession = await waitFor("the plan session", () => sessions(planTask)[0])
    expect(planSession.prompt.startsWith("You are at the plan phase of agent-board.")).toBe(true)
    expect(planSession.prompt).toContain(`<owner_request>\n${REQUEST}\n</owner_request>`)
    expect(planSession.prompt).toContain(`Jev classified this request as work (p 0.93), project ${P}:`)
    expect(planSession.prompt).toContain(`- ${P}`)

    // The plan agent writes the PRD with two Tasks rows and asks once for approval.
    await as("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: "exports", projects: [P] })), { task: planTask })
    const prd = await as("orchestrator", Entries.use((e) => e.doc({ project: P })))
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P }, PRD, prd.version, "first draft")))
    await as("orchestrator", Talk.use((t) => t.ask("Approve the exports plan?", { approval: true })), { task: planTask })
    expect(await as("owner", Board.use((b) => b.listTasks(`p/${P}/work`, { state: "all" })))).toEqual([])

    // The owner approves: one build task per row, each routed to claude (local).
    const approved = await as("owner", Approval.use((a) => a.approve(P, plan)))
    expect(approved.tasks.map((t) => [t.row, t.agent])).toEqual([["T1", "claude"], ["T2", "claude"]])
    const [t1, t2] = approved.tasks.map((t) => t.id) as [TaskId, TaskId]
    // Each build task carries the PRD's ticket, from its Source.
    for (const id of [t1, t2]) expect((await task(id)).labels["ab.ticket"]).toBe("LIN-42")

    // Two build sessions, each in its own worktree, with the PRD and its row in the prompt.
    const checkout = join(root, P)
    for (
      const [id, row, slug] of [
        [t1, "T1 | CSV export | backend/csv.ts | - | claude", "csv-export"],
        [t2, "T2 | PDF export | backend/pdf.ts | - | claude", "pdf-export"],
      ] as const
    ) {
      const build = await waitFor(`build session ${id}`, () => sessions(id)[0])
      const worktree = worktreePath(checkout, id)
      expect(build.cwd).toBe(worktree)
      expect(build.env.AGENT_BOARD_BRANCH).toBe(`lin-42-${slug}-${id}`)
      expect(build.prompt.startsWith("You are at the build phase of agent-board.")).toBe(true)
      expect(build.prompt).toContain(`<task>\n${row}\n</task>`)
      expect(build.prompt).toContain(`<prd>\n${PRD.trim()}\n</prd>`)
      expect(build.prompt).toContain(`You are in ${worktree}, on branch ${build.env.AGENT_BOARD_BRANCH}, cut from origin/HEAD`)
      const labels = await waitFor(`ab.workspace on ${id}`, async () => {
        const l = (await task(id)).labels
        return l["ab.workspace"] === undefined ? undefined : l
      })
      expect(labels).toMatchObject({ "ab.workspace": worktree, "ab.branch": build.env.AGENT_BOARD_BRANCH })
    }
    expect(new Set([t1, t2].map((id) => sessions(id)[0]!.cwd)).size).toBe(2)

    // T1's build is done: its verify task, then its review task, run in T1's worktree.
    const worktree = worktreePath(checkout, t1)
    const branch = sessions(t1)[0]!.env.AGENT_BOARD_BRANCH!
    await as("implementer", Talk.use((t) => t.done("PR https://github.com/acme/shop/pull/7 opened at 4f1c2a9; checks pass")), { project: P, task: t1 })
    for (const [phase, result] of [["verify", "verified"], ["review", "approve"]] as const) {
      const next = await waitFor(`the ${phase} task`, async () =>
        (await as("owner", Board.use((b) => b.listTasks(`p/${P}/work`, { state: "all", labels: { "ab.row": "T1", "ab.phase": phase } }))))[0])
      expect(next.labels).toMatchObject({ "ab.branch": branch, "ab.workspace": worktree })
      const session = await waitFor(`the ${phase} session`, () => sessions(next.id)[0])
      expect(session.cwd).toBe(worktree)
      expect(session.env).toMatchObject({ AGENT_BOARD_WORKSPACE: worktree, AGENT_BOARD_BRANCH: branch, AGENT_BOARD_ROLE: "reviewer" })
      expect(session.prompt.startsWith(`You are at the ${phase} phase of agent-board.`)).toBe(true)
      expect(session.prompt).toContain(`https://github.com/acme/shop/pull/7 at commit 4f1c2a9. You are in ${worktree}, checked out at that commit.`)
      await as("reviewer", Talk.use((t) => t.done(result)), { project: P, task: next.id as TaskId })
    }
    const t1Tasks = await as("owner", Board.use((b) => b.listTasks(`p/${P}/work`, { state: "all", labels: { "ab.row": "T1" } })))
    expect(t1Tasks.map((t) => t.labels["ab.phase"]).sort()).toEqual(["build", "review", "verify"])
  }, 60_000)

  /**
   * One line from the owner, run as A9 runs it: Jev's take-in, a short PRD with Gate: none started
   * without asking, then build → verify → review on their own, each reviewer approving (PRD D5). Ends
   * when the request's closing review is started; returns it, its session and the owner's replies.
   */
  const oneLine = async (line: string, pr: number) => {
    const short = [
      "## Source *", "", "The owner's one-line request.", "", "## Goal *", "", "The README's first line reads right.", "",
      "## Kind *", "", "chore, short", "", "Gate: none (docs only)", "",
      "## Acceptance", "", "- A1. README.md's first line has no typo. Check: head -1 README.md", "",
      "## Tasks *", "", "| id | what | files | after | agent |", "|----|------|-------|-------|-------|",
      "| T1 | Fix the typo | README.md | - | claude |", "", "## Log", "",
    ].join("\n")
    // The owner's one line is the only thing the owner does.
    const posted = await as("owner", Talk.use((t) => t.request(line)))
    const request = posted.id as TaskId
    const jev = Layer.succeed(Classifier, Classifier.of({ propose: () => Effect.succeed(Option.some({ intent: "work" as const, probability: 0.97, project: Option.some(P) })) }))
    await Effect.runPromise(TakeIn.use((i) => i.thread(MessageId.make(posted.id))).pipe(Effect.provide(TakeInLive.pipe(Layer.provide(Layer.merge(tb.boardAs("orchestrator"), jev))))))
    const planSession = await waitFor("the plan session", () => sessions(request)[0])
    expect(planSession.prompt).toContain(`<owner_request>\n${line}\n</owner_request>`)
    expect(planSession.prompt).toContain("`agent-board plan start <project>`")

    // The plan agent sizes it short, writes Gate: none, and starts it without asking.
    await as("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: "README typo", projects: [P] })), { task: request })
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: P, request }, short, 0, "short plan")))
    const started = await as("orchestrator", Approval.use((a) => a.start(P, plan, request)), { task: request })
    expect(started.tasks.map((t) => [t.row, t.agent])).toEqual([["T1", "claude"]])
    const t1 = started.tasks[0]!.id
    expect((await task(t1)).labels).toMatchObject({ "ab.phase": "build", "ab.request": request, "ab.started-by": "orchestrator" })
    // The owner's note: one line in the request's thread, naming the task and how to stop it.
    const note = (await as("owner", Board.use((b) => b.thread(request)))).replies.find((r) => r.id === started.notice)!
    expect(note.text).toBe(`started request #${request} in ${P} without approval (Gate: none, PRD v1): build T1 #${t1} (claude). To stop it: agent-board cancel ${t1}`)
    await as("orchestrator", Talk.use((t) => t.done(`started T1 #${t1}`)), { task: request })

    // Build, verify and review run on their own; the reviewer's approve merges (PRD D5).
    const build = await waitFor("the build session", () => sessions(t1)[0])
    expect(build.prompt.startsWith("You are at the build phase of agent-board.")).toBe(true)
    await as("implementer", Talk.use((t) => t.done(`PR https://github.com/acme/shop/pull/${pr} opened at 9a8b7c6; checks pass`)), { project: P, task: t1 })
    for (const [phase, result] of [["verify", "verified"], ["review", "approve: merged to main at 9a8b7c6"]] as const) {
      const next = await waitFor(`the ${phase} task`, async () =>
        (await as("owner", Board.use((b) => b.listTasks(`p/${P}/work`, { state: "all", labels: { "ab.request": request, "ab.phase": phase, "ab.row": "T1" } }))))[0])
      const session = await waitFor(`the ${phase} session`, () => sessions(next.id)[0])
      expect(session.prompt.startsWith(`You are at the ${phase} phase of agent-board.`)).toBe(true)
      await as("reviewer", Talk.use((t) => t.done(result)), { project: P, task: next.id as TaskId })
    }
    const rows = await as("owner", Board.use((b) => b.listTasks(`p/${P}/work`, { state: "all", labels: { "ab.request": request, "ab.row": "T1" } })))
    expect(rows.map((t) => [t.labels["ab.phase"], t.state]).sort()).toEqual([["build", "completed"], ["review", "completed"], ["verify", "completed"]])

    // The row's review was the request's last: the board starts its closing review (no ab.row).
    const closing = await waitFor("the request's closing review", async () =>
      (await as("owner", Board.use((b) => b.listTasks(`p/${P}/work`, { state: "all", labels: { "ab.request": request, "ab.phase": "review" } }))))
        .find((t) => t.labels["ab.row"] === undefined))
    const closingSession = await waitFor("the closing review session", () => sessions(closing.id)[0])
    expect(closingSession.prompt.startsWith(`You are at the review phase of agent-board, for request #${request} in ${P} only`)).toBe(true)
    return { request, closing, closingSession }
  }

  /** Every reply from the owner in these threads, and every task in the project asked as an owner call. */
  const ownerTouches = async (threads: ReadonlyArray<TaskId>) => {
    const replies = []
    for (const id of threads) replies.push(...(await as("owner", Board.use((b) => b.thread(id)))).replies.filter((r) => r.labels["ab.from"] === "owner"))
    const tasks = [
      ...await as("owner", Board.use((b) => b.listTasks(`p/${P}/work`, { state: "all" }))),
      ...await as("owner", Board.use((b) => b.listTasks(`p/${P}`, { state: "all" }))),
    ]
    return { replies, ownerCalls: tasks.filter((t) => t.labels["ab.owner-call"] !== undefined || t.labels["ab.for"] === "owner") }
  }

  test("A9: a one-line request goes to closed with no owner action: Gate none, plan start, build → verify → review, and the closing review merges without asking (merge = auto)", async () => {
    await as("owner", Entries.use((e) => e.set({ project: P }, "merge", "auto")))
    const { request, closing, closingSession } = await oneLine("Fix the typo in the README's first line", 9)

    // merge = auto: the closing review merges in order without asking the owner, and its prompt says so.
    expect(closing.labels["ab.merge"]).toBe("auto")
    expect(closing.text).toContain("Merge this request's PRs in the tasks' after order without asking the owner, read each merge back, and close the request")
    expect(closing.text).not.toContain("Ask the owner")
    expect(closingSession.prompt).toContain("Your job is to merge them all without asking the owner, and close the loop.")
    expect(closingSession.prompt).toContain("3. Merge in the order the tasks' \"after\" gives.")
    expect(closingSession.prompt).not.toContain("--owner-call")

    // The closing review merges and closes; learn, after it, runs on its own too.
    await as("reviewer", Talk.use((t) => t.done(`merged https://github.com/acme/shop/pull/9; request #${request} closed`)), { project: P, task: closing.id as TaskId })
    expect((await task(closing.id)).state).toBe("completed")
    const learn = (await as("owner", Board.use((b) => b.listTasks(`p/${P}`, { state: "all", labels: { "ab.request": request, "ab.phase": "learn" } }))))[0]!
    await waitFor("the learn session", () => sessions(learn.id)[0])
    await as("orchestrator", Talk.use((t) => t.done("nothing to learn")), { project: P, task: learn.id as TaskId })
    expect((await task(learn.id)).state).toBe("completed")

    // Closed, and nothing ever waited on the owner: no approval, question or owner call, no reply from them.
    const root = (await as("owner", Board.use((b) => b.thread(request)))).root
    expect(root.labels["ab.approval"]).toBeUndefined()
    expect(root.labels["ab.asking"]).toBeUndefined()
    expect((await as("owner", Approval.use((a) => a.pending()))).filter((p) => p.thread === request)).toEqual([])
    const touched = await ownerTouches([request, closing.id as TaskId, learn.id as TaskId])
    expect(touched.replies).toEqual([])
    expect(touched.ownerCalls).toEqual([])
  }, 60_000)

  test("a project with merge = owner still asks: the request's closing review asks the owner once (ask --owner-call) to merge", async () => {
    await as("owner", Entries.use((e) => e.set({ project: P }, "merge", "owner")))
    const { closing, closingSession } = await oneLine("Fix the typo in the README's second line", 10)
    expect(closing.labels["ab.merge"]).toBe("owner")
    expect(closing.text).toContain("Ask the owner once to merge this request's PRs, merge them in order, and close the request")
    expect(closingSession.prompt).toContain("Your job is to ask the owner once to merge them all, merge them on the owner's yes, and close the loop.")
    expect(closingSession.prompt).toContain("`agent-board ask --owner-call`")
    expect(closingSession.prompt).toContain("3. On the owner's yes, merge in the order")
  }, 60_000)
})
