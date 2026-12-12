/** The machine: init (the settings file) and the runner. */
import { homedir } from "node:os"
import { ChildProcessSpawner } from "effect/process"
import { Console, Duration, Effect, FileSystem, Layer, Logger, Option, Path, Redacted, Result, Schema, Semaphore } from "effect"
import { Command, Flag } from "effect/cli"
import { meaningsOf, protocolLayer, Read, type Role, Role as RoleSchema, roles as allRoles } from "@agent-board/protocol"
import { Host, run as runRunner, Runner, type RunnerConfig, SessionSpec, withPreflight } from "@agent-board/runner"
import * as Headless from "@agent-board/host-headless"
import * as Herdr from "@agent-board/host-herdr"
import * as Rex from "@agent-board/host-rex"
import { manual } from "../assets.ts"
import { jevClassifier, openProjects } from "../jev.ts"
import { loadAgents, opReferences, sessionAgent, sessionSecretEnv } from "../agentsConfig.ts"
import { readOpRef } from "../opRef.ts"
import { startOpShare } from "../opShare.ts"
import { Refused, Usage } from "../errors.ts"
import { json, printJson } from "../io.ts"
import { machineId } from "../machineId.ts"
import { sessionBinDir } from "../sessionBin.ts"
import { diskStat, nudgeMap, ownBinary, pidAlive, readHqSession, readMapRecord, rexRestartMap, watchHq } from "../hqWatch.ts"
import { writeConfigFolder, writtenLines } from "./config.ts"
import { reasonOf } from "./map.ts"
import { self } from "./up.ts"
import {
  BoardUrl,
  decodeSettings,
  defaultMachine,
  expandHome,
  detectHost,
  HostName,
  MachineName,
  hasSettings,
  hostSlug,
  readConfigText,
  readRawConfig,
  readSettings,
  type Settings,
  settingsPath,
  writeSettings,
} from "../settings.ts"

/** The roles that run as agents: everyone but the owner. */
const agentRoles = allRoles.filter((r): r is Exclude<Role, "owner"> => r !== "owner")

const list = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional)

const split = (text: string) => text.split(",").map((s) => s.trim()).filter((s) => s.length > 0)

const decodeRoles = (text: string): Effect.Effect<ReadonlyArray<Role>, Usage> =>
  Effect.forEach(split(text), (r) =>
    Schema.is(RoleSchema)(r) ? Effect.succeed(r) : Effect.fail(new Usage({ message: `${r} is not a role: use ${agentRoles.join(", ")}` })))


