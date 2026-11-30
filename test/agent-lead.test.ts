import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Console, Effect, Layer, Option } from "effect"
import { TestClock } from "effect/testing"
import {
  Board,
  BoardError,
  type BoardEvent,
  type Child,
  cursorFile,
  decide,
  initialState,
  orchestratorProgram,
  orchestratorPrompt,
  orchestratorTriggers,
  Launcher,
  leadProgram,
  leadTriggers,
  readCursors,
  type Rule,
  step,
  type WatchConfig,
  writeCursors,
} from "@board/agent"

const ev = (cursor: string, type: string, actor: string, messageId: string, re: string | null = null, at = 0): BoardEvent => ({
  cursor,
  type,
  actor: `token:user:pruett+${actor}`,
  actorKind: "agent",
  actorHandle: `pruett/${actor}`,
  messageId,
  re,
  at,
})
const byPerson = (cursor: string, type: string, messageId: string, re: string | null = null, at = 0): BoardEvent => ({
  cursor,
  type,
  actor: "token:user:pruett",
  actorKind: "person",
  actorHandle: "pruett",
  messageId,
  re,
  at,
})

const [project, goal] = leadTriggers("fleet2")
const [ask, owner] = orchestratorTriggers("pruett")

describe("trigger selection", () => {
  test("a lead waits on its channel's settled tasks and on hq goals for it", () => {
    expect(project).toMatchObject({ channel: "fleet2", filters: ["--label", "board.task=completed|blocked|failed"] })
    expect(goal).toMatchObject({ channel: "hq", filters: ["--label", "project=fleet2"] })
  })
  test("the project trigger answers task events, not replies in a settled task's thread", () => {
    for (const type of ["task.completed", "task.blocked", "task.failed"]) expect(project!.accepts(ev("1", type, "w", "8"))).toBe(true)
    expect(project!.accepts(ev("1", "message.posted", "w", "9", "8"))).toBe(false)
    expect(project!.accepts(ev("1", "task.unblocked", "w", "8"))).toBe(false)
  })
  test("the goal trigger answers a new goal task and replies on it, once per task (not its root post too)", () => {
    expect(goal!.accepts(byPerson("2", "task.created", "19"))).toBe(true)
    expect(goal!.accepts(byPerson("1", "message.posted", "19"))).toBe(false)
    expect(goal!.accepts(byPerson("3", "message.posted", "20", "19"))).toBe(true)
  })
  test("the orchestrator answers a lead's question and anything the owner posts in hq", () => {
    expect(ask).toMatchObject({ channel: "hq", filters: ["--label", "ask"] })
    expect(owner).toMatchObject({ channel: "hq", filters: ["--by", "pruett"] })
    expect(ask!.accepts(ev("2", "task.created", "lead-fleet2", "30"))).toBe(true)
    expect(ask!.accepts(ev("5", "task.blocked", "lead-fleet2", "30"))).toBe(true)
    expect(ask!.accepts(ev("6", "message.posted", "lead-fleet2", "31", "30"))).toBe(true)
    expect(owner!.accepts(byPerson("7", "message.posted", "40"))).toBe(true)
    expect(owner!.accepts(byPerson("8", "task.created", "40"))).toBe(false)
    // `--by pruett` also matches pruett's agent profiles: those are not the owner.
    expect(owner!.accepts(ev("9", "message.posted", "lead-fleet2", "41"))).toBe(false)
  })
})

