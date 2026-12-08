/**
 * `up`: open agent-board's HQ, after `fleet up`, in Herdr or Rex. Idempotent: each part is looked
 * up by its fixed name and started only when it is not running.
 *
 * Herdr: the orchestrator, standing and idle, as the first pane of the HQ space (`ab-hq`); this
 * machine's runner as a tab there (`ab-runner`); Herdr switched to HQ.
 *
 * Rex: one Rex session, `🧭 agent-board`, whose HQ tab holds the orchestrator on the left and, on
 * the right, the HQ map (every project session and its agents, live); the runner in the logs tab,
 * with `board serve` beside it when config.toml has a `[board]` table, after `up` has the board's
 * Postgres running (brew services start postgresql@17) with its database (createdb), and the brew
 * Postgres log tailed under it (`ab-postgres`). The runner opens each
 * project as its own Rex session after HQ.
 */
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { Console, Effect, Option, Redacted } from "effect"
import { Command, Flag } from "effect/cli"
import { Entries } from "@agent-board/protocol"
import { buildPrompt, Host, SessionSpec } from "@agent-board/runner"
import * as Herdr from "@agent-board/host-herdr"
import * as Rex from "@agent-board/host-rex"
import { manual } from "../assets.ts"
import { Refused, refused } from "../errors.ts"
import { agentTexts, loadMachineAgents, rolePrompt, sessionAgent, sessionSecretEnv } from "../agentsConfig.ts"
import { brewLogPath, describeCheck, ensurePostgres } from "../postgres.ts"
import { detectHost, readBoardConfig, readSettings, type Settings } from "../settings.ts"
import { asCaller } from "../who.ts"

/** The runner's terminal in HQ. */
export const runnerName = "ab-runner"

/**
 * Runs argv to its end through the program's `ChildProcessSpawner` (tests can swap it) and
 * collects stdout, stderr and the exit code (128 plus the signal's number when a signal ended it).
 * Failing to spawn is a defect, as for any plain spawn, naming the program and the kind of failure
 * only: the argv can carry a session's environment.
 * The child stays in our process group, so ending it never signals what it left running (`hc run --bg`'s terminal).
 */
export const sh = (argv: ReadonlyArray<string>) =>
  Rex.collect(argv).pipe(
    Effect.mapError((kind) => new Error(`could not run ${argv[0] ?? "(nothing)"}: ${kind}`)),
    Effect.orDie,
  )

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
const orchestratorSpec = Effect.fn(function*(settings: Settings) {
  const { machine, defaultRoot } = settings
  const resolved = yield* asCaller(() =>
    Entries.use((e) => e.resolve({ project: Option.none(), role: "orchestrator", machine })).pipe(
      Effect.mapError(refused),
    )
  )
  const agents = yield* loadMachineAgents()
  const agent = yield* sessionAgent(agents, "orchestrator", resolved.settings, { resolveRefs: { account: settings.opAccount } })
  if (agent.unresolved.length > 0) return yield* new Refused({ message: `the orchestrator's env: ${agent.unresolved.join("; ")}` })
  const texts = yield* agentTexts(agents)
  const cwd = `${defaultRoot.replace(/\/+$/, "")}/orchestrator`
  mkdirSync(cwd, { recursive: true })
  const base = { AGENT_BOARD_ROLE: "orchestrator", AGENT_BOARD_MACHINE: machine }
  return new SessionSpec({
    name: "orchestrator",
    role: "orchestrator",
    cwd: Option.getOrElse(resolved.workingDirectory, () => cwd),
    command: agent.command,
    prompt: buildPrompt({
      texts,
      ...(agent.template === undefined ? {} : { template: agent.template }),
      manual,
      role: "orchestrator",
      roleDescription: rolePrompt(agent, "orchestrator", texts, resolved.roleDescription),
      notes: resolved.notes,
      taskText: texts.idle,
      env: { ...base, ...agent.promptEnv },
    }),
    env: { ...base, ...sessionSecretEnv(settings), ...agent.env },
  })
})

/** This program, as argv: the compiled binary, or `bun main.ts` when run from source. */
export const self = (): ReadonlyArray<string> =>
  process.argv[1] !== undefined && process.argv[1].endsWith(".ts")
    ? [process.execPath, "--no-env-file", process.argv[1]]
    : [process.execPath]

