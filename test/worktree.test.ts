/**
 * Build worktrees and time boxes (docs/design/phases.md, "Code, not prompts"): a build session gets
 * its own worktree and branch from the project's checkout (cloned when missing), and every phase's
 * time_box is enforced by the runner. Real git against local repos; the runner against the fakes.
 */
import { describe, expect, test } from "bun:test"
import { existsSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Fiber, Layer, Option, Result } from "effect"
import { TestClock } from "effect/testing"
import { Task } from "@agent-board/protocol"
import {
  type AgentsConfig,
  branchName,
  ensureCheckout,
  ensureWorktree,
  type PhaseSet,
  prepareWorkspace,
  removeWorktree,
  type RunnerConfig,
  run,
  worktreePath,
} from "@agent-board/runner"
import { captureLogs, defaultAgents, FakeBoard, FakeHost, layers, makeTask } from "./support/runner/fakes.ts"
import { cleanEnv, runCli, tempDir } from "./support/cli-board.ts"
import { completed, folderPhases } from "./support/config-folder.ts"
import { platformLayer } from "../packages/cli/src/settings.ts"

const git = (cwd: string, ...args: Array<string>): string => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

let remote: string | undefined

/**
 * A bare repo with one commit on main, standing in for the project's remote. Made once per file and
 * shared: the tests only clone and fetch from it, and each git process costs time (see GIT_WORK).
 */
const bareRepo = (): string => {
  if (remote !== undefined) return remote
  const root = realpathSync(tempDir("ab-wt-remote"))
  const seed = join(root, "seed")
  git(root, "init", "--quiet", "-b", "main", seed)
  writeFileSync(join(seed, "README.md"), "hello\n")
  git(seed, "add", ".")
  git(seed, "commit", "--quiet", "-m", "first")
  git(root, "clone", "--quiet", "--bare", seed, join(root, "remote.git"))
  remote = join(root, "remote.git")
  return remote
}

/**
 * The timeout of a test that runs real git: each test starts 10-20 git processes, and on a Mac with
 * endpoint security (here SentinelOne and Kandji) a process start sometimes takes ~0.5 s, more under
 * a full `bun test`, so bun's 5 s default is too tight. The git itself takes milliseconds.
 */
const GIT_WORK = 30_000

/** A checkout of the bare repo, under its own temp folder (so its worktrees land there too). */
const checkoutOf = (remote: string): string => {
  const root = realpathSync(tempDir("ab-wt-work"))
  const path = join(root, "suppco")
  git(root, "clone", "--quiet", remote, path)
  return path
}

const run_ = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(effect))

const task = (brief: string, id = "412") => makeTask(id, "implementer", "suppco", brief)

describe("worktree: branch names", () => {
  test("a ticket in the brief and a PRD Tasks row give <ticket>-<slug of what>", () => {
    expect(branchName(task("T2 | LIN-123 Accept a frequency on add-to-cart | backend: cart/* | after: none | agent: claude")))
      .toBe("lin-123-accept-a-frequency-on-add-to-cart-412")
  })

  test("a #123 ticket in a plain brief uses its first line", () => {
    expect(branchName(task("Fix the export retry (#88)\nmore detail"))).toBe("ab-88-fix-the-export-retry-412")
  })

  test("no ticket: ab-<task id>", () => {
    expect(branchName(task("T2 | Accept a frequency on add-to-cart | backend | none | claude"))).toBe("ab-412")
  })

  test("a ticket the board records on the task (label ab.ticket) wins", () => {
    const labelled = Object.assign(new Task({ ...task("T2 | Accept a frequency | x | y | z") }), { labels: { "ab.ticket": "SUP-9" } })
    expect(branchName(labelled)).toBe("sup-9-accept-a-frequency-412")
  })

  test("the slug is cut to 48 characters", () => {
    const name = branchName(task(`LIN-1 ${"word ".repeat(30)}`))
    expect(name.length).toBeLessThanOrEqual("lin-1-".length + 48 + "-412".length)
    expect(name).not.toMatch(/-$/)
  })
})

