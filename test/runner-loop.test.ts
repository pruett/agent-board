/**
 * The runner against fakes: an in-memory board, a recording host, and a TestClock. No real board,
 * no real processes.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Layer, Option } from "effect"
import { TestClock } from "effect/testing"
import { run, type RunnerConfig } from "@agent-board/runner"
import { captureLogs, FakeBoard, FakeHost, layers, makeTask, note } from "./support/runner/fakes.ts"

/** Start the runner, run the body, then interrupt the runner. Returns the captured log lines. */
const withRunner = async (
  board: FakeBoard,
  host: FakeHost,
  body: Effect.Effect<void>,
  config: Partial<RunnerConfig> = {},
) => {
  const logs = captureLogs()
  await Effect.gen(function*() {
    const runner = yield* Effect.forkChild(run)
    yield* TestClock.adjust("10 millis")
    yield* body
    yield* Fiber.interrupt(runner)
  }).pipe(
    Effect.provide(Layer.mergeAll(layers(board, host, config), logs.layer, TestClock.layer())),
    Effect.runPromise,
  )
  return logs.lines
}

const seconds = (n: number) => TestClock.adjust(`${n} seconds`)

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
    expect(spec.command).toEqual(["claude", "--model", "opus"])
    expect(spec.env).toEqual({
      BOARD_URL: "https://board.example",
      BOARD_TOKEN: "token-for-implementer",
      BOARD_ROLE: "implementer",
      BOARD_PROJECT: "suppco",
      BOARD_TASK: "412",
      BOARD_MACHINE: "mac-1",
    })
    const order = ["MANUAL: use the verbs.", "ORG implementer description.", "Run the full test suite before done.",
      "Add retry to the export job.", "answer: 3 times, 2 s apart"].map((s) => spec.prompt.indexOf(s))
    expect(order.every((p) => p >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(spec.prompt).not.toContain("Only for reviewers.")
    expect(spec.prompt).not.toContain("DEFAULT implementer")

    expect(board.calls.started).toEqual([{ task: "412", where: `mac-1 · fake · fake tab "suppco-412-implementer"` }])
    expect(lines.filter((l) => l.message === "started")).toHaveLength(1)
    expect(lines.filter((l) => l.message === "claimed")).toHaveLength(1)
    expect(lines.some((l) => JSON.stringify(l).includes("token-for"))).toBe(false)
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
      `mac-1 · fake · fake tab "suppco-9-reviewer" · default directory /home/me/work/suppco`,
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

  test("a failed start releases the claim, and the runner claims again later", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    host.startFailures = 1
    board.add(makeTask("1", "implementer", "suppco"))
    const lines = await withRunner(board, host, Effect.gen(function*() {
      yield* seconds(0)
      expect(board.calls.release).toEqual(["1"])
      expect(host.starts).toHaveLength(0)
      yield* seconds(5)
    }))
    expect(host.starts.map((s) => s.name)).toEqual(["suppco-1-implementer"])
    expect(lines.find((l) => l.message === "released")?.annotations.reason).toContain("no such directory")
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

  test("a task in a project this runner does not serve is released, not started", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("1", "implementer", "other"))
    await withRunner(board, host, seconds(1), { projects: ["suppco"] })
    expect(host.starts).toEqual([])
    expect(board.calls.release[0]).toBe("1")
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
