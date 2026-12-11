/**
 * `up`: open agent-board's HQ, after `fleet up`, in Herdr or Rex. Idempotent: each part is looked
 * up by its fixed name and started only when it is not running.
 *
 * Herdr: the orchestrator, standing and idle, as the first pane of the HQ space (`ab-hq`); this
 * machine's runner as a tab there (`ab-runner`); Herdr switched to HQ.
 *
 * Rex: one Rex session, `🧭 agent-board`, whose HQ tab holds the orchestrator on the left and, on
 * the right, the HQ map (every project session and its agents, live); one logs tab holding, top to
 * bottom, `board serve` (`ab-board`), `gateway serve` (`ab-gateway`) when config.toml also has a
 * `[gateway]` table, and the brew Postgres log tailed (`ab-postgres`) when
 * config.toml has a `[board]` table, after `up` has the board's Postgres running (brew services
 * start postgresql@18) with its database (createdb), and the runner (`ab-runner`). The runner is
 * started first: when config.toml holds `op://` values, `up` waits (up to 90 s) for it to share them
 * before it starts the board and the gateway, so a cold start asks for one 1Password unlock (the
 * runner's) and the servers, which have nobody to unlock for them, never run `op`. `up` adds only
 * the missing panes, in their slots, and never opens a second logs tab. A pane counts as running when its
 * program does: an exited one is started again, and so is a board or gateway whose process runs
 * without listening on its port. The runner opens each
 * project as its own Rex session after HQ.
 */
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { Console, Effect, Option, Redacted } from "effect"
import { Command, Flag } from "effect/cli"
import { Entries } from "@agent-board/protocol"
// Only the address: `board serve` itself loads Board and pg (board.ts).
import { listenHostname } from "@agent-board/board-server/listen"
import { buildPrompt, Host, SessionSpec, sessionPath } from "@agent-board/runner"
import * as Herdr from "@agent-board/host-herdr"
import * as Rex from "@agent-board/host-rex"
import { manual } from "../assets.ts"
import { Refused, refused } from "../errors.ts"
import { agentTexts, loadMachineAgents, rolePrompt, sessionAgent, sessionSecretEnv } from "../agentsConfig.ts"
import { brewLogPath, describeCheck, ensurePostgres } from "../postgres.ts"
import { writeHqRecord } from "../hqWatch.ts"
import { configOpRefs, waitForRunner } from "../opShare.ts"
import { type BoardConfig, defaultGatewayHostname, defaultGatewayPort, detectHost, readBoardConfig, readRawConfig, readSettings, type Settings, settingsPath } from "../settings.ts"
import { sessionBinDir } from "../sessionBin.ts"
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

/**
 * The orchestrator's env: its role and machine, the session secrets, its agent env, and the PATH a
 * runner gives its sessions: `binDir` (this agent-board's directory, or its shim) first, then the
 * agent env's PATH or else this process's. So `agent-board` in the orchestrator is this one, never
 * an older install further down the PATH.
 */
export const orchestratorEnv = (
  base: Readonly<Record<string, string>>,
  agentEnv: Readonly<Record<string, string>>,
  binDir: string,
  hostPath: string | undefined,
): Record<string, string> => ({ ...base, ...agentEnv, PATH: sessionPath(binDir, agentEnv.PATH ?? hostPath) })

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
    env: orchestratorEnv({ ...base, ...sessionSecretEnv(settings) }, agent.env, sessionBinDir(), process.env.PATH),
  })
})

/** This program, as argv: the compiled binary, or `bun main.ts` when run from source. */
export const self = (): ReadonlyArray<string> =>
  process.argv[1] !== undefined && process.argv[1].endsWith(".ts")
    ? [process.execPath, "--no-env-file", process.argv[1]]
    : [process.execPath]

/**
 * The gateway's pane in HQ's logs tab, or why `up` leaves it out. No `[gateway]` table: nothing, and
 * no line. `gateway serve` reads bot tokens from the board's Postgres, so it needs `[board]` and a
 * Postgres that is ready (`ready`: Postgres came up, or the gateway is running already).
 */
