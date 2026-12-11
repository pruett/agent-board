/**
 * The runner: the claim loop on a test clock, preflight, and the prompt.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Layer, Option, Semaphore, Result, DateTime } from "effect"
import { TestClock } from "effect/testing"
import { BoardError, Orphan, RecordedSession, Task, TaskId, MessageId, Thread, ThreadMessage, type Resolved } from "@agent-board/protocol"
import { type Host, HostError, run, Runner, type RunnerConfig, preflight, SessionSpec, sessionPath, buildPrompt, sessionEnv, sessionName, taskMessage, workingDirectory } from "@agent-board/runner"
import { baseConfig, captureLogs, defaultAgents, FakeBoard, FakeHost, layers, makeTask, note, type Overrides, withLabels } from "./support/runner/fakes.ts"
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { MAIN, runCliHere, tempDir } from "./support/cli-board.ts"
import { sessionBinDir } from "../packages/cli/src/sessionBin.ts"
import { Schema } from "effect"
import { type AgentsConfig, AgentsFile, type PhaseSet, promptTexts } from "@agent-board/runner"
import { completed, folderPhases, templateConfig } from "./support/config-folder.ts"
import before from "./fixtures/prompt-defaults.json" with { type: "json" }

/** The template config.toml's prompt texts. */
const texts = Result.getOrThrow(promptTexts(Schema.decodeUnknownSync(AgentsFile)(templateConfig)))

/**
 * The runner against fakes: an in-memory board, a recording host, and a TestClock. No real board,
 * no real processes.
 */