describe("self-filtering", () => {
  test("a program's own writes never start a run; a worker's block of the lead's task does", () => {
    const none = { handled: new Set<string>() }
    expect(decide(project!, ev("1", "task.completed", "lead-fleet2", "8"), "lead-fleet2", none)).toBe("own")
    expect(decide(project!, ev("2", "task.blocked", "implementer-mac", "8"), "lead-fleet2", none)).toBe("run")
    expect(decide(project!, ev("3", "task.blocked", "lead-fleet22", "8"), "lead-fleet2", none)).toBe("run")
    expect(decide(ask!, ev("4", "message.posted", "orchestrator", "31", "30"), "orchestrator", none)).toBe("own")
    expect(decide(ask!, ev("4", "task.blocked", "lead-fleet2", "30"), "orchestrator", { ...none, handled: new Set(["4"]) })).toBe("seen")
  })
  test("distinct cursors on one thread each run, even after a run on that thread started", () => {
    const state = { handled: new Set(["5"]) }
    expect(decide(ask!, ev("5", "task.blocked", "lead-fleet2", "30", null, 900), "orchestrator", state)).toBe("seen")
    expect(decide(ask!, ev("6", "task.blocked", "lead-fleet2", "30", null, 900), "orchestrator", state)).toBe("run")
    expect(decide(ask!, ev("7", "message.posted", "lead-fleet2", "32", "30", 900), "orchestrator", state)).toBe("run")
  })
})

describe("prompts", () => {
  test("lead: the org rules, its role file, then the event", async () => {
    const config = await Effect.runPromise(leadProgram("fleet2", "pruett", options))
    const prompt = await Effect.runPromise(config.prompt({ messageId: "8" } as BoardEvent).pipe(Effect.provideService(Board, fakeBoard({}).board)))
    expect(prompt).toContain("You are lead-fleet2, the lead of project fleet2.")
    expect(prompt).toContain(`Board writes: \`bun run --cwd ${options.repo} vb <command> --as lead-fleet2\``)
    // A worker's task, a question to the orchestrator (the orchestrator's `--label ask` trigger), and a report on the goal.
    expect(prompt).toContain("--label msg=task --label role=<researcher|implementer|reviewer>")
    expect(prompt).toContain("--label msg=ask --label ask=lead-fleet2")
    expect(prompt).toContain("--label msg=report --label project=fleet2 --label outcome=<completed|failed>")
    expect(prompt).toEndWith("The event: vb read 8. One turn, then exit.")
    expect(prompt).not.toContain("{{")
    expect(config.role.model).toBe("claude-fable-5-1")
  })
  test("orchestrator: the org rules, its role file, then the event", async () => {
    const config = await Effect.runPromise(orchestratorProgram("pruett", options))
    const prompt = await Effect.runPromise(config.prompt({ messageId: "30" } as BoardEvent).pipe(Effect.provideService(Board, fakeBoard({}).board)))
    expect(prompt).toStartWith("# How the organization runs\n\npruett (the owner, a person) → the orchestrator")
    expect(prompt).toContain(`Board writes: \`bun run --cwd ${options.repo} vb <command> --as orchestrator\``)
    // The labels the owner's inbox reads, how a question to the owner closes, and the lead's goal trigger.
    expect(prompt).toContain('vb tasks create hq "<question> rec: <your recommendation>" --label msg=ask --label ask=orchestrator')
    expect(prompt).toContain('vb tasks cancel <id> "answered"')
    expect(prompt).toContain("--label intent=<intent> --label project=<project>")
    // The owner's rules: posted, changed and ended on the board.
    expect(prompt).toContain('vb post hq "<rule in the owner\'s words>" --label msg=rule --label scope=<scope>')
    expect(prompt).toContain('vb edit <id> "<new text>"')
    expect(prompt).toContain("vb label <id> status=retired")
    expect(prompt).toContain("vb read hq --label msg=rule")
    expect(prompt).toEndWith("The event: vb read 30. One turn, then exit.")
    expect(prompt).not.toContain("{{")
    expect(config.role.model).toBe("claude-fable-5-1")
  })
})

/**
 * A board in memory. Each `channel filters` key has a list of events in cursor order; a wait gets the
 * first one after its cursor, or never returns (so the race goes to another trigger). Records every wait.
 */
