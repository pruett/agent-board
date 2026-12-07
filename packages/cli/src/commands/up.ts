/**
 * `up`: open agent-board's HQ, after `fleet up`, in Herdr or Rex. Idempotent: each part is looked
 * up by its fixed name and started only when it is not running.
 *
 * Herdr: the orchestrator, standing and idle, as the first pane of the HQ space (`ab-hq`); this
 * machine's runner as a tab there (`ab-runner`); Herdr switched to HQ.
 *
 * Rex: one Rex session, `🧭 agent-board`, whose HQ tab holds the orchestrator on the left and, on
 * the right, the HQ map (every project session and its agents, live) above the runner. The runner
 * opens each project as its own Rex session after HQ.
 */
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { Console, Effect, Option, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { Command, Flag } from "effect/cli"
import { Entries } from "@agent-board/protocol"
import { buildPrompt, Host, SessionSpec } from "@agent-board/runner"
import * as Herdr from "@agent-board/host-herdr"
import * as Rex from "@agent-board/host-rex"
import { manual } from "../assets.ts"
import { Refused, refused } from "../errors.ts"
import { loadMachineAgents, rolePrompt, sessionAgent } from "../agentsConfig.ts"
import { readSettings, type Settings } from "../settings.ts"
import { asCaller } from "../who.ts"

/** The runner's terminal in HQ. */
export const runnerName = "ab-runner"

/** What the idle orchestrator is told in place of a task. */
const noTask = `## No task yet

You are up before any task. The owner may type to you here: answer from the board, and file new
work they ask for with \`agent-board request\`. Tasks arrive as messages headed \`## Task <id>\`.
Until then, wait.`

/**
 * Runs argv to its end through the program's `ChildProcessSpawner` (tests can swap it) and
 * collects stdout, stderr and the exit code; failing to spawn is a defect, as for any plain spawn.
 * The child stays in our process group, so ending it never signals what it left running (`hc run --bg`'s terminal).
 */
export const sh = (argv: ReadonlyArray<string>) =>
  Effect.scoped(Effect.gen(function*() {
    const [command = "", ...args] = argv
    const proc = yield* ChildProcess.make(command, args, { stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: false })
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(proc.stdout)), Stream.mkString(Stream.decodeText(proc.stderr)), proc.exitCode],
      { concurrency: "unbounded" },
    )
    return { stdout, stderr, exitCode: Number(exitCode) }
  })).pipe(Effect.orDie)

/** Whether hc has a live terminal of this name. */
const live = (name: string) =>
  sh(["hc", "get", name, "--json"]).pipe(
    Effect.map((r) => {
      if (r.exitCode !== 0) return false
      try {
        return (JSON.parse(r.stdout) as { state?: string }).state === "live"
      } catch {
        return false
      }
    }),
  )

/** The idle orchestrator's spec, as `up` starts it in either host. */
const orchestratorSpec = Effect.fn(function*(machine: string, defaultRoot: string) {
  const resolved = yield* asCaller(() =>
    Entries.use((e) => e.resolve({ project: Option.none(), role: "orchestrator", machine })).pipe(
      Effect.mapError(refused),
    )
  )
  const agent = yield* sessionAgent(yield* loadMachineAgents(), "orchestrator", resolved.settings)
  const cwd = `${defaultRoot.replace(/\/+$/, "")}/orchestrator`
  mkdirSync(cwd, { recursive: true })
  const base = { AGENT_BOARD_ROLE: "orchestrator", AGENT_BOARD_MACHINE: machine }
  return new SessionSpec({
    name: "orchestrator",
    role: "orchestrator",
    cwd: Option.getOrElse(resolved.workingDirectory, () => cwd),
    command: agent.command,
    prompt: buildPrompt({
      ...(agent.template === undefined ? {} : { template: agent.template }),
      manual,
      role: "orchestrator",
      roleDescription: rolePrompt(agent, "orchestrator", resolved.roleDescription),
      notes: resolved.notes,
      taskText: noTask,
      env: { ...base, ...agent.promptEnv },
    }),
    env: { ...base, ...agent.env },
  })
})

/** This program, as argv: the compiled binary, or `bun main.ts` when run from source. */
export const self = (): ReadonlyArray<string> =>
  process.argv[1] !== undefined && process.argv[1].endsWith(".ts")
    ? [process.execPath, "--no-env-file", process.argv[1]]
    : [process.execPath]