describe("runner-loop", () => {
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

    test("a start that fails once is repaired and tried again: the session starts and nothing is failed", async () => {
      const board = new FakeBoard()
      const host = new FakeHost()
      host.startFailures = 1
      board.add(makeTask("1", "implementer", "suppco"))
      const lines = await withRunner(board, host, seconds(5))
      expect(host.repairs).toEqual([{ name: "suppco-1-implementer", reason: "no such directory" }])
      expect(host.starts.map((s) => s.name)).toEqual(["suppco-1-implementer"])
      expect(board.calls.fail).toEqual([])
      expect(board.calls.release).toEqual([])
      expect(board.calls.started).toHaveLength(1)
      expect(board.state("1")).toBe("claimed")
      expect(lines.filter((l) => l.message === "start failed; repairing and trying again")).toHaveLength(1)
      expect(lines.find((l) => l.message === "started after a failed start")?.annotations.attempt).toBe(2)
    })

    test("the second attempt waits 2 seconds after the first, the third 4 after the second", async () => {
      const board = new FakeBoard()
      const host = new FakeHost()
      host.startFailures = 2
      board.add(makeTask("1", "implementer", "suppco"))
      await withRunner(board, host, Effect.gen(function*() {
        // The runner started at 10 ms (withRunner): the first attempt then, the second at 2.01 s, the third at 6.01 s.
        yield* TestClock.adjust("1900 millis")
        expect(host.repairs).toHaveLength(1)
        expect(host.starts).toHaveLength(0)
        yield* TestClock.adjust("200 millis")
        expect(host.repairs).toHaveLength(2)
        yield* TestClock.adjust("3800 millis")
        expect(host.starts).toHaveLength(0)
        yield* TestClock.adjust("200 millis")
        expect(host.starts).toHaveLength(1)
      }))
      expect(board.calls.fail).toEqual([])
    })

    test("a start that fails 3 times fails the task with every attempt's reason, and the runner goes on to other tasks", async () => {
      const board = new FakeBoard()
      const host = new FakeHost()
      host.startFailures = 3
      board.add(makeTask("1", "implementer", "suppco"))
      board.add(makeTask("2", "implementer", "suppco"))
      const lines = await withRunner(board, host, seconds(10), { maxSessions: 1 })
      expect(host.repairs).toHaveLength(2)
      expect(board.calls.release).toEqual([])
      expect(board.calls.fail).toHaveLength(1)
      expect(board.calls.fail[0]!.task).toBe("1")
      expect(board.calls.fail[0]!.reason).toBe(
        "could not start a session: attempts 1-3: no such directory",
      )
      expect(board.state("1")).toBe("failed")
      expect(host.starts.map((s) => s.name)).toEqual(["suppco-2-implementer"])
      expect(lines.find((l) => l.message === "failed")?.annotations.reason).toContain("attempts 1-3: no such directory")
    })

    test("a host without repair is simply started again", async () => {
      const board = new FakeBoard()
      const host = new FakeHost()
      host.startFailures = 1
      board.add(makeTask("1", "implementer", "suppco"))
      await withRunner(board, host, seconds(5), {}, { host: ({ repair: _, ...rest }) => rest })
      expect(host.repairs).toEqual([])
      expect(host.starts).toHaveLength(1)
      expect(board.calls.fail).toEqual([])
    })

    test("a repair that fails is said in the task's reason, and the start is still tried again", async () => {
      const board = new FakeBoard()
      const host = new FakeHost()
      host.startFailures = 3
      board.add(makeTask("1", "implementer", "suppco"))
      await withRunner(board, host, seconds(10), {}, {
        host: (h) => ({ ...h, repair: () => Effect.fail(new HostError({ host: "fake", operation: "repair", reason: "rex kill failed" })) }),
      })
      expect(board.calls.fail).toEqual([{
        task: "1",
        reason: "could not start a session: attempts 1-2: no such directory (repair: rex kill failed); attempt 3: no such directory",
      }])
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
})

/**
 * Preflight: a session whose `agent-board` is missing or cannot read its config never starts, and
 * its task fails on the board with the real error. Also the session's PATH (the runner's own
 * agent-board first) and the config schema version check.
 */
describe("runner-preflight", () => {
  const BUN = process.execPath
  const dir = realpathSync(tempDir("ab-preflight"))
  const spec = (env: Record<string, string>) =>
    new SessionSpec({ name: "p-1-implementer", cwd: dir, command: ["claude"], prompt: "x", env, role: "implementer" })

  /** A fake `agent-board` in its own directory: an sh script with this body. */
  const fakeBin = (name: string, body: string) => {
    const bin = join(dir, name)
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, "agent-board"), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, "agent-board"), 0o755)
    return bin
  }

  const check = (env: Record<string, string>, timeout = "20 seconds" as const) =>
    Effect.runPromise(Effect.result(preflight(spec(env), { baseEnv: {}, timeout })))

  describe("preflight: agent-board context show in the session's environment", () => {
    test("passes when the session's agent-board works", async () => {
      const bin = fakeBin("ok", `[ "$1 $2" = "context show" ] && [ "$AGENT_BOARD_ROLE" = implementer ] && [ "$PWD" = "${dir}" ]`)
      expect(Result.isSuccess(await check({ PATH: `${bin}:/usr/bin:/bin`, AGENT_BOARD_ROLE: "implementer" }))).toBe(true)
    })

    test("fails when agent-board is not on the session's PATH, naming the PATH", async () => {
      const r = await check({ PATH: "/nowhere:/usr/bin:/bin" })
      expect(Result.isFailure(r) && r.failure.reason).toBe(
        "agent-board is not on the session's PATH (/nowhere:/usr/bin:/bin); the agent could not reach the board",
      )
    })

    test("fails with the command's own stderr when it exits non-zero", async () => {
      const bin = fakeBin("stale", `echo 'agent-board: settings file /x/config.toml: Missing key at ["machine"]' >&2; exit 1`)
      const r = await check({ PATH: `${bin}:/usr/bin:/bin` })
      expect(Result.isFailure(r) && r.failure.reason).toBe(
        `agent-board context show failed in the session's environment (exit 1): agent-board: settings file /x/config.toml: Missing key at ["machine"]`,
      )
    })

    test("fails when it does not finish in time", async () => {
      const bin = fakeBin("slow", "sleep 30")
      const t0 = Date.now()
      const r = await Effect.runPromise(Effect.result(preflight(spec({ PATH: `${bin}:/usr/bin:/bin` }), { baseEnv: {}, timeout: "300 millis" })))
      expect(Date.now() - t0).toBeLessThan(5_000)
      expect(Result.isFailure(r) && r.failure.reason).toMatch(/^agent-board context show did not finish within 0 seconds \(SIGKILL\)/)
    })
  })

  describe("preflight in the runner", () => {
    test("a session with a broken PATH never starts; its task fails on the board with the real error", async () => {
      const board = new FakeBoard()
      const host = new FakeHost()
      board.add(makeTask("412", "implementer", "suppco", "Add retry."))
      const logs = captureLogs()
      await Effect.gen(function*() {
        const runner = yield* Effect.forkChild(run)
        yield* TestClock.adjust("10 millis")
        yield* TestClock.adjust("30 seconds").pipe(Effect.ensuring(Fiber.interrupt(runner)))
      }).pipe(
        Effect.provide(Layer.mergeAll(
          layers(board, host, { binDir: "/nowhere/ab-bin", hostEnv: { PATH: "/usr/bin:/bin" } }, {
            host: (h) => ({ ...h, start: (s) => preflight(s, { baseEnv: {} }).pipe(Effect.andThen(h.start(s))) }),
          }),
          logs.layer,
          TestClock.layer(),
        )),
        Effect.runPromise,
      )
      expect(host.starts).toEqual([])
      expect(board.calls.fail).toEqual([{
        task: "412",
        reason: "could not start a session: attempts 1-3: agent-board is not on the session's PATH (/nowhere/ab-bin:/usr/bin:/bin); the agent could not reach the board",
      }])
    })

    test("the session's PATH puts the runner's agent-board directory first, once", () => {
      expect(sessionPath("/ab/bin", "/usr/bin:/ab/bin:/bin")).toBe("/ab/bin:/usr/bin:/bin")
      expect(sessionPath("/ab/bin", undefined)).toBe("/ab/bin")
    })

    test("from source, the runner's agent-board is a shim that runs this checkout's main.ts without .env", async () => {
      const state = join(dir, "state")
      const bin = sessionBinDir({ XDG_STATE_HOME: state })
      expect(bin.startsWith(join(state, "agent-board", "bin"))).toBe(true)
      expect(readFileSync(join(bin, "agent-board"), "utf8")).toBe(`#!/bin/sh\nexec '${BUN}' '--no-env-file' '${MAIN}' "$@"\n`)
      expect(sessionBinDir({ XDG_STATE_HOME: state })).toBe(bin)
      const proc = Bun.spawnSync([join(bin, "agent-board"), "--version"], { env: { PATH: "/usr/bin:/bin" } })
      expect(proc.exitCode).toBe(0)
    })
  })

  describe("config schema version", () => {
    test("every command fails with a clear message when the config file is newer than agent-board", async () => {
      const cfg = join(dir, "newer")
      mkdirSync(join(cfg, "agent-board"), { recursive: true })
      const path = join(cfg, "agent-board", "config.toml")
      writeFileSync(path, `configVersion = 99\nurl = "http://127.0.0.1:1/api/board"\nroles = { implementer = 3 }\n`, { mode: 0o600 })
      const message = `agent-board: agent-board is older than ${path} (schema 99 > 1): rebuild agent-board (bun run build:cli)`
      for (const args of [["context", "show"], ["inbox"], ["config", "show"]]) {
        const r = await runCliHere(args, {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, XDG_CONFIG_HOME: cfg, AGENT_BOARD_ROLE: "implementer", AGENT_BOARD_MACHINE: "m1" },
          cwd: dir,
        })
        expect(r.code).not.toBe(0)
        expect(r.stderr.trim()).toBe(message)
      }
    })
  })
})