export const gatewayPane = (
  config: { readonly gateway: boolean; readonly board: boolean },
  ready: boolean,
  program: ReadonlyArray<string>,
  cwd: string,
): { readonly pane?: Rex.LogsPane; readonly line?: string } => {
  if (!config.gateway) return {}
  if (!config.board) return { line: "gateway: not started ([gateway] needs a [board] table: bot tokens live in the board's database)" }
  if (!ready) return { line: "gateway: not started (Postgres is not ready)" }
  return { pane: { name: Rex.gatewayName, cwd, argv: [...program, "gateway", "serve"] } }
}

/** The address to reach a server listening on `hostname`: itself, or loopback when it listens on every address. */
const reachable = (hostname: string): string =>
  hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname

/** Whether something accepts a TCP connection on `hostname:port` now. */
const connects = (hostname: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 1000)
    const done = (ok: boolean) => {
      clearTimeout(timer)
      resolve(ok)
    }
    Bun.connect({
      hostname,
      port,
      socket: {
        open(socket) {
          socket.end()
          done(true)
        },
        data() {},
        error: () => done(false),
        connectError: () => done(false),
      },
    }).catch(() => done(false))
  })

/**
 * Whether a server listens on `hostname:port`, looking for up to `waitMs` (a program `up` started a
 * moment ago is still opening its port). What `up` asks of a board or gateway pane whose process
 * runs: a process that runs without listening (stuck before `serve`) is not "running". `hostname` is
 * the address the program listens on (`boardAddress`, `gatewayAddress`), never a guess: a board
 * serving on ::1 does not answer on 127.0.0.1.
 */
export const listening = (hostname: string, port: number, waitMs = 5000): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    const until = Date.now() + waitMs
    for (;;) {
      if (await connects(reachable(hostname), port)) return true
      if (Date.now() >= until) return false
      await Bun.sleep(250)
    }
  })

/** Where `board serve` listens for this `[board]` table and top-level url: board-server's own rule. */
export const boardAddress = (board: Pick<BoardConfig, "url" | "hostname" | "port">): { readonly hostname: string; readonly port: number } =>
  ({ hostname: listenHostname({ url: board.url, hostname: board.hostname }), port: board.port })

/** `[gateway]`'s address as written, with `gateway serve`'s defaults; no token is read. */
export const gatewayAddress = (table: unknown): { readonly hostname: string; readonly port: number } => {
  const t = typeof table === "object" && table !== null ? (table as { hostname?: unknown; port?: unknown }) : {}
  return { hostname: typeof t.hostname === "string" && t.hostname !== "" ? t.hostname : defaultGatewayHostname, port: typeof t.port === "number" ? t.port : defaultGatewayPort }
}

/** How long `up` waits for a runner it started to share 1Password values: its one `op` unlock (60 s at most) and its start. */
const runnerShareWaitMs = 90_000

/**
 * What `up` does after it starts the runner, before the board and the gateway: wait until the runner
 * shares the config file's `op://` values (opShare.ts). Those servers ask the runner first, but a
 * runner that is not listening yet is no runner to them: they would run `op` themselves, in a pane
 * with nobody to unlock 1Password, and exit after its 60 s. Nothing to wait for when the file holds
 * no `op://` value. A runner that does not share in time is said, and the servers start anyway.
 */
export const afterRunnerStarted = (options: {
  readonly configPath: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly waitMs?: number
}): Effect.Effect<void> =>
  Effect.gen(function*() {
    if (configOpRefs(options.configPath).size === 0) return
    const waitMs = options.waitMs ?? runnerShareWaitMs
    yield* Console.log("runner: started; waiting for it to share config.toml's 1Password values before the board and the gateway start (unlock 1Password if it asks)")
    const shared = yield* Effect.promise(() => waitForRunner(options.env, waitMs))
    if (!shared) {
      yield* Console.log(`runner: not sharing 1Password values after ${Math.round(waitMs / 1000)} s; the board and the gateway will run op themselves and may stop. Once the runner is up, run agent-board up again`)
    }
  })

