/**
 * The runner against fakes: an in-memory board, a recording host, and a TestClock. No real board,
 * no real processes.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Layer, Option, Semaphore } from "effect"
import { TestClock } from "effect/testing"
import { BoardError, Orphan, RecordedSession, Task, TaskId } from "@agent-board/protocol"
import { type Host, HostError, run, Runner, type RunnerConfig } from "@agent-board/runner"
import { baseConfig, captureLogs, defaultAgents, FakeBoard, FakeHost, layers, makeTask, note, type Overrides } from "./support/runner/fakes.ts"

/** Start the runner, run the body, then interrupt the runner. Returns the captured log lines. */
const withRunner = async (
  board: FakeBoard,
  host: FakeHost,
  body: Effect.Effect<void>,
  config: Partial<RunnerConfig> = {},
  overrides: Overrides = {},
) => {
  const logs = captureLogs()
  await Effect.gen(function*() {
    const runner = yield* Effect.forkChild(run)
    yield* TestClock.adjust("10 millis")
    yield* body.pipe(Effect.ensuring(Fiber.interrupt(runner)))
  }).pipe(
    Effect.provide(Layer.mergeAll(layers(board, host, config, overrides), logs.layer, TestClock.layer())),
    Effect.runPromise,
  )
  return logs.lines
}

const seconds = (n: number) => TestClock.adjust(`${n} seconds`)

describe("runner: closed projects", () => {
  test("a project closed on the board is closed in the host, once; one the board never listed is left alone", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.projects = ["keep"]
    board.closedProjects = ["gone"]
    host.open = ["keep", "gone", "unlisted"]
    await withRunner(board, host, seconds(150), { roles: ["lead"] })
    expect(host.closed).toEqual(["gone"])
  })

  test("only a runner serving leads closes projects", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    host.open = ["gone"]
    board.closedProjects = ["gone"]
    await withRunner(board, host, seconds(150), { roles: ["implementer"] })
    expect(host.closed).toEqual([])
  })
})