describe("worktree: checkout, worktree and cleanup", () => {
  test("a missing checkout is cloned from the repo setting (a local bare repo)", async () => {
    const remote = bareRepo()
    const path = join(realpathSync(tempDir("ab-wt-clone")), "suppco")
    expect(Result.isSuccess(await run_(ensureCheckout(path, remote)))).toBe(true)
    expect(existsSync(join(path, "README.md"))).toBe(true)
    // Already there: kept as it is.
    expect(Result.isSuccess(await run_(ensureCheckout(path, undefined)))).toBe(true)
  }, GIT_WORK)

  test("a missing checkout with no repo setting fails with why", async () => {
    const path = join(realpathSync(tempDir("ab-wt-none")), "suppco")
    const out = await run_(ensureCheckout(path, undefined))
    expect(Result.isFailure(out) && out.failure.reason).toContain("no repo setting")
  })

  test("the task gets a worktree beside the checkout on a new branch; a later session gets the same one back", async () => {
    const checkout = checkoutOf(bareRepo())
    const t = task("T2 | LIN-7 Add retry | x | y | z")
    const made = await run_(ensureWorktree(checkout, t))
    if (Result.isFailure(made)) throw new Error(made.failure.reason)
    expect(made.success.path).toBe(join(checkout, "..", ".worktrees", "suppco", "ab-412"))
    expect(made.success.branch).toBe("lin-7-add-retry-412")
    expect(git(made.success.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("lin-7-add-retry-412")
    expect(existsSync(join(made.success.path, "README.md"))).toBe(true)
    // The main checkout stays on its branch.
    expect(git(checkout, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main")
    const again = await run_(ensureWorktree(checkout, t))
    // The same worktree and branch back; no base, since nothing was cut now.
    const { base, ...kept } = made.success
    expect(base).toBe("origin/HEAD")
    expect(Result.isSuccess(again) && again.success).toEqual(kept)
  }, GIT_WORK)

  test("two tasks with the same ticket and title, at once, each get their own worktree and branch", async () => {
    const checkout = checkoutOf(bareRepo())
    const [a, b] = await Effect.runPromise(Effect.all([
      Effect.result(ensureWorktree(checkout, makeTask("1", "implementer", "suppco", "LIN-5 Fix login"))),
      Effect.result(ensureWorktree(checkout, makeTask("2", "implementer", "suppco", "LIN-5 Fix login"))),
    ], { concurrency: "unbounded" }))
    if (Result.isFailure(a!)) throw new Error(a.failure.reason)
    if (Result.isFailure(b!)) throw new Error(b.failure.reason)
    expect([a.success.branch, b.success.branch]).toEqual(["lin-5-fix-login-1", "lin-5-fix-login-2"])
    expect(a.success.path).not.toBe(b.success.path)
    // The same task again: the same worktree and branch back.
    const again = await run_(ensureWorktree(checkout, makeTask("1", "implementer", "suppco", "LIN-5 Fix login")))
    const { base: _base, ...keptA } = a.success
    expect(Result.isSuccess(again) && again.success).toEqual(keptA)
  }, GIT_WORK)

  test("prepareWorkspace clones the checkout, then adds the worktree", async () => {
    const remote = bareRepo()
    const checkout = join(realpathSync(tempDir("ab-wt-prep")), "suppco")
    const made = await run_(prepareWorkspace({ checkout, repo: remote, task: task("brief") }))
    if (Result.isFailure(made)) throw new Error(made.failure.reason)
    expect(existsSync(join(checkout, "README.md"))).toBe(true)
    expect(made.success.branch).toBe("ab-412")
    expect(git(made.success.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("ab-412")
  }, GIT_WORK)

  test("removeWorktree removes the task's worktree and never the main checkout", async () => {
    const checkout = checkoutOf(bareRepo())
    const made = await run_(ensureWorktree(checkout, task("brief")))
    if (Result.isFailure(made)) throw new Error(made.failure.reason)
    const removed = await run_(removeWorktree(checkout, "412"))
    expect(Result.isSuccess(removed) && removed.success).toBe(true)
    expect(existsSync(made.success.path)).toBe(false)
    expect(existsSync(join(checkout, "README.md"))).toBe(true)
    expect(git(checkout, "worktree", "list")).not.toContain("ab-412")
    // The branch stays (the project's review merged it; deleting it is the remote's business).
    expect(git(checkout, "branch", "--list", "ab-412")).toContain("ab-412")
    // None left: nothing to do.
    const none = await run_(removeWorktree(checkout, "412"))
    expect(Result.isSuccess(none) && none.success).toBe(false)
    expect(worktreePath(checkout, "412")).not.toBe(checkout)
  }, GIT_WORK)
})

describe("worktree: agent-board worktree remove", () => {
  test("removes the task's worktree from the named checkout and leaves the checkout", async () => {
    const checkout = checkoutOf(bareRepo())
    const made = await run_(ensureWorktree(checkout, task("brief")))
    if (Result.isFailure(made)) throw new Error(made.failure.reason)
    const home = realpathSync(tempDir("ab-wt-home"))
    const env = cleanEnv({ HOME: home, XDG_CONFIG_HOME: join(home, ".config") })
    const r = await runCli(["worktree", "remove", "412", "--checkout", checkout], { env, cwd: home })
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout.trim()).toBe(`removed ${made.success.path}`)
    expect(existsSync(made.success.path)).toBe(false)
    expect(existsSync(join(checkout, "README.md"))).toBe(true)
    const again = await runCli(["worktree", "remove", "412", "--checkout", checkout], { env, cwd: home })
    expect(again.stdout.trim()).toBe(`no worktree for task 412 at ${made.success.path}`)
  }, GIT_WORK)
})

describe("worktree: the runner", () => {
  const phases = () => folderPhases(completed(tempDir("ab-wt-phases")))

  /** The agents config with roles on phases, and phases whose time boxes are overridden. */
  const agentsWith = (set: PhaseSet, roles: Record<string, { phase: string }>, boxes: Record<string, string> = {}): () => Effect.Effect<AgentsConfig> => {
    const overridden: PhaseSet = {
      ...set,
      phases: Object.fromEntries(Object.entries(set.phases).map(([name, phase]) => [
        name,
        boxes[name] === undefined ? phase : { ...phase, config: { ...phase.config, time_box: boxes[name]! } },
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

  /** Wait, in real time, for git work the runner does outside the test clock. */
  const until = (done: () => boolean) =>
    Effect.promise(async () => {
      for (let i = 0; i < 2500 && !done(); i++) await Bun.sleep(10)
    })

  test("a build session starts in its own worktree on its branch, cloning the missing checkout; env and prompt carry both", async () => {
    const remote = bareRepo()
    const checkout = join(realpathSync(tempDir("ab-wt-run")), "suppco")
    const board = new FakeBoard()
    const host = new FakeHost()
    const row = "T2 | Accept a frequency on add-to-cart | backend: cart/* | after: none | agent: claude"
    board.add(makeTask("412", "implementer", "suppco", row))
    board.resolved = () => ({ settings: { repo: remote }, workingDirectory: Option.some(checkout), roleDescription: Option.none(), notes: [] })
    const agents = agentsWith(await phases(), { implementer: { phase: "build" } })
    await withRunner(board, host, until(() => host.starts.length > 0), { agents })

    const worktree = join(checkout, "..", ".worktrees", "suppco", "ab-412")
    expect(host.starts).toHaveLength(1)
    const spec = host.starts[0]!
    expect(spec.cwd).toBe(worktree)
    expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("ab-412")
    expect(git(checkout, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main")
    expect(spec.env.AGENT_BOARD_WORKSPACE).toBe(worktree)
    expect(spec.env.AGENT_BOARD_BRANCH).toBe("ab-412")
    expect(spec.prompt.startsWith("You are at the build phase of agent-board.")).toBe(true)
    expect(spec.prompt).toContain(`<task>\n${row}\n</task>`)
    expect(spec.prompt).toContain(`You are in ${worktree}, on branch ab-412, cut from origin/HEAD for this task.`)
    expect(board.calls.started[0]!.where).toContain(`worktree ${worktree} on ab-412`)
  }, GIT_WORK)

  test("a build session with no checkout and no repo setting fails its task with why, and starts nothing", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("412", "implementer", "suppco"))
    const missing = join(realpathSync(tempDir("ab-wt-missing")), "suppco")
    board.resolved = () => ({ settings: {}, workingDirectory: Option.some(missing), roleDescription: Option.none(), notes: [] })
    const agents = agentsWith(await phases(), { implementer: { phase: "build" } })
    await withRunner(board, host, until(() => board.calls.fail.length > 0), { agents })
    expect(host.starts).toHaveLength(0)
    expect(board.calls.fail[0]!.reason).toContain("no repo setting")
   }, 30_000)

  test("a non-build session keeps today's cwd: the checkout, no worktree, no workspace env", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("9", "reviewer", "suppco"))
    board.resolved = () => ({ settings: {}, workingDirectory: Option.some("/srv/suppco"), roleDescription: Option.none(), notes: [] })
    const agents = agentsWith(await phases(), { reviewer: { phase: "review" } })
    await withRunner(board, host, TestClock.adjust("1 second"), { agents })
    expect(host.starts[0]!.cwd).toBe("/srv/suppco")
    expect(host.starts[0]!.env.AGENT_BOARD_WORKSPACE).toBeUndefined()
  })

  test("the time box fires: at the limit the session is stopped and the task failed with \"time box\" and timed-out", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("9", "reviewer", "suppco"))
    const agents = agentsWith(await phases(), { reviewer: { phase: "review" } }, { review: "2m" })
    const lines = await withRunner(board, host, Effect.gen(function*() {
      yield* TestClock.adjust("119 seconds")
      expect(host.stops).toEqual([])
      expect(board.calls.fail).toEqual([])
      yield* TestClock.adjust("2 seconds")
    }), { agents })
    expect(host.stops).toEqual(["suppco-9-reviewer"])
    expect(board.calls.fail).toHaveLength(1)
    expect(board.calls.fail[0]!.reason).toMatch(/^time box: the review phase's time box of 2m ran out/)
    expect(board.calls.fail[0]!.timedOut).toBe("2m")
    expect(board.state("9")).toBe("failed")
    expect(lines.some((l) => l.message === "timed out")).toBe(true)
  })

  test("a session that finishes in time is unaffected by its time box", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("9", "reviewer", "suppco"))
    const agents = agentsWith(await phases(), { reviewer: { phase: "review" } }, { review: "2m" })
    await withRunner(board, host, Effect.gen(function*() {
      yield* TestClock.adjust("30 seconds")
      board.set("9", "done")
      yield* TestClock.adjust("5 minutes")
    }), { agents })
    expect(board.calls.fail).toEqual([])
    expect(board.state("9")).toBe("done")
    expect(host.starts).toHaveLength(1)
  })

  test("a role with no phase has no clock: past any phase's time box it keeps running", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("9", "reviewer", "suppco"))
    const agents = agentsWith(await phases(), {}, { review: "1m" })
    await withRunner(board, host, TestClock.adjust("10 minutes"), { agents })
    expect(board.calls.fail).toEqual([])
    expect(host.stops).toEqual([])
    expect(board.state("9")).toBe("claimed")
  })

  test("the phase the board records on the task (label ab.phase) wins over the role's", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(Object.assign(new Task({ ...makeTask("9", "reviewer", "suppco") }), { labels: { "ab.phase": "verify" } }))
    const agents = agentsWith(await phases(), { reviewer: { phase: "review" } }, { review: "10m", verify: "1m" })
    await withRunner(board, host, TestClock.adjust("90 seconds"), { agents })
    expect(board.calls.fail[0]?.reason).toMatch(/^time box: the verify phase's time box of 1m/)
  })
})