export const init = Command.make(
  "init",
  {
    url: Flag.String("url").pipe(Flag.withDescription("The board's URL, https://…/api/board"), Flag.withSchema(BoardUrl)),
    token: Flag.String("token").pipe(Flag.withDescription("The board's token, shared by every role")),
    machine: Flag.String("machine").pipe(
      Flag.withDescription("This machine's name, saved in the file; default <host>-<6 hex of a hash of the machine's id>, read fresh each run and not saved"),
      Flag.withSchema(MachineName),
      Flag.optional,
    ),
    roles: list("roles", `Roles this machine's runner serves, comma separated; default ${agentRoles.join(",")}`),
    max: Flag.Int("max").pipe(Flag.withDescription("Sessions at once on this machine"), Flag.withDefault(4)),
    root: Flag.String("root").pipe(
      Flag.withDescription("Where a project without a working directory runs"),
      Flag.withDefault("~/agent-board/work"),
    ),
    agent: Flag.String("agent").pipe(Flag.withDescription("The agent command for every role, default claude"), Flag.optional),
    printFlag: Flag.String("print-flag").pipe(Flag.withDescription("Headless host: the flag before the prompt, default -p"), Flag.optional),
    logDir: Flag.String("log-dir").pipe(Flag.withDescription("Headless host: where session logs go"), Flag.optional),
    checkEvery: Flag.Finite("check-every").pipe(Flag.withDescription("Seconds between checks on a running session, default 15"), Flag.optional),
    lease: Flag.Int("lease").pipe(Flag.withDescription("Seconds a claim lasts between renewals, 30 to 3600; default the board's"), Flag.optional),
    sessionLimit: Flag.Finite("session-limit").pipe(
      Flag.withDescription("Minutes a session may run before it is stopped and its task given to the next session, default 120"),
      Flag.optional,
    ),
    force: Flag.Boolean("force").pipe(Flag.withDescription("Replace the board settings in an existing config file"), Flag.withDefault(false)),
    json,
  },
  Effect.fn(function*(o) {
    const path = yield* settingsPath()
    const paths = yield* Path.Path
    if (hasSettings(yield* readRawConfig(path)) && !o.force) {
      return yield* new Refused({ message: `${path} exists; pass --force to replace it` })
    }
    const roles = Option.isSome(o.roles) ? yield* decodeRoles(o.roles.value) : agentRoles
    const headless = {
      ...(Option.isSome(o.printFlag) ? { printFlag: o.printFlag.value } : {}),
      ...(Option.isSome(o.logDir) ? { logDir: paths.resolve(expandHome(o.logDir.value)) } : {}),
    }
    const command = Option.map(o.agent, (a) => a.split(/\s+/).filter((s) => s.length > 0))
    const raw = {
      url: o.url,
      ...(Option.isSome(o.machine) ? { machine: o.machine.value } : {}),
      token: o.token,
      serve: roles,
      maxSessions: o.max,
      defaultRoot: paths.resolve(expandHome(o.root)),
      ...(Option.isSome(command) ? { commands: Object.fromEntries(agentRoles.map((r) => [r, command.value])) } : {}),
      ...(Option.isSome(o.checkEvery) ? { checkEvery: o.checkEvery.value } : {}),
      ...(Option.isSome(o.lease) ? { lease: o.lease.value } : {}),
      ...(Option.isSome(o.sessionLimit) ? { sessionLimit: o.sessionLimit.value } : {}),
      ...(Object.keys(headless).length > 0 ? { headless } : {}),
    }
    const settings = yield* decodeSettings(raw, path)
    // A new machine: the whole config folder from the template first, as `config init` writes it.
    const folder = (yield* readConfigText(path)) === undefined ? yield* writeConfigFolder({ update: false }) : undefined
    yield* writeSettings(settings, path)
    if (o.json) return yield* printJson({ path, machine: settings.machine, url: settings.url })
    if (folder !== undefined) for (const line of writtenLines(folder)) yield* Console.log(line)
    yield* Console.log(`wrote ${path} for machine ${settings.machine}; next: agent-board runner`)
  }),
).pipe(Command.withDescription("Write this machine's board settings into config.toml (with the config folder from the template, when there is none); refuses to replace them without --force"))

/**
 * Makes a missing default working directory before the host starts a session there. A saved
 * working directory that is gone (a worktree deleted when its work landed) falls back to the
 * default one, so the session still starts, and says so in the runner's log.
 */
const makingDefaultDirs = (defaultRoot: string) =>
  Layer.effect(
    Host,
    Effect.gen(function*() {
      const host = yield* Host
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const root = defaultRoot.replace(/\/+$/, "") + paths.sep
      const exists = (dir: string) => fs.exists(dir).pipe(Effect.orElseSucceed(() => false))
      return Host.of({
        ...host,
        start: (spec) =>
          Effect.gen(function*() {
            let cwd = spec.cwd
            if (!cwd.startsWith(root) && !(yield* exists(cwd))) {
              const fallback = root + (spec.project ?? "orchestrator")
              yield* Effect.logWarning("working directory is gone; using the default").pipe(
                Effect.annotateLogs({ gone: cwd, using: fallback }),
              )
              cwd = fallback
            }
            if (cwd.startsWith(root) && !(yield* exists(cwd))) yield* fs.makeDirectory(cwd, { recursive: true }).pipe(Effect.orDie)
            return yield* host.start(cwd === spec.cwd ? spec : new SessionSpec({ ...spec, cwd }))
          }),
      })
    }),
  )