describe("runner: one task", () => {
  test("a ready task starts exactly one session with the right spec and one start line", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("412", "implementer", "suppco", "Add retry to the export job."), [
      { from: "lead", text: "answer: 3 times, 2 s apart" },
    ])
    board.resolved = () => ({
      settings: { "implementer.model": "opus" },
      workingDirectory: Option.some("/srv/suppco"),
      roleDescription: Option.some("ORG implementer description."),
      notes: [note("n1", "Run the full test suite before done.", "implementer"), note("n2", "Only for reviewers.", "reviewer")],
    })
    const lines = await withRunner(board, host, seconds(60))

    expect(host.starts).toHaveLength(1)
    const spec = host.starts[0]!
    expect(spec.name).toBe("suppco-412-implementer")
    expect(spec.cwd).toBe("/srv/suppco")
    // The built-in claude harness's args: the PreToolUse hooks that deny AskUserQuestion and vb or HTTP to the board.
    expect(spec.command.slice(0, 4)).toEqual(["claude", "--model", "opus", "--settings"])
    expect(spec.command).toHaveLength(5)
    expect(JSON.parse(spec.command[4]!).hooks.PreToolUse.map((h: { matcher: string }) => h.matcher)).toEqual(["AskUserQuestion", "Bash"])
    expect(spec.env).toEqual({
      AGENT_BOARD_ROLE: "implementer",
      AGENT_BOARD_PROJECT: "suppco",
      AGENT_BOARD_TASK: "412",
      AGENT_BOARD_MACHINE: "mac-1",
    })
    const order = ["AGENT_BOARD_TASK=412", "ORG implementer description.", "Run the full test suite before done.",
      "Add retry to the export job.", "answer: 3 times, 2 s apart"].map((s) => spec.prompt.indexOf(s))
    expect(order.every((p) => p >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(spec.prompt).not.toContain("Only for reviewers.")
    expect(spec.prompt).not.toContain("DEFAULT implementer")

    expect(board.calls.started).toEqual([{ task: "412", where: `fake · fake tab "suppco-412-implementer"` }])
    expect(lines.filter((l) => l.message === "started")).toHaveLength(1)
    expect(lines.filter((l) => l.message === "claimed")).toHaveLength(1)
    expect(lines.some((l) => JSON.stringify(l).includes("token-for"))).toBe(false)
  })

  test("a working directory saved under the machine's former name gets one hint, not a migration", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("412", "implementer", "suppco", "One."))
    board.add(makeTask("413", "implementer", "suppco", "Two."))
    board.resolved = () => ({
      settings: { "working_directory.kevin-pruett": "/srv/old" },
      workingDirectory: Option.none(),
      roleDescription: Option.none(),
      notes: [],
    })
    const lines = await withRunner(board, host, seconds(60), { formerMachine: "kevin-pruett" })
    expect(host.starts.length).toBeGreaterThan(0)
    expect(host.starts.every((s) => s.cwd !== "/srv/old")).toBe(true)
    const hints = lines.filter((l) => String(l.message).includes("working_directory.kevin-pruett is set"))
    expect(hints).toHaveLength(1)
    expect(String(hints[0]!.message)).toContain("agent-board setting set working_directory.mac-1 /srv/old --project suppco")
  })

  test("the agents config wins: its template, role prompt, model and env; $NAME values stay out of the prompt", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("412", "implementer", "suppco", "Add retry."))
    board.resolved = () => ({
      settings: { "implementer.model": "opus" },
      workingDirectory: Option.some("/srv/suppco"),
      roleDescription: Option.some("ORG implementer description."),
      notes: [],
    })
    const agents = () =>
      Effect.succeed({
        file: {
          ...defaultAgents.file,
          harnesses: { claude: { command: ["claude"] } },
          models: { sonnet: { harness: "claude", id: "claude-sonnet-5-5" } },
          roles: { implementer: { model: "sonnet", env: { X: "1", KEY: "$SECRET_KEY" } } },
        },
        prompts: { implementer: "LOCAL role." },
        template: "MINE {{role_prompt}} {{env}} {{task}}",
      })
    await withRunner(board, host, seconds(60), { agents, hostEnv: { SECRET_KEY: "s3cret-value" } })
    const spec = host.starts[0]!
    expect(spec.command).toEqual(["claude", "--model", "claude-sonnet-5-5"])
    expect(spec.env.X).toBe("1")
    expect(spec.env.KEY).toBe("s3cret-value")
    expect(spec.prompt).toContain("KEY=[hidden]")
    expect(spec.prompt).not.toContain("s3cret-value")
    expect(spec.prompt.startsWith("MINE LOCAL role.")).toBe(true)
    expect(spec.prompt).toContain("X=1")
    expect(spec.prompt).not.toContain("ORG implementer")
    expect(spec.followUp).toContain("--task 412")
  })

  test("with no org role description the built-in default is used, and the default directory is named", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("9", "reviewer", "suppco"))
    await withRunner(board, host, seconds(1))

    const spec = host.starts[0]!
    expect(spec.prompt).toContain("DEFAULT reviewer description.")
    expect(spec.cwd).toBe("/home/me/work/suppco")
    expect(board.calls.started[0]!.where).toBe(
      `fake · fake tab "suppco-9-reviewer" · default directory /home/me/work/suppco`,
    )
  })

  for (const closed of ["completed", "blocked", "waiting"] as const) {
    test(`when the task becomes ${closed}, the session is stopped once and nothing is failed`, async () => {
      const board = new FakeBoard()
      const host = new FakeHost()
      board.add(makeTask("1", "implementer", "suppco"))
      await withRunner(board, host, Effect.gen(function*() {
        yield* seconds(30)
        board.set("1", closed)
        yield* seconds(120)
      }))
      expect(host.stops).toEqual(["suppco-1-implementer"])
      expect(board.calls.fail).toEqual([])
    })
  }

  test("a session that exits while its task is held fails the task with the exit code", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "suppco"))
    await withRunner(board, host, Effect.gen(function*() {
      yield* seconds(20)
      host.exit("suppco-1-implementer", 137)
      yield* seconds(120)
    }))
    expect(board.calls.fail).toHaveLength(1)
    expect(board.calls.fail[0]!.reason).toContain("137")
    expect(host.stops).toEqual([])
  })

  test("renew is called on each check while running, and never after the task closes", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "suppco"))
    let renewsWhenClosed = -1
    await withRunner(board, host, Effect.gen(function*() {
      yield* seconds(1) // first check, right after start
      expect(board.calls.renew).toHaveLength(1)
      for (let i = 2; i <= 4; i++) {
        yield* seconds(15)
        expect(board.calls.renew).toHaveLength(i)
      }
      board.set("1", "completed")
      renewsWhenClosed = board.calls.renew.length
      yield* seconds(300)
    }))
    expect(board.calls.renew).toHaveLength(renewsWhenClosed)
  })

  test("a failed start fails the task with the reason, and the runner goes on to other tasks", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    host.startFailures = 1
    board.add(makeTask("1", "implementer", "suppco"))
    board.add(makeTask("2", "implementer", "suppco"))
    const lines = await withRunner(board, host, seconds(5))
    expect(board.calls.release).toEqual([])
    expect(board.calls.fail).toHaveLength(1)
    expect(board.calls.fail[0]!.task).toBe("1")
    expect(board.calls.fail[0]!.reason).toContain("could not start a session")
    expect(board.calls.fail[0]!.reason).toContain("no such directory")
    expect(board.state("1")).toBe("failed")
    expect(host.starts.map((s) => s.name)).toEqual(["suppco-2-implementer"])
    expect(lines.find((l) => l.message === "failed")?.annotations.reason).toContain("no such directory")
  })

  test("a BoardError from state on one check does not end supervision", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "suppco"))
    await withRunner(board, host, Effect.gen(function*() {
      yield* seconds(1)
      board.stateFailures.set("1", 1)
      yield* seconds(15) // this check fails
      yield* seconds(5) // retried after backoff
      const renews = board.calls.renew.length
      yield* seconds(15)
      expect(board.calls.renew.length).toBeGreaterThan(renews)
      board.set("1", "completed")
      yield* seconds(30)
    }))
    expect(host.stops).toEqual(["suppco-1-implementer"])
  })

  test("the served projects are passed to Claims.next; a task in another project is not claimed", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "other"))
    await withRunner(board, host, seconds(5), { projects: ["suppco"] })
    expect(board.calls.nextProjects.every((p) => p?.join() === "suppco")).toBe(true)
    expect(host.starts).toEqual([])
    expect(board.state("1")).toBe("ready")
  })

  test("with no project limit, Claims.next gets no projects", async () => {
    const board = new FakeBoard()
    await withRunner(board, new FakeHost(), seconds(2))
    expect(board.calls.nextProjects.every((p) => p === undefined)).toBe(true)
  })
})