const fakeBoard = (events: Record<string, Array<BoardEvent>>, cursors: Record<string, string> = {}, rules: Array<Rule> = []) => {
  const waits: Array<string> = []
  const rulesAsked: Array<string | undefined> = []
  const board = Board.of({
    channels: Effect.succeed([]),
    roleThread: (role) => Effect.succeed(role === "lead" ? "5" : "4"),
    threadByLabel: (channel, labels) => Effect.succeed(channel === "hq" && labels[0] === "kind=org" ? "2" : "7"),
    cursor: (channel) => Effect.succeed(cursors[channel]),
    wait: (channel, filters, after) => {
      const key = `${channel} ${filters.join(" ")}`
      waits.push(`${key} after ${after}`)
      const next = (events[key] ?? []).find((e) => Number(e.cursor) > Number(after ?? 0))
      return next === undefined ? Effect.never : Effect.succeed(Option.some(next))
    },
    claimReady: () => Effect.succeed(Option.none()),
    renew: () => Effect.void,
    holds: () => Effect.succeed(false),
    fail: () => Effect.void,
    release: () => Effect.void,
    // As the board answers `--label scope=org|<project>`: the org's rules and the project's.
    rules: (project) =>
      Effect.sync(() => {
        rulesAsked.push(project)
        return rules.filter((r) => r.scope === "org" || r.scope === project)
      }),
  })
  return { board, waits, rulesAsked }
}

/** A launcher whose child exits at once; records each prompt. */
const fakeLauncher = () => {
  const prompts: Array<string> = []
  const launcher = Launcher.of({
    start: (argv) =>
      Effect.sync((): Child => {
        prompts.push(argv.at(-1) ?? "")
        return { pid: 1, exited: Effect.succeed(0) }
      }),
  })
  return { launcher, prompts }
}

const lines: Array<string> = []
const capture = { ...console, log: (line: string) => lines.push(line) } as unknown as Console.Console
const run = <A, E>(board: Board["Service"], launcher: Launcher["Service"], body: Effect.Effect<A, E, Board | Launcher>) => {
  lines.length = 0
  return Effect.runPromise(body.pipe(
    Effect.provide(Layer.mergeAll(Layer.succeed(Board, board), Layer.succeed(Launcher, launcher), TestClock.layer())),
    Effect.provideService(Console.Console, capture),
  ))
}
const options = { repo: mkdtempSync(join(tmpdir(), "agent-repo-")), waitSeconds: 600, exe: { claude: "claude", codex: "codex" } }
const PROJECT = "fleet2 --label board.task=completed|blocked|failed"
const GOAL = "hq --label project=fleet2"