/** HQ in Rex: the orchestrator, the HQ map beside it, the runner below the map. */
const upRex = Effect.fn(function*(settings: Settings) {
  if (!Bun.which("rex")) return yield* new Refused({ message: "rex is not on the PATH; agent-board up --host rex needs Rex" })
  const toRefused = (e: { readonly reason: string }) => new Refused({ message: e.reason })
  const hq = yield* Rex.hq.pipe(Effect.provide(Rex.RexCommands.layer))
  const run = <A, E>(effect: Effect.Effect<A, E, Rex.RexCommands>) => effect.pipe(Effect.provide(Rex.RexCommands.layer))

  let orchestrator = yield* run(hq.live(Rex.standingName("orchestrator"))).pipe(Effect.mapError(toRefused))
  if (Option.isSome(orchestrator)) {
    yield* Console.log(`orchestrator: running (${orchestrator.value})`)
  } else {
    const spec = yield* orchestratorSpec(settings.machine, settings.defaultRoot)
    const handle = yield* Host.use((h) => h.start(spec)).pipe(
      Effect.provide(Rex.layer()),
      Effect.mapError((e) => new Refused({ message: `could not start the orchestrator: ${e.reason}` })),
    )
    yield* Console.log(`orchestrator: started (${handle.where})`)
    orchestrator = yield* run(hq.live(Rex.standingName("orchestrator"))).pipe(Effect.mapError(toRefused))
  }
  if (Option.isNone(orchestrator)) return yield* new Refused({ message: "the orchestrator did not stay up in Rex" })

  // The right column: the map above the runner. Whichever is missing opens beside the other.
  const running = yield* run(hq.live(Rex.mapName)).pipe(Effect.mapError(toRefused))
  const runner = yield* run(hq.live(Rex.runnerName)).pipe(Effect.mapError(toRefused))
  const map = Option.isSome(running)
    ? running.value
    : yield* run(
      Option.isSome(runner)
        ? hq.split(runner.value, "above", 45, Rex.mapName, homedir(), [...self(), "map"])
        : hq.split(orchestrator.value, "right", 42, Rex.mapName, homedir(), [...self(), "map"]),
    ).pipe(Effect.mapError(toRefused))
  yield* Console.log(`map: ${Option.isSome(running) ? "running" : "started"} (${map})`)

  if (Option.isSome(runner)) yield* Console.log(`runner: running (${runner.value})`)
  else {
    const block = yield* run(hq.split(map, "below", 55, Rex.runnerName, homedir(), [...self(), "runner", "--host", "rex"])).pipe(Effect.mapError(toRefused))
    yield* Console.log(`runner: started (${block})`)
  }

  // "Needs you": a floating layer over the orchestrator's half; it minimizes itself when nothing waits.
  const attention = yield* run(hq.live(Rex.attentionName)).pipe(Effect.mapError(toRefused))
  if (Option.isSome(attention)) yield* Console.log(`needs you: running (${attention.value})`)
  else {
    const block = yield* run(hq.float(orchestrator.value, [0.03, 0.04, 0.5, 0.55], Rex.attentionName, homedir(), [...self(), "attention"]))
      .pipe(Effect.mapError(toRefused))
    yield* Console.log(`needs you: started (${block})`)
  }

  yield* run(hq.select).pipe(Effect.ignore)
  yield* Console.log(`HQ: Rex session "${Rex.hqLabel}"`)
})

export const up = Command.make(
  "up",
  {
    host: Flag.Literals("host", ["herdr", "rex"] as const).pipe(Flag.withDescription("Where HQ opens; default the settings file's"), Flag.optional),
  },
  Effect.fn(function*(o) {
    const settings = yield* readSettings()
    const host = Option.getOrElse(o.host, () => settings.host)
    if (host === "rex") return yield* upRex(settings)
    if (host !== "herdr") {
      return yield* new Refused({ message: "the headless host has no HQ to open; run `agent-board runner`" })
    }
    if (!Bun.which("hc")) return yield* new Refused({ message: "hc is not on the PATH; agent-board up needs Herdr" })

    // 1. The orchestrator, idle, in HQ: the Herdr host opens ab-hq for it.
    const orchestrator = yield* Herdr.standingName("orchestrator")
    if (yield* live(orchestrator)) {
      yield* Console.log(`orchestrator: running (${orchestrator})`)
    } else {
      const spec = yield* orchestratorSpec(settings.machine, settings.defaultRoot)
      const handle = yield* Host.use((h) => h.start(spec)).pipe(
        Effect.provide(Herdr.layer()),
        Effect.mapError((e) => new Refused({ message: `could not start the orchestrator: ${e.reason}` })),
      )
      yield* Console.log(`orchestrator: started (${handle.where})`)
    }

    // 2. The runner, as a tab in HQ.
    if (yield* live(runnerName)) {
      yield* Console.log(`runner: running (${runnerName})`)
    } else {
      yield* sh(["hc", "rm", runnerName])
      const started = yield* sh([
        "hc", "run", "--bg", "--json", "--no-parent", "--keep", "--no-notify",
        "--label", `herdr.space=${Herdr.hqSpace}`, "--label", "agent-board.role=runner",
        "--name", runnerName, "--cwd", homedir(), "--", "agent-board", "runner",
      ])
      if (started.exitCode !== 0) return yield* new Refused({ message: `could not start the runner: ${started.stdout.trim()}` })
      yield* Console.log(`runner: started (${runnerName})`)
    }

    // 3. Show HQ.
    yield* sh(["herdr-app", "do", "space.rename", "--id", Herdr.hqSpace, "--name", Herdr.hqName])
    yield* sh(["herdr-app", "do", "space.select", "--id", Herdr.hqSpace])
    yield* Console.log(`HQ: ${Herdr.hqName}`)
  }),
).pipe(Command.withDescription("Open HQ in Herdr or Rex: the orchestrator, idle, and this machine's runner (and in Rex, the HQ map); safe to rerun"))