describe("runner: races and partial failures", () => {
  test("a host error that echoes the session env has no token to leak: the env carries none", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    const lines = await withRunner(board, host, seconds(30), {}, {
      host: (s) => ({
        ...s,
        start: (spec) =>
          Effect.fail(
            new HostError({ host: "fake", operation: "start", reason: `spawn failed with env ${JSON.stringify(spec.env)}` }),
          ),
      }),
    })
    expect(board.calls.fail[0]!.reason).toContain("AGENT_BOARD_ROLE")
    expect(JSON.stringify(board.calls.fail)).not.toContain("token-for-")
    expect(JSON.stringify(lines)).not.toContain("token-for-")
  })

  test("a host whose start line echoes the token has it redacted before it is posted", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    await withRunner(board, host, seconds(5), {}, {
      host: (s) => ({
        ...s,
        start: (spec) => s.start(spec).pipe(Effect.map((h) => ({ ...h, where: `${h.where} token-for-${spec.env.AGENT_BOARD_ROLE}` }))),
      }),
    })
    expect(board.calls.started[0]!.where).not.toContain("token-for-")
  })

  /** A host whose status call sees the task close (and optionally the session exit) mid-check. */
  const closeDuringStatus = (board: FakeBoard, host: FakeHost, exit: boolean) => {
    const state = { armed: false, renewsAtClose: -1 }
    const overrides: Overrides = {
      host: (s) => ({
        ...s,
        status: (h) =>
          Effect.suspend(() => {
            if (state.armed) {
              state.armed = false
              board.set("1", "completed")
              if (exit) host.exit(h.id, 0)
              state.renewsAtClose = board.calls.renew.length
            }
            return s.status(h)
          }),
      }),
    }
    return { state, overrides }
  }

  test("a task that completes while the host is asked for status is not failed", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    const race = closeDuringStatus(board, host, true)
    await withRunner(board, host, Effect.gen(function*() {
      race.state.armed = true
      yield* seconds(60)
    }), {}, race.overrides)
    expect(board.calls.fail).toEqual([])
    expect(board.state("1")).toBe("completed")
    expect(host.stops).toEqual(["p-1-implementer"])
  })

  test("a task that completes while the host is asked for status is not renewed", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    const race = closeDuringStatus(board, host, false)
    await withRunner(board, host, Effect.gen(function*() {
      race.state.armed = true
      yield* seconds(60)
    }), {}, race.overrides)
    expect(host.stops).toEqual(["p-1-implementer"])
    expect(board.calls.renew).toHaveLength(race.state.renewsAtClose)
  })

  test("a start line that commits but loses its reply is posted once", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    let lose = true
    await withRunner(board, host, seconds(60), {}, {
      claims: (s) => ({
        ...s,
        started: (claim, where) =>
          s.started(claim, where).pipe(Effect.andThen(Effect.suspend(() => {
            if (!lose) return Effect.void
            lose = false
            return Effect.fail(new BoardError({ operation: "started", reason: "response lost after commit" }))
          }))),
      }),
    })
    expect(host.starts).toHaveLength(1)
    expect(board.calls.started).toHaveLength(1)
  })

  test("a start line that keeps failing is tried once, and the session is still supervised", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    let attempts = 0
    await withRunner(board, host, seconds(300), {}, {
      claims: (s) => ({
        ...s,
        started: () => Effect.suspend(() => {
          attempts++
          return Effect.fail(new BoardError({ operation: "started", reason: "board unreachable" }))
        }),
      }),
    })
    expect(attempts).toBe(1)
    expect(host.starts).toHaveLength(1)
    expect(board.calls.renew.length).toBeGreaterThan(0)
    expect(board.calls.release).toEqual([])
    expect(board.calls.fail).toEqual([])
  })

  test("an exception while building the prompt releases the claim, and the runner carries on", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    let threw = false
    const file = defaultAgents.file
    const roles = {
      ...file.prompt?.roles,
      get implementer(): string {
        if (threw) return "DEFAULT implementer description."
        threw = true
        throw new Error("role lookup threw")
      },
    }
    await withRunner(board, host, seconds(60), {
      agents: () => Effect.succeed({ file: { ...file, prompt: { ...file.prompt, roles } }, prompts: {} }),
    })
    expect(board.calls.release).toEqual(["1"])
    expect(host.starts).toHaveLength(1)
    expect(board.state("1")).toBe("claimed")
  })
})