const hostLayer = (name: HostName, settings: Settings): Layer.Layer<Host, never, FileSystem.FileSystem | Path.Path> =>
  (name === "herdr"
    ? Herdr.layer()
    : name === "rex"
    ? Rex.layer()
    : Headless.layer({
      ...(settings.headless?.printFlag !== undefined ? { printFlag: settings.headless.printFlag } : {}),
      ...(settings.headless?.logDir !== undefined ? { logDir: settings.headless.logDir } : {}),
    })).pipe(
      // Each start: the working directory made first, then the preflight in it, then the host.
      (inner) => withPreflight().pipe(Layer.provide(inner)),
      (inner) => makingDefaultDirs(settings.defaultRoot).pipe(Layer.provide(inner)),
    )

export const runner = Command.make(
  "runner",
  {
    roles: list("roles", "Roles to serve, comma separated; default the settings file's"),
    projects: list("projects", "Projects to serve, comma separated; default every project"),
    host: Flag.Literals("host", HostName.literals).pipe(
      Flag.withDescription("Where sessions run; default where agent-board runs (Rex, Herdr), else Rex; AGENT_BOARD_HOST sets it too"),
      Flag.optional,
    ),
    max: Flag.Int("max").pipe(Flag.withDescription("Sessions at once; default the settings file's"), Flag.optional),
    sessionLimit: Flag.Finite("session-limit").pipe(
      Flag.withDescription("Minutes a session may run before it is stopped and its task given to the next session; default the settings file's, else 120"),
      Flag.optional,
    ),
    json: Flag.Boolean("json").pipe(Flag.withDescription("Log one JSON object per line"), Flag.withDefault(false)),
  },
  Effect.fn(function*(o) {
    const settings = yield* readSettings()
    const roles = Option.isSome(o.roles) ? yield* decodeRoles(o.roles.value) : settings.serve
    const served = roles.filter((r) => r !== "owner")
    if (served.length === 0) return yield* new Usage({ message: "no roles to serve: give --roles or set serve in the config file" })
    const projects = Option.match(o.projects, { onNone: () => [], onSome: split })
    const maxSessions = Option.getOrElse(o.max, () => settings.maxSessions)
    if (maxSessions < 1) return yield* new Usage({ message: "--max must be at least 1" })
    const sessionLimit = Option.orElse(o.sessionLimit, () => Option.fromNullishOr(settings.sessionLimit))
    if (Option.isSome(sessionLimit) && !(sessionLimit.value > 0)) {
      return yield* new Usage({ message: "--session-limit must be above 0 minutes" })
    }
    const slots = yield* Semaphore.make(maxSessions)
    // The runner reads the agents config for every session, with this process's file system.
    const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    const token = () => settings.token
    const config: RunnerConfig = {
      machine: settings.machine,
      roles: served,
      ...(projects.length > 0 ? { projects } : {}),
      maxSessions,
      slots,
      ...(settings.checkEvery !== undefined ? { checkEvery: `${settings.checkEvery * 1000} millis` as const } : {}),
      ...(Option.isSome(sessionLimit) ? { sessionLimit: Duration.millis(sessionLimit.value * 60_000) } : {}),
      defaultRoot: settings.defaultRoot,
      manual,
      agents: () => loadAgents({ settings }).pipe(Effect.provideContext(platform)),
      boardUrl: settings.url,
      // Sessions run this runner's agent-board: its directory, or a shim, first on their PATH.
      binDir: sessionBinDir(),
      token,
      // op:// values: read here, once per process; sessions get the values and never run op.
      resolveRef: (ref) => readOpRef(ref, process.env, settings.opAccount),
      secretEnv: sessionSecretEnv(settings),
    }
    const hostName = Option.getOrElse(o.host, () => detectHost())
    yield* Effect.logInfo("sessions run in " + hostName)
    const host = hostLayer(hostName, settings)
    const boardConfig = {
      url: settings.url,
      token: Redacted.value(settings.token),
      ...(settings.lease !== undefined ? { lease: settings.lease } : {}),
    }
    const caller = (role: Role) => ({ role, machine: settings.machine, project: Option.none(), task: Option.none() })
    // How long each claim looks for a ready task before it looks again (default 20 s); the tests shorten it.
    const claimWait = Number(process.env.AGENT_BOARD_CLAIM_WAIT)
    const claims = claimWait > 0 ? { wait: Duration.millis(claimWait * 1000) } : {}
    // Jev proposes each owner request's intent, when this machine has a TypeSafe key.
    // The key: TYPESAFE_API_KEY in the config's env (a literal, or "$NAME" read from this process), else this process's.
    const agents = yield* loadAgents({ settings }).pipe(Effect.mapError((e) => new Refused({ message: e.reason })))
    // Read every op:// value now, while someone may be here to unlock 1Password; sessions reuse them.
    for (const ref of opReferences(agents)) {
      const read = readOpRef(ref, process.env, settings.opAccount)
      if (read._tag === "Failure") yield* Effect.logWarning("an agents env value could not be read; its sessions will fail", { reason: read.failure })
    }
    const orchestratorEnv = (yield* sessionAgent(agents, "orchestrator", {}, { resolveRefs: { account: settings.opAccount } })).env
    // Share the config file's op:// values with this machine's other agent-board processes (the Rex
    // palette, the map, board serve, the owner's commands), so 1Password asks once per runner (opShare.ts).
    const configPath = yield* settingsPath()
    // Every op:// value in the file, whatever its key ([board] databaseUrl, [gateway] boardToken,
    // tokens), is read now too, in this one unlock.
    // A reference that could not be read and a socket that could not be opened are each said.
    const started = startOpShare({ configPath, env: process.env, account: settings.opAccount })
    for (const reason of started.failed) {
      yield* Effect.logWarning("a config file op:// value could not be read; processes that need it will run op", { reason })
    }
    if (started.shareFailed !== undefined) {
      yield* Effect.logWarning("could not share 1Password values; other agent-board processes will run op", { reason: started.shareFailed })
    }
    const share = started.share
    const fallbackKey = orchestratorEnv.TYPESAFE_API_KEY ?? process.env.TYPESAFE_API_KEY
    const typesafeKey = fallbackKey === undefined || fallbackKey === "" ? undefined : Redacted.make(fallbackKey)
    const classifier = typesafeKey === undefined ? undefined : jevClassifier({
      key: typesafeKey,
      projects: openProjects.pipe(
        Effect.provide(protocolLayer(boardConfig, caller("orchestrator"))),
        Effect.orElseSucceed(() => []),
      ),
      // The machine's config.toml [intents], read for each request.
      meanings: config.agents().pipe(
        Effect.flatMap((a) =>
          a.phases === undefined ? Effect.fail(a.phasesError ?? "no intents loaded") : Effect.succeed(meaningsOf(a.phases.intents))
        ),
      ),
    })
    if (served.includes("orchestrator")) {
      yield* Effect.logInfo(classifier === undefined ? "no TypeSafe key: requests go in without a proposed intent" : "Jev proposes each request's intent")
    }
    // The take-in watch approves a plan on the owner's plain reply with this machine's [routes] and
    // pipeline order, read at each approve, as `plan approve` reads them.
    const routes = config.agents().pipe(
      Effect.mapError((e) => e.reason),
      Effect.flatMap((a) =>
        a.phases === undefined
          ? Effect.fail(a.phasesError ?? "no phases loaded")
          : Effect.succeed({ routes: a.file.routes ?? {}, order: a.phases.order })
      ),
    )
    // One claim loop per role, so each role's log lines and session slots read on their own.
    const each = served.map((role) =>
      runRunner.pipe(
        Effect.provide(Runner.layer({ ...config, roles: [role] })),
        Effect.provide(
          role === "orchestrator"
            ? protocolLayer(boardConfig, caller(role), claims, classifier, routes)
            : protocolLayer(boardConfig, caller(role), claims),
        ),
        Effect.annotateLogs({ serving: role }),
      )
    )
    // In Rex, the runner keeps HQ's map showing every question waiting on the owner (hqWatch.ts).
    const spawner = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()
    const rexLayer = Rex.RexCommands.layer.pipe(Layer.provide(Layer.succeedContext(spawner)))
    const rexRun = (argv: ReadonlyArray<string>) => Rex.RexCommands.use((r) => r.run(argv)).pipe(Effect.provide(rexLayer))
    const watch = hostName !== "rex" ? [] : [
      watchHq({
        binary: ownBinary(),
        stat: diskStat,
        now: Date.now,
        questions: Read.use((r) => r.questions()).pipe(
          Effect.provide(protocolLayer(boardConfig, caller("owner"))),
          Effect.map((qs) => Result.succeed(qs.map((q) => String(q.task.id)))),
          Effect.catch((e) => Effect.succeed(Result.fail(reasonOf(e)))),
        ),
        mapRecord: () => readMapRecord(),
        mapAlive: (record) => Effect.sync(() => pidAlive(record.pid)),
        restartMap: rexRestartMap(rexRun, Rex.mapName),
        hq: Rex.hq.pipe(
          Effect.flatMap((hq) =>
            Effect.gen(function*() {
              const session = yield* hq.session
              if (Option.isNone(session)) return undefined
              return { session: session.value, map: Option.getOrUndefined(yield* hq.live(Rex.mapName)) }
            })
          ),
          Effect.provide(rexLayer),
          Effect.orElseSucceed(() => undefined),
        ),
        ownHq: () => readHqSession(),
        unrecorded: (block) => ({ pid: 0, block, cwd: homedir(), argv: [...self(), "map"] }),
        openMap: Rex.hq.pipe(
          Effect.flatMap((hq) => hq.openMap(homedir(), [...self(), "map"])),
          Effect.provide(rexLayer),
          Effect.mapError((e) => e.reason),
          Effect.asVoid,
        ),
        nudge: (ids) => {
          try {
            nudgeMap(ids)
          } catch {
            // The map still reads the board every few seconds.
          }
        },
        log: (level, message) => (level === "warn" ? Effect.logWarning(message) : Effect.logInfo(message)).pipe(Effect.annotateLogs({ watching: "hq" })),
      }),
    ]
    yield* Effect.all([...each, ...watch], { concurrency: "unbounded", discard: true }).pipe(
      Effect.ensuring(Effect.sync(() => share?.stop())),
      Effect.provide(host),
      Effect.provide(Logger.layer([o.json ? Logger.consoleJson : Logger.consoleLogFmt])),
    )
  }),
).pipe(Command.withDescription("Claim tasks for this machine's roles and start a session for each; runs until interrupted"))

export const machine = Command.make(
  "machine",
  { json },
  Effect.fn(function*(o) {
    const path = yield* settingsPath()
    const raw = yield* readRawConfig(path)
    const named = typeof raw.machine === "string" ? raw.machine : undefined
    const id = machineId()
    const name = named ?? defaultMachine()
    const source = named !== undefined ? `machine in ${path}` : `host name ${hostSlug()} + hash of ${id.source}`
    if (o.json) return yield* printJson({ machine: name, source, ...(named === undefined ? { idSource: id.source } : {}) })
    yield* Console.log(`${name}\n  from ${source}`)
  }),
).pipe(Command.withDescription("This machine's name and where it comes from: the config file's machine, else <host>-<6 hex of a hash of the machine's id>"))

export const machineCommands = [init, runner, machine] as const