/** The prompt builder and the pure pieces of a session's spec. */
describe("runner-prompt", () => {
  const at = DateTime.makeUnsafe("2026-12-01T10:00:00Z")
  const resolved = (over: Partial<Resolved> = {}): Resolved => ({
    settings: {},
    workingDirectory: Option.none(),
    roleDescription: Option.none(),
    notes: [],
    ...over,
  })

  describe("buildPrompt", () => {
    const task = makeTask("412", "implementer", "suppco", "Add retry to the export job.")
    const thread = new Thread({
      task,
      messages: [
        new ThreadMessage({ id: MessageId.make("416"), from: "implementer", at, text: "ask 415 → lead: retry 3 times?" }),
        new ThreadMessage({ id: MessageId.make("417"), from: "lead", at, text: "answer: 3 times, 2 s apart" }),
      ],
    })

    test("the default template: role, env, commands, role prompt, notes, then the thread with brief first", () => {
      const prompt = buildPrompt({
        texts,
        manual: "THE MANUAL",
        role: "implementer",
        roleDescription: "THE ROLE",
        notes: [note("n1", "Run the full suite.", "implementer"), note("n2", "Never test against prod.")],
        thread,
        env: { AGENT_BOARD_ROLE: "implementer", AGENT_BOARD_TASK: "412" },
      })
      const order = ["You are the implementer", "## Environment", "AGENT_BOARD_TASK=412", "## Commands", "agent-board done",
        "## Your role", "THE ROLE", "## Notes", "Run the full suite.", "Never test against prod.", "## Task 412",
        "Add retry to the export job.", "retry 3 times?", "3 times, 2 s apart"]
      const positions = order.map((s) => prompt.indexOf(s))
      expect(positions.every((p) => p >= 0)).toBe(true)
      expect([...positions].sort((a, b) => a - b)).toEqual(positions)
      expect(prompt).not.toContain("THE MANUAL")
      expect(prompt).not.toContain("agent-board assign")
    })

    test("a custom template: placeholders filled, the manual only when asked, unknown ones left alone", () => {
      const prompt = buildPrompt({
        texts,
        template: "{{role}}|{{manual}}|{{ role_prompt }}|{{nope}}\n\n\n\n{{task}}",
        manual: "THE MANUAL",
        role: "lead",
        roleDescription: "R",
        notes: [],
        thread,
      })
      expect(prompt.startsWith("lead|THE MANUAL|R|{{nope}}\n\n## Task 412")).toBe(true)
    })

    test("a parent woken after wait sees each task it assigned, where it stands and its result", () => {
      const parent = makeTask("323", "orchestrator", undefined, "Fix the README.")
      const lead = new Task({
        ...makeTask("330", "lead", "agent-board", "README.md:85"),
        state: "completed",
        result: Option.some("Fixed in c2ddb53, pushed to main"),
      })
      const prompt = buildPrompt({
        texts,
        manual: "M",
        role: "orchestrator",
        roleDescription: "R",
        notes: [],
        thread: new Thread({ task: parent, messages: [], assigned: [lead] }),
      })
      expect(prompt).toContain("### Assigned from this task\n\n- #330 lead [agent-board] completed: Fixed in c2ddb53, pushed to main")
      // A role that may stand is told which task to name with --task, from its first prompt.
      expect(prompt).toContain("pass `--task 323`")
    })

    test("the brief appears once: the thread's opening message, which is the task's root, is not repeated", () => {
      const root = new ThreadMessage({ id: MessageId.make("1"), from: "owner", at, text: "Fix the README." })
      const prompt = buildPrompt({
        texts,
        manual: "M",
        role: "orchestrator",
        roleDescription: "R",
        notes: [],
        thread: new Thread({ task: makeTask("20", "orchestrator", undefined, "Fix the README."), messages: [root] }),
      })
      expect(prompt.split("Fix the README.")).toHaveLength(2)
      expect(prompt).not.toContain("### Thread")
    })

    test("a note aimed at another role is left out; no notes means no notes section", () => {
      const prompt = buildPrompt({
        texts,
        manual: "M",
        role: "implementer",
        roleDescription: "R",
        notes: [note("n1", "for reviewers only", "reviewer")],
        thread,
      })
      expect(prompt).not.toContain("for reviewers only")
      expect(prompt).not.toContain("## Notes")
    })
  })

  describe("the template's texts", () => {
    // test/fixtures/prompt-defaults.json holds what the code rendered before the texts moved into
    // config.defaults.json (now packages/cli/template/config.toml): every role, with a task (with and without a project), a preview, no task,
    // the idle orchestrator's text, and the standing follow-up message.
    test("render byte-identical to the prompts the code built before they were data", () => {
      const roles = ["orchestrator", "lead", "implementer", "reviewer", "researcher"] as const
      const out: Record<string, string> = {}
      for (const role of roles) {
        const task = makeTask("412", role, "suppco", "Add retry to the export job.")
        const child = new Task({ ...makeTask("413", "implementer", "suppco", "x"), state: "completed", result: Option.some("Done in abc") })
        const thread = new Thread({
          task,
          messages: [
            new ThreadMessage({ id: MessageId.make("412"), from: "owner", at, text: "Add retry to the export job." }),
            new ThreadMessage({ id: MessageId.make("413"), from: role, at, text: "ask 415 → lead: retry 3 times?" }),
            new ThreadMessage({ id: MessageId.make("417"), from: "lead", at, text: "answer: 3 times, 2 s apart" }),
          ],
          assigned: [child],
        })
        const bare = new Thread({ task: makeTask("7", role, undefined, "Fix the README."), messages: [] })
        const common = {
          texts,
          manual: "THE MANUAL",
          role,
          roleDescription: texts.roles[role],
          notes: [note("n1", "Run the full suite.", role), note("n2", "Never test against prod."), note("n3", "other", role === "lead" ? "reviewer" : "lead")],
          env: { AGENT_BOARD_ROLE: role, AGENT_BOARD_MACHINE: "mac-1" },
        }
        out[`${role}/thread`] = buildPrompt({ ...common, thread })
        out[`${role}/bare`] = buildPrompt({ ...common, thread: bare, notes: [] })
        out[`${role}/preview`] = buildPrompt({ ...common, taskText: "## Task <id>\n\n(the task, its brief and its thread go here)" })
        out[`${role}/none`] = buildPrompt({ ...common })
        out[`${role}/idle`] = buildPrompt({ ...common, taskText: texts.idle })
        out[`${role}/taskMessage`] = taskMessage(thread, texts)
        out[`${role}/taskMessageBare`] = taskMessage(bare, texts)
      }
      out["template"] = texts.template
      for (const role of roles) out[`role/${role}`] = texts.roles[role].trim() + "\n"
      expect(Object.keys(out).sort()).toEqual(Object.keys(before).sort())
      for (const [key, text] of Object.entries(before)) expect([key, out[key]]).toEqual([key, text])
    })
  })

  describe("session spec pieces", () => {
    test("name: project-id-role, or main for the orchestrator", () => {
      expect(sessionName(makeTask("412", "implementer", "suppco"))).toBe("suppco-412-implementer")
      expect(sessionName(makeTask("7", "orchestrator", undefined))).toBe("orchestrator-7-orchestrator")
    })

    test("working directory: the machine's setting, else the default root", () => {
      const task = makeTask("1", "lead", "suppco")
      expect(workingDirectory(task, resolved({ workingDirectory: Option.some("/srv/suppco") }), "/root"))
        .toEqual({ path: "/srv/suppco", isDefault: false })
      expect(workingDirectory(task, resolved(), "/root/")).toEqual({ path: "/root/suppco", isDefault: true })
    })

    test("env: no AGENT_BOARD_PROJECT without a project, and never a URL or token", () => {
      const env = sessionEnv({ task: makeTask("7", "orchestrator", undefined), machine: "m" })
      expect(env).toEqual({ AGENT_BOARD_ROLE: "orchestrator", AGENT_BOARD_TASK: "7", AGENT_BOARD_MACHINE: "m" })
    })
  })
})