describe("runner: many tasks", () => {
  test("with a limit of 2 and 3 ready tasks, at most 2 run; the third starts when one finishes", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    for (const id of ["1", "2", "3"]) board.add(makeTask(id, "implementer", "suppco"))
    await withRunner(board, host, Effect.gen(function*() {
      yield* seconds(60)
      expect(host.starts.map((s) => s.name)).toEqual(["suppco-1-implementer", "suppco-2-implementer"])
      expect(board.state("3")).toBe("ready")
      board.set("1", "completed")
      yield* seconds(30)
      expect(host.starts.map((s) => s.name)).toEqual([
        "suppco-1-implementer",
        "suppco-2-implementer",
        "suppco-3-implementer",
      ])
      expect(host.running()).toHaveLength(2)
    }), { maxSessions: 2 })
  })

  test("one session failing does not stop the others", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    for (const id of ["1", "2"]) board.add(makeTask(id, "implementer", "suppco"))
    await withRunner(board, host, Effect.gen(function*() {
      yield* seconds(1)
      host.exit("suppco-1-implementer", 1)
      yield* seconds(30)
      const renews = board.calls.renew.filter((t) => t === "2").length
      yield* seconds(30)
      expect(board.calls.renew.filter((t) => t === "2").length).toBeGreaterThan(renews)
    }))
    expect(board.calls.fail.map((f) => f.task)).toEqual(["1"])
  })

  test("interrupting the runner stops claiming and leaves sessions running", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "suppco"))
    const logs = captureLogs()
    await Effect.gen(function*() {
      const runner = yield* Effect.forkChild(run)
      yield* seconds(30)
      yield* Fiber.interrupt(runner)
      const nexts = board.calls.next
      const renews = board.calls.renew.length
      board.add(makeTask("2", "implementer", "suppco"))
      yield* seconds(120)
      expect(board.calls.next).toBe(nexts)
      expect(board.calls.renew).toHaveLength(renews)
    }).pipe(
      Effect.provide(Layer.mergeAll(layers(board, host), logs.layer, TestClock.layer())),
      Effect.runPromise,
    )
    expect(host.running()).toEqual(["suppco-1-implementer"])
    expect(host.stops).toEqual([])
    expect(board.calls.fail).toEqual([])
    expect(board.calls.release).toEqual([])
    expect(board.state("2")).toBe("ready")
  })
})