/** HQ in Rex: the orchestrator on the left, the HQ map on the right, the runner in its own tab. */
const upRex = Effect.fn(function*(settings: Settings) {
  if (!Bun.which("rex")) return yield* new Refused({ message: "rex is not on the PATH; agent-board up --host rex needs Rex" })
  const toRefused = (e: { readonly reason: string }) => new Refused({ message: e.reason })
  const hq = yield* Rex.hq.pipe(Effect.provide(Rex.RexCommands.layer))
  const run = <A, E>(effect: Effect.Effect<A, E, Rex.RexCommands>) => effect.pipe(Effect.provide(Rex.RexCommands.layer))

  let orchestrator = yield* run(hq.live(Rex.standingName("orchestrator"))).pipe(Effect.mapError(toRefused))
  if (Option.isSome(orchestrator)) {
    yield* Console.log(`orchestrator: running (${orchestrator.value})`)
  } else {
    const spec = yield* orchestratorSpec(settings)
    const handle = yield* Host.use((h) => h.start(spec)).pipe(
      Effect.provide(Rex.layer()),
      Effect.mapError((e) => new Refused({ message: `could not start the orchestrator: ${e.reason}` })),
    )
    yield* Console.log(`orchestrator: started (${handle.where})`)
    orchestrator = yield* run(hq.live(Rex.standingName("orchestrator"))).pipe(Effect.mapError(toRefused))
  }
  if (Option.isNone(orchestrator)) return yield* new Refused({ message: "the orchestrator did not stay up in Rex" })

  // The orchestrator on the left, the map filling the right (60%); the runner in the "logs" tab.
  const mapRunning = yield* run(hq.live(Rex.mapName)).pipe(Effect.mapError(toRefused))
  const map = Option.isSome(mapRunning)
    ? mapRunning.value
    : yield* run(hq.split(orchestrator.value, "right", 60, Rex.mapName, homedir(), [...self(), "map"])).pipe(Effect.mapError(toRefused))
  yield* Console.log(`map: ${Option.isSome(mapRunning) ? "running" : "started"} (${map})`)

  const running = yield* run(hq.live(Rex.runnerName)).pipe(Effect.mapError(toRefused))
  let runner: string
  if (Option.isSome(running)) {
    runner = running.value
    yield* Console.log(`runner: running (${runner})`)
  } else {
    runner = yield* run(hq.tab(orchestrator.value, "logs", Rex.runnerName, homedir(), [...self(), "runner", "--host", "rex"]))
      .pipe(Effect.mapError(toRefused))
    yield* Console.log(`runner: started in the logs tab (${runner})`)
  }

  // With a [board] table, this machine serves the board: its Postgres first, then `board serve`
  // beside the runner and the Postgres log under it. A Postgres that will not come up stops serve.
  let postgresFailed: string | undefined
  const board = yield* readBoardConfig()
  if (Option.isSome(board)) {
    const serving = yield* run(hq.live(Rex.boardName)).pipe(Effect.mapError(toRefused))
    const check = yield* ensurePostgres(Redacted.value(board.value.databaseUrl))
    yield* Console.log(describeCheck(check))
    let boardBlock: string | undefined
    if (Option.isSome(serving)) {
      boardBlock = serving.value
      yield* Console.log(`board: running (${serving.value})`)
    } else if (check.state === "failed") {
      postgresFailed = check.reason
      yield* Console.log("board: not started (Postgres is not ready)")
    } else {
      boardBlock = yield* run(hq.split(runner, "right", 50, Rex.boardName, homedir(), [...self(), "board", "serve"]))
        .pipe(Effect.mapError(toRefused))
      yield* Console.log(`board: started beside the runner (${boardBlock})`)
    }
    const log = brewLogPath()
    if (log !== undefined) {
      const tailing = yield* run(hq.live(Rex.postgresName)).pipe(Effect.mapError(toRefused))
      if (Option.isSome(tailing)) yield* Console.log(`postgres log: running (${tailing.value})`)
      else {
        const block = yield* run(
          hq.split(boardBlock ?? runner, boardBlock === undefined ? "right" : "below", 35, Rex.postgresName, homedir(), [
            "tail", "-n", "50", "-F", log,
          ]),
        ).pipe(Effect.mapError(toRefused))
        yield* Console.log(`postgres log: started (${block}, ${log})`)
      }
    }
  }

  yield* run(hq.select).pipe(Effect.ignore)
  yield* Console.log(`HQ: Rex session "${Rex.hqLabel}"`)
  if (postgresFailed !== undefined) return yield* new Refused({ message: `postgres: ${postgresFailed}; board serve not started` })
})

export const up = Command.make(
  "up",
  {
    host: Flag.Literals("host", ["herdr", "rex"] as const).pipe(Flag.withDescription("Where HQ opens; default where agent-board runs (Rex, Herdr), else Rex"), Flag.optional),
  },
  Effect.fn(function*(o) {
    const settings = yield* readSettings()
    const host = Option.getOrElse(o.host, () => detectHost())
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
      const spec = yield* orchestratorSpec(settings)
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
        "--name", runnerName, "--cwd", homedir(), "--", "agent-board", "runner", "--host", "herdr",
      ])
      if (started.exitCode !== 0) return yield* new Refused({ message: `could not start the runner: ${started.stdout.trim()}` })
      yield* Console.log(`runner: started (${runnerName})`)
    }

    // 3. With a [board] table, the board's Postgres (Herdr's HQ does not run board serve).
    const board = yield* readBoardConfig()
    const check = Option.isSome(board) ? yield* ensurePostgres(Redacted.value(board.value.databaseUrl)) : undefined
    if (check !== undefined) yield* Console.log(describeCheck(check))

    // 4. Show HQ.
    yield* sh(["herdr-app", "do", "space.rename", "--id", Herdr.hqSpace, "--name", Herdr.hqName])
    yield* sh(["herdr-app", "do", "space.select", "--id", Herdr.hqSpace])
    yield* Console.log(`HQ: ${Herdr.hqName}`)
    if (check?.state === "failed") return yield* new Refused({ message: `postgres: ${check.reason}` })
  }),
).pipe(Command.withDescription("Open HQ in Herdr or Rex: the orchestrator, idle, and this machine's runner (and in Rex, the HQ map); with [board] in config.toml, the board's Postgres (started with brew services, its database created) and in Rex board serve and the Postgres log; safe to rerun"))