describe("runner: time boxes pause while a task waits (A8)", () => {
  const boxed = async (): Promise<() => Effect.Effect<AgentsConfig>> => {
    const set = await folderPhases(completed(tempDir("ab-runner-boxed")))
    const phases: PhaseSet = { ...set, phases: { ...set.phases, verify: { ...set.phases.verify!, config: { ...set.phases.verify!.config, time_box: "2m" } } } }
    return () => Effect.succeed({ file: { ...defaultAgents.file, roles: {} }, prompts: {}, phases } as AgentsConfig)
  }

  for (const parked of ["blocked", "waiting"] as const) {
    test(`a task ${parked} for 30 minutes spends none of its 2m time box; once it is ready again its next session gets the whole box`, async () => {
      const board = new FakeBoard()
      const host = new FakeHost()
      board.add(withLabels(makeTask("9", "reviewer", "suppco"), { "ab.phase": "verify" }))
      const agents = await boxed()
      await Effect.gen(function*() {
        const runner = yield* Effect.forkChild(run)
        yield* Effect.gen(function*() {
          yield* TestClock.adjust("90 seconds")
          board.set("9", parked) // asked (blocked) or waiting on what it assigned: the clock stops with the session
          yield* TestClock.adjust("30 minutes")
          expect(host.stops).toEqual(["suppco-9-reviewer"])
          expect(board.calls.fail).toEqual([])
          board.set("9", "ready") // answered: the clock goes on in the next session
          yield* TestClock.adjust("115 seconds")
          expect(host.starts).toHaveLength(2)
          expect(board.calls.fail).toEqual([])
          yield* TestClock.adjust("20 seconds")
        }).pipe(Effect.ensuring(Fiber.interrupt(runner)))
      }).pipe(
        Effect.provide(Layer.mergeAll(layers(board, host, { agents }), TestClock.layer())),
        Effect.runPromise,
      )
      expect(board.calls.fail).toHaveLength(1)
      expect(board.calls.fail[0]!.timedOut).toBe("2m")
    })
  }
})