describe("runner: time limits, lapsed leases and sessions left by an earlier runner", () => {
  test("a session past the time limit is stopped and its task given back, not failed: a line in its thread, and the next session takes it", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    const lines = await withRunner(board, host, seconds(100), { sessionLimit: "60 seconds" })
    expect(host.stops).toEqual(["p-1-implementer"])
    expect(board.calls.fail).toEqual([])
    expect(board.calls.restart).toHaveLength(1)
    const line = board.calls.restart[0]!.line
    expect(line).toMatch(/^restarted · session stopped after running \d+ seconds, past the limit of 60 seconds; the task is ready again for the next session \(restart 1 of 3\)$/)
    expect(board.tasks.get("1")!.messages.map((m) => m.text)).toContain(line)
    expect(host.starts).toHaveLength(2)
    expect(host.starts[1]!.name).toBe("p-1-implementer")
    expect(board.state("1")).toBe("claimed")
    expect(lines.some((l) => l.message === "restarted")).toBe(true)
  })

  test("a standing session past the limit (its stop leaves it running) gets its task again, not failed", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "lead", "p"))
    // A standing session outlives each of its tasks: stopping it leaves it running.
    const standing = (s: Host["Service"]): Host["Service"] => ({ ...s, stop: (h) => Effect.sync(() => void host.stops.push(h.id)) })
    await withRunner(board, host, seconds(100), { roles: ["lead"], sessionLimit: "60 seconds" }, { host: standing })
    expect(board.calls.fail).toEqual([])
    expect(board.calls.restart.map((r) => r.task)).toEqual(["1"])
    expect(host.starts.map((spec) => spec.name)).toEqual(["p-1-lead", "p-1-lead"])
    expect(host.running()).toEqual(["p-1-lead"])
    expect(board.state("1")).toBe("claimed")
  })

  test("an ask survives the limit: the asker stays waiting, and the ask its answerer ran out on is ready for the next answerer", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    board.set("1", "waiting") // its session asked, and ended
    board.add(new Task({ ...makeTask("2", "lead", "p"), kind: "ask", from: "implementer", parent: Option.some(TaskId.make("1")) }))
    await withRunner(board, host, Effect.gen(function*() {
      yield* seconds(80)
      expect(board.calls.restart.map((r) => r.task)).toEqual(["2"])
      expect(board.state("1")).toBe("waiting")
      yield* seconds(20)
    }), { roles: ["implementer", "lead"], sessionLimit: "60 seconds" })
    expect(board.calls.fail).toEqual([])
    expect(board.state("1")).toBe("waiting")
    expect(board.state("2")).toBe("claimed")
    expect(host.starts.map((spec) => spec.name)).toEqual(["p-2-lead", "p-2-lead"])
  })

  test("after 3 limit restarts in a row, the next session past the limit fails the task with the reason", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    const lines = await withRunner(board, host, seconds(600), { sessionLimit: "60 seconds" })
    expect(board.calls.restart.map((r) => r.line.match(/restart \d of 3/)![0])).toEqual(["restart 1 of 3", "restart 2 of 3", "restart 3 of 3"])
    expect(host.starts).toHaveLength(4)
    expect(board.calls.fail).toHaveLength(1)
    expect(board.calls.fail[0]!.reason).toMatch(
      /^session stopped after running \d+ seconds, past the limit of 60 seconds, after 3 restarts in a row past the limit$/,
    )
    expect(board.state("1")).toBe("failed")
    expect(lines.some((l) => l.message === "failed")).toBe(true)
  })

  test("limitRestarts sets how many: with 1, the second session past the limit fails the task", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    await withRunner(board, host, seconds(300), { sessionLimit: "60 seconds", limitRestarts: 1 })
    expect(board.calls.restart).toHaveLength(1)
    expect(board.calls.fail).toHaveLength(1)
    expect(host.starts).toHaveLength(2)
  })

  test("a session that parks the task (ask) starts the count of restarts in a row again", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    await withRunner(board, host, Effect.gen(function*() {
      yield* seconds(80)
      expect(board.restarts.get("1")).toBe(1)
      board.set("1", "waiting") // the second session asks
      yield* seconds(20)
      expect(board.calls.resetRestarts).toEqual(["1"])
      expect(board.restarts.get("1")).toBeUndefined()
    }), { sessionLimit: "60 seconds" })
    expect(board.calls.fail).toEqual([])
  })

  test("a restart whose claim lapsed meanwhile claims the task again and restarts it once", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    let refused = 0
    const lines = await withRunner(board, host, Effect.gen(function*() {
      yield* seconds(62) // past the check at 60 s, before the one at 75 s that finds the limit
      board.expired.add("1") // the board says the claim is over, but the task still shows as claimed
      yield* seconds(14)
    }), { sessionLimit: "60 seconds" }, {
      claims: (s) => ({
        ...s,
        restart: (claim, line) =>
          board.expired.has(claim.task.id)
            ? Effect.sync(() => refused++).pipe(Effect.andThen(Effect.fail(new BoardError({ operation: "release", reason: "this claim is over", code: "claim_lost" }))))
            : s.restart(claim, line),
      }),
    })
    expect(refused).toBe(1)
    expect(lines.some((l) => l.message === "reclaimed")).toBe(true)
    expect(board.calls.restart).toHaveLength(1)
    expect(board.calls.fail).toEqual([])
  })

  test("a lease that lapses while the session runs is claimed again for it: the session is neither stopped nor started twice", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    await withRunner(board, host, Effect.gen(function*() {
      yield* seconds(1)
      board.lapse("1")
      yield* seconds(40)
      expect(board.state("1")).toBe("claimed")
      const renews = board.calls.renew.length
      yield* seconds(30)
      expect(board.calls.renew.length).toBeGreaterThan(renews)
    }))
    expect(host.starts).toHaveLength(1)
    expect(host.stops).toEqual([])
  })

  test("a lease the board says is over while the session runs (claim_lost on renew) is claimed again for it", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    const lines = await withRunner(board, host, Effect.gen(function*() {
      yield* seconds(1)
      board.expired.add("1")
      yield* seconds(40)
    }))
    expect(lines.some((l) => l.message === "reclaimed")).toBe(true)
    expect(board.state("1")).toBe("claimed")
    expect(host.starts).toHaveLength(1)
    expect(host.stops).toEqual([])
  })

  test("a task its session parked and that is ready again goes to a new session, not back to the old one", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    await withRunner(board, host, Effect.gen(function*() {
      yield* seconds(1)
      board.set("1", "ready") // asked and answered at once, while the session is still exiting
      yield* seconds(40)
    }))
    expect(host.stops).toEqual(["p-1-implementer"])
    expect(host.starts).toHaveLength(2)
    expect(board.calls.fail).toEqual([])
  })

  const orphan = (board: FakeBoard, id: string, claim: Option.Option<ReturnType<FakeBoard["hold"]>>) =>
    new Orphan({
      task: board.tasks.get(id)!.task,
      session: new RecordedSession({ machine: "mac-1", host: "fake", id: "left-1", where: "fake tab", startedAt: 0 }),
      claim,
    })

  test("a session an earlier runner left running is adopted: renewed, not started again, stopped when its task closes", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    const claim = board.hold("1", "lease-old")
    host.status.set("left-1", { _tag: "Running" })
    board.orphanList = [orphan(board, "1", Option.some(claim))]
    const lines = await withRunner(board, host, Effect.gen(function*() {
      yield* seconds(20)
      expect(board.calls.renew).toContain("1")
      board.set("1", "completed")
      yield* seconds(20)
    }))
    expect(host.starts).toEqual([])
    expect(host.stops).toEqual(["left-1"])
    expect(lines.some((l) => l.message === "adopted")).toBe(true)
  })

  test("a session that died while no runner watched is failed at the new runner's first check", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    const claim = board.hold("1", "lease-old")
    host.status.set("left-1", { _tag: "Exited", code: 1 })
    board.orphanList = [orphan(board, "1", Option.some(claim))]
    await withRunner(board, host, seconds(0))
    expect(board.calls.fail).toEqual([{ task: "1", reason: "session exited with code 1 while still holding the task" }])
    expect(host.starts).toEqual([])
  })

  test("a lapsed task whose session still runs is claimed again and adopted", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "p"))
    host.status.set("left-1", { _tag: "Running" })
    board.orphanList = [orphan(board, "1", Option.none())]
    await withRunner(board, host, seconds(20))
    expect(board.state("1")).toBe("claimed")
    expect(host.starts).toEqual([])
  })
})

describe("runner: one session limit shared by one runner per role", () => {
  test("a runner with no work holds no slot: with one slot, another role's runner still starts its session", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "reviewer", "p"))
    await Effect.gen(function*() {
      const slots = yield* Semaphore.make(1)
      const idle = yield* Effect.forkChild(run.pipe(Effect.provide(Runner.layer({ ...baseConfig, roles: ["implementer"], slots }))))
      yield* TestClock.adjust("2 seconds")
      const busy = yield* Effect.forkChild(run.pipe(Effect.provide(Runner.layer({ ...baseConfig, roles: ["reviewer"], slots }))))
      yield* TestClock.adjust("5 seconds")
      yield* Fiber.interrupt(idle)
      yield* Fiber.interrupt(busy)
    }).pipe(
      Effect.provide(Layer.mergeAll(layers(board, host), captureLogs().layer, TestClock.layer())),
      Effect.runPromise,
    )
    expect(host.starts.map((s) => s.name)).toEqual(["p-1-reviewer"])
  })
})