describe("lead loop", () => {
  test("cursors.json round-trip: saved at start and after each event, and a restart resumes from it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-cursors-"))
    const file = cursorFile(dir, "lead-fleet2")
    expect(file).toBe(join(dir, ".agent", "lead-fleet2", "cursors.json"))
    const now = { fleet2: "7", hq: "5" }
    const { board, waits } = fakeBoard({
      [PROJECT]: [ev("13", "task.blocked", "implementer-test", "8"), ev("14", "task.completed", "lead-fleet2", "8"), ev("15", "task.blocked", "implementer-test", "9")],
    }, now)
    const { launcher, prompts } = fakeLauncher()
    try {
      await run(board, launcher, Effect.gen(function*() {
        const config = yield* leadProgram("fleet2", "pruett", options)
        const first = yield* initialState(config.triggers, file)
        expect(readCursors(file)).toEqual({ fleet2: "7", "hq project=fleet2": "5" })
        yield* step(config, first) // 13: a run
        expect(readCursors(file)).toEqual({ fleet2: "13", "hq project=fleet2": "5" })
        yield* step(config, first) // 14: its own, skipped
        expect(readCursors(file)).toEqual({ fleet2: "14", "hq project=fleet2": "5" })
        // Stopped here; 15 lands and the channel moves on before the restart.
        now.fleet2 = "15"
        const restarted = yield* initialState(config.triggers, file)
        expect(restarted.cursors.get("fleet2")).toBe("14")
        yield* step(config, restarted)
      }))
      expect(prompts.map((p) => p.match(/vb read (\d+)\./)?.[1])).toEqual(["8", "9"])
      expect(waits.at(-2)).toBe(`${PROJECT} after 14`)
      expect(readCursors(file)).toEqual({ fleet2: "15", "hq project=fleet2": "5" })
      writeCursors(file, new Map([["fleet2", "20"], ["hq project=fleet2", undefined]]))
      expect(readCursors(file)).toEqual({ fleet2: "20" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("starts each trigger at its channel's cursor, and carries each cursor to the next wait", async () => {
    const { board, waits } = fakeBoard({
      [PROJECT]: [ev("13", "task.blocked", "implementer-test", "8"), ev("15", "task.blocked", "implementer-test", "9")],
    }, { fleet2: "7", hq: "5" })
    const { launcher, prompts } = fakeLauncher()
    await run(board, launcher, Effect.gen(function*() {
      const config: WatchConfig = yield* leadProgram("fleet2", "pruett", options)
      const state = yield* initialState(config.triggers)
      yield* step(config, state)
      yield* step(config, state)
      expect(state.cursors.get("fleet2")).toBe("15")
      expect(state.cursors.get("hq project=fleet2")).toBe("5")
    }))
    expect(waits).toEqual([`${PROJECT} after 7`, `${GOAL} after 5`, `${PROJECT} after 13`, `${GOAL} after 5`])
    expect(prompts.map((p) => p.match(/vb read (\d+)\./)?.[1])).toEqual(["8", "9"])
  })

  test("skips its own completes and logs it, then wakes on the next worker event", async () => {
    const { board } = fakeBoard({
      [PROJECT]: [ev("20", "task.completed", "lead-fleet2", "8"), ev("22", "task.failed", "implementer-test", "9")],
    })
    const { launcher, prompts } = fakeLauncher()
    await run(board, launcher, Effect.gen(function*() {
      const config = yield* leadProgram("fleet2", "pruett", options)
      const state = yield* initialState(config.triggers)
      yield* step(config, state)
      yield* step(config, state)
    }))
    expect(prompts.length).toBe(1)
    expect(prompts[0]).toContain("vb read 9.")
    expect(lines.map((l) => l.split(" ").slice(1).join(" "))).toEqual([
      "lead-fleet2 skipped own task.completed #8 (fleet2, cursor 20)",
      "lead-fleet2 woke on task.failed #9 (fleet2, cursor 22)",
      "lead-fleet2 started on #9 pid 1 (claude claude-fable-5-1)",
      "lead-fleet2 exited #9 code 0",
    ])
  })

  test("a goal in hq wakes it; the replies in a settled task's thread do not", async () => {
    const { board } = fakeBoard({
      [PROJECT]: [ev("30", "message.posted", "implementer-test", "31", "8")],
      [GOAL]: [byPerson("40", "task.created", "39")],
    })
    const { launcher, prompts } = fakeLauncher()
    await run(board, launcher, Effect.gen(function*() {
      const config = yield* leadProgram("fleet2", "pruett", options)
      const state = yield* initialState(config.triggers)
      yield* step(config, state)
      yield* step(config, state)
    }))
    expect(prompts.length).toBe(1)
    expect(prompts[0]).toContain("vb read 39.")
    expect(lines.some((l) => l.includes("ignored message.posted #31"))).toBe(true)
  })
})

describe("the orchestrator loop", () => {
  test("an event one trigger ignores still runs through the other", async () => {
    // A lead's ask: `--by pruett` sees it first (same token) and ignores it; the ask trigger must still run it.
    const created = ev("70", "task.created", "lead-fleet2", "69", null, 1)
    const events: Record<string, Array<BoardEvent>> = { "hq --by pruett": [created], "hq --label ask": [] }
    const { board } = fakeBoard(events)
    const { launcher, prompts } = fakeLauncher()
    await run(board, launcher, Effect.gen(function*() {
      const config = yield* orchestratorProgram("pruett", options)
      const state = yield* initialState(config.triggers)
      yield* step(config, state)
      events["hq --label ask"]!.push(created)
      yield* step(config, state)
    }))
    expect(prompts.map((p) => p.match(/vb read (\d+)\./)?.[1])).toEqual(["69"])
    expect(lines.some((l) => l.includes("ignored task.created #69 (hq by pruett, cursor 70)"))).toBe(true)
  })

  test("one run per event cursor, in order: a create, a block and a reply on one thread are three runs", async () => {
    const { board } = fakeBoard({
      "hq --label ask": [
        ev("60", "task.created", "lead-fleet2", "59", null, -1),
        ev("61", "task.blocked", "lead-fleet2", "59", null, -1),
        ev("63", "message.posted", "lead-fleet2", "62", "59", 1),
      ],
    })
    const { launcher, prompts } = fakeLauncher()
    await run(board, launcher, Effect.gen(function*() {
      const config = yield* orchestratorProgram("pruett", options)
      const state = yield* initialState(config.triggers)
      for (let i = 0; i < 3; i++) yield* step(config, state)
    }))
    expect(prompts.map((p) => p.match(/vb read (\d+)\./)?.[1])).toEqual(["59", "59", "62"])
    expect(lines.filter((l) => l.includes("woke on")).map((l) => l.match(/cursor (\d+)/)?.[1])).toEqual(["60", "61", "63"])
  })

  test("an event both triggers match runs once", async () => {
    const reply = byPerson("50", "message.posted", "51", "30")
    const { board, waits } = fakeBoard({ "hq --label ask": [reply], "hq --by pruett": [reply] }, { hq: "45" })
    const { launcher, prompts } = fakeLauncher()
    await run(board, launcher, Effect.gen(function*() {
      const config = yield* orchestratorProgram("pruett", options)
      const state = yield* initialState(config.triggers)
      yield* step(config, state)
      yield* step(config, state)
      expect(state.cursors.get("hq ask")).toBe("50")
      expect(state.cursors.get("hq by pruett")).toBe("50")
    }))
    expect(prompts.length).toBe(1)
    expect(prompts[0]).toContain("You are the orchestrator.")
    expect(waits).toEqual(["hq --label ask after 45", "hq --by pruett after 45", "hq --label ask after 50", "hq --by pruett after 45"])
  })

  test("an owner reply both triggers match runs once, even across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-orchestrator-restart-"))
    const file = cursorFile(dir, "orchestrator")
    // The owner answers a lead's ask in its thread: `--label ask` and `--by pruett` both print it.
    const reply = byPerson("50", "message.posted", "51", "30")
    const { board } = fakeBoard({ "hq --label ask": [reply], "hq --by pruett": [reply] }, { hq: "40" })
    const { launcher, prompts } = fakeLauncher()
    try {
      await run(board, launcher, Effect.gen(function*() {
        const config = yield* orchestratorProgram("pruett", options)
        const first = yield* initialState(config.triggers, file)
        yield* step(config, first) // one trigger runs it; the other is still at 40
        expect(Object.values(readCursors(file)).sort()).toEqual(["40", "50"])
        expect(JSON.parse(readFileSync(file, "utf8")).handled).toEqual({ hq: ["50"] })
        const restarted = yield* initialState(config.triggers, file)
        expect(restarted.handled.get("hq")).toEqual(new Set(["50"]))
        yield* step(config, restarted) // the other trigger gets 50: already run
      }))
      expect(prompts.length).toBe(1)
      expect(readCursors(file)).toEqual({ "hq ask": "50", "hq by pruett": "50" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("an old-format cursors.json still restores its cursors, with nothing handled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-orchestrator-old-"))
    const file = cursorFile(dir, "orchestrator")
    const { board } = fakeBoard({}, { hq: "40" })
    try {
      await run(board, fakeLauncher().launcher, Effect.gen(function*() {
        const config = yield* orchestratorProgram("pruett", options)
        writeCursors(file, new Map()) // makes the directory
        writeFileSync(file, JSON.stringify({ "hq ask": "45" }))
        const state = yield* initialState(config.triggers, file)
        expect(state.cursors.get("hq ask")).toBe("45")
        expect(state.cursors.get("hq by pruett")).toBe("40")
        expect(state.handled.get("hq")).toEqual(new Set())
      }))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("rules at each launch", () => {
  const rules: Array<Rule> = [
    { id: "2", scope: "org", text: "Tests first" },
    { id: "3", scope: "fleet2", text: "Bun only" },
    { id: "4", scope: "lumen", text: "No deploys on Friday" },
  ]

  test("a lead's prompt has the org's and its project's rules, not another project's", async () => {
    const { board, rulesAsked } = fakeBoard({ [PROJECT]: [ev("13", "task.blocked", "implementer-test", "8")] }, {}, rules)
    const { launcher, prompts } = fakeLauncher()
    await run(board, launcher, Effect.gen(function*() {
      const config = yield* leadProgram("fleet2", "pruett", options)
      yield* step(config, yield* initialState(config.triggers))
    }))
    expect(rulesAsked).toEqual(["fleet2"])
    expect(prompts[0]).toContain("# Rules from pruett\n\n- Tests first (#2, org)\n- Bun only (#3, fleet2)\n\n# Your role\n\nYou are lead-fleet2")
    expect(prompts[0]).not.toContain("No deploys on Friday")
  })

  test("the orchestrator's prompt has the org's rules", async () => {
    const { board, rulesAsked } = fakeBoard({ "hq --label ask": [ev("60", "task.created", "lead-fleet2", "59")] }, {}, rules)
    const { launcher, prompts } = fakeLauncher()
    await run(board, launcher, Effect.gen(function*() {
      const config = yield* orchestratorProgram("pruett", options)
      yield* step(config, yield* initialState(config.triggers))
    }))
    expect(rulesAsked).toEqual([undefined])
    expect(prompts[0]).toContain("# Rules from pruett\n\n- Tests first (#2, org)\n\n# Your role")
  })

  test("rules are read per event: a rule posted between two events is in the second prompt", async () => {
    const live: Array<Rule> = [{ id: "2", scope: "org", text: "Tests first" }]
    const { board } = fakeBoard({
      [PROJECT]: [ev("13", "task.blocked", "implementer-test", "8"), ev("15", "task.blocked", "implementer-test", "9")],
    }, {}, live)
    const { launcher, prompts } = fakeLauncher()
    await run(board, launcher, Effect.gen(function*() {
      const config = yield* leadProgram("fleet2", "pruett", options)
      const state = yield* initialState(config.triggers)
      yield* step(config, state)
      live.push({ id: "16", scope: "fleet2", text: "Bun only" })
      yield* step(config, state)
    }))
    expect(prompts[0]).not.toContain("Bun only")
    expect(prompts[1]).toContain("- Tests first (#2, org)\n- Bun only (#16, fleet2)")
  })

  test("a failed rules read still runs the event, with where to read them", async () => {
    const { board } = fakeBoard({ [PROJECT]: [ev("13", "task.blocked", "implementer-test", "8")] })
    const failing = Board.of({ ...board, rules: () => Effect.fail(new BoardError({ command: "read hq rules", reason: "http_error", message: "503" })) })
    const { launcher, prompts } = fakeLauncher()
    await run(failing, launcher, Effect.gen(function*() {
      const config = yield* leadProgram("fleet2", "pruett", options)
      yield* step(config, yield* initialState(config.triggers))
    }))
    expect(prompts.length).toBe(1)
    expect(prompts[0]).toContain("The live rules could not be read (http_error: 503). Read them before acting: vb read hq --label msg=rule\n\n# Your role")
    expect(lines.some((l) => l.endsWith("lead-fleet2 could not read the rules: http_error: 503"))).toBe(true)
  })
})