/** HQ in Rex: the orchestrator on the left, the HQ map on the right, the service panes in one logs tab. */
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

  // The orchestrator on the left, the map filling the right (60%).
  const mapRunning = yield* run(hq.live(Rex.mapName)).pipe(Effect.mapError(toRefused))
  const map = Option.isSome(mapRunning)
    ? mapRunning.value
    : yield* run(hq.openMap(homedir(), [...self(), "map"])).pipe(Effect.mapError(toRefused))
  yield* Console.log(`map: ${Option.isSome(mapRunning) ? "running" : "started"} (${map})`)
  // This HQ is this state dir's: the runner started below (same XDG_STATE_HOME) may restart its map;
  // a runner with other state (a demo, a test) leaves it alone (hqWatch.ts).
  const hqSession = yield* run(hq.session).pipe(Effect.mapError(toRefused))
  if (Option.isSome(hqSession)) {
    yield* Effect.try({ try: () => writeHqRecord({ session: hqSession.value }), catch: (e) => e }).pipe(
      Effect.catch((e) => Console.log(`map: could not record HQ for the runner (${String(e)}); it will leave HQ's map alone`)),
    )
  }

  // The logs tab: board serve on top, gateway serve under it (with a [gateway] table), then the
  // Postgres log, the runner at the bottom. With a
  // [board] table, this machine serves the board: its Postgres first; one that will not come up
  // stops serve. Panes are started in this list's order, so the runner is first: the servers after
  // it take their op:// values from it (afterRunnerStarted).
  const wanted: Array<Rex.LogsPane> = [{
    name: Rex.runnerName,
    cwd: homedir(),
    argv: [...self(), "runner", "--host", "rex"],
    started: afterRunnerStarted({ configPath: yield* settingsPath(), env: process.env }),
  }]
  let postgresFailed: string | undefined
  let postgresReady = true
  const board = yield* readBoardConfig()
  if (Option.isSome(board)) {
    const serving = yield* run(hq.live(Rex.boardName)).pipe(Effect.mapError(toRefused))
    const check = yield* ensurePostgres(Redacted.value(board.value.databaseUrl))
    yield* Console.log(describeCheck(check))
    postgresReady = check.state !== "failed"
    if (Option.isNone(serving) && check.state === "failed") {
      postgresFailed = check.reason
      yield* Console.log("board: not started (Postgres is not ready)")
    } else {
      const at = boardAddress(board.value)
      wanted.push({
        name: Rex.boardName,
        cwd: homedir(),
        argv: [...self(), "board", "serve"],
        serving: listening(at.hostname, at.port),
      })
    }
    const log = brewLogPath()
    if (log !== undefined) wanted.push({ name: Rex.postgresName, cwd: homedir(), argv: ["tail", "-n", "50", "-F", log] })
  }
  // Only whether the table is there: `gateway serve` reads and checks it (and its tokens) itself.
  const gatewayTable = (yield* readRawConfig()).gateway
  const hasGateway = gatewayTable !== undefined
  const gatewayUp = hasGateway ? yield* run(hq.live(Rex.gatewayName)).pipe(Effect.mapError(toRefused)) : Option.none<string>()
  const gateway = gatewayPane(
    { gateway: hasGateway, board: Option.isSome(board) },
    postgresReady || Option.isSome(gatewayUp),
    self(),
    homedir(),
  )
  const at = gatewayAddress(gatewayTable)
  if (gateway.pane !== undefined) wanted.push({ ...gateway.pane, serving: listening(at.hostname, at.port) })
  if (gateway.line !== undefined) yield* Console.log(gateway.line)
  const what: Record<string, string> = {
    [Rex.runnerName]: "runner",
    [Rex.boardName]: "board",
    [Rex.gatewayName]: "gateway",
    [Rex.postgresName]: "postgres log",
  }
  for (const pane of yield* run(hq.logs(orchestrator.value, wanted)).pipe(Effect.mapError(toRefused))) {
    const did = pane.restarted ? "restarted in the logs tab (its program was running but not listening on its port)" : pane.started ? "started in the logs tab" : "running"
    yield* Console.log(`${what[pane.name]}: ${did} (${pane.blockId})`)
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
).pipe(Command.withDescription("Open HQ in Herdr or Rex: the orchestrator, idle, and this machine's runner (and in Rex, the HQ map); with [board] in config.toml, the board's Postgres (started with brew services, its database created) and in Rex board serve and the Postgres log, and with [gateway] too, gateway serve; safe to rerun"))
