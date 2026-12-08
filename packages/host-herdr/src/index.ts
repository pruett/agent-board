/**
 * The Herdr host: the agent runs interactively in a Herdr terminal (`hc run --bg`), so the user can
 * open it, watch and type. The handle's id is the terminal's address (`t7`), which any process can
 * pass back to `hc`.
 *
 * Every call to `hc` and `herdr-app` goes through `HerdrCommands`, so tests can replace it. The argv
 * of `hc run` carries the session's environment (tokens included); nothing here logs an argv.
 */
import { constants } from "node:os"
import { Context, Effect, Layer, Option, Schema, Semaphore, Stream } from "effect"
import { Digest } from "effect/crypto"
import type { PlatformError } from "effect/PlatformError"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Host, HostError, SessionHandle, type SessionSpec, type SessionStatus } from "@agent-board/runner"

export interface HerdrConfig {
  /** The herdr-core CLI. Default `hc`. */
  readonly hc?: string
  /** The Herdr app CLI, used only by `show`. Default `herdr-app`. */
  readonly herdrApp?: string
  /**
   * The terminal the runner itself runs in (`HC_TERMINAL_ID`). When it has a `herdr.space` label,
   * each session opens as its own tab in that space instead of inside the runner's tab.
   */
  readonly terminal?: string
  /** How long to watch a new session for Claude's folder-trust question. Default 20 seconds. */
  readonly settleSeconds?: number
}

export const defaults = { hc: "hc", herdrApp: "herdr-app" } as const

/** The exit code reported when a terminal ended without one (neither a code nor a signal). */
export const unknownExitCode = -1

const host = "herdr"

const fail = (operation: string, reason: string, cause?: unknown) =>
  new HostError({ host, operation, reason, ...(cause === undefined ? {} : { cause }) })

// --- Running commands -------------------------------------------------------------------------

export interface CommandResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** Runs `hc` and `herdr-app`. A non-zero exit is a result, not a failure; failing to spawn is. */
export class HerdrCommands extends Context.Service<HerdrCommands, {
  run(argv: ReadonlyArray<string>): Effect.Effect<CommandResult, HostError>
}>()("@agent-board/host-herdr/HerdrCommands") {
  /**
   * Spawns the real programs through the `ChildProcessSpawner` the program provides, so a test can
   * swap either. Never logs the argv: `hc run`'s carries the session's environment.
   */
  static readonly layer: Layer.Layer<HerdrCommands, never, ChildProcessSpawner.ChildProcessSpawner> = Layer.effect(
    HerdrCommands,
    Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      return HerdrCommands.of({
        run: (argv) =>
          collect(argv).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            // Name the program only, never its arguments.
            Effect.mapError((reason) => fail("command", `could not run ${argv[0] ?? "(nothing)"}: ${reason}`)),
          ),
      })
    }),
  )
}

/**
 * The child's exit status as a shell reports it: its exit code, or 128 plus the signal's number
 * when a signal ended it (what `Bun.spawn`'s `exited` gave). The spawner fails `exitCode` for a
 * signal exit; that failure names the signal in its cause's message, the only place it is kept.
 */
const exitStatus = (exitCode: Effect.Effect<ChildProcessSpawner.ExitCode, PlatformError>) =>
  exitCode.pipe(
    Effect.map(Number),
    Effect.catch((error) => {
      const cause = error.reason.method === "exitCode" ? error.reason.cause : undefined
      const name = cause instanceof Error ? /signal: '(\w+)'/.exec(cause.message)?.[1] : undefined
      const signal = name === undefined ? undefined : (constants.signals as Record<string, number | undefined>)[name]
      return signal === undefined ? Effect.fail(error) : Effect.succeed(128 + signal)
    }),
  )

/**
 * Runs argv to its end with stdin closed and collects stdout, stderr and the exit code; fails with
 * the kind of failure only, never the argv. The child
 * stays in our process group (`detached: false`), as a plain spawn would, so ending its scope never
 * signals a group the command left behind (`hc run --bg`'s terminal, say).
 */
const collect = (argv: ReadonlyArray<string>) =>
  Effect.scoped(Effect.gen(function*() {
    const [command, ...args] = argv
    if (command === undefined) return yield* Effect.fail("no command")
    const proc = yield* ChildProcess.make(command, args, { stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: false })
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(proc.stdout)), Stream.mkString(Stream.decodeText(proc.stderr)), exitStatus(proc.exitCode)],
      { concurrency: "unbounded" },
    )
    return { exitCode, stdout, stderr } satisfies CommandResult
  })).pipe(
    // Only the kind of failure (NotFound, PermissionDenied, ...): the platform's message and cause carry the argv.
    Effect.mapError((e) => typeof e === "string" ? e : e.reason._tag),
  )

/**
 * The `ChildProcessSpawner` the program already runs with (`BunServices` in the CLI), read when the
 * layer is built. `layer()` is typed as needing nothing because the runner builds its Host layer
 * that way; it dies naming the gap when no spawner is there.
 */
const ambientSpawner: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner> = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner).pipe(
    Effect.flatMap(Option.match({
      onNone: () => Effect.die(new Error("no ChildProcessSpawner: provide BunServices.layer to run hc")),
      onSome: Effect.succeed,
    })),
  ),
)

// --- Names ------------------------------------------------------------------------------------

/**
 * 16 hex digits of the SHA-256 of the whole name: a stable suffix for names that had to change.
 * SHA-256 runs on WebCrypto, which is async, so this is an Effect; it brings its own Digest layer.
 */
const shortHash = (text: string) =>
  Digest.Digest.use((d) => d.digestHex(Digest.sha256, new TextEncoder().encode(text))).pipe(
    Effect.map((hex) => hex.slice(0, 16)),
    Effect.provide(Digest.layerWebCrypto),
  )

/** A valid Herdr name (1 to 32 of `a-z 0-9 - _`) derived from a session name; the same input gives the same name. */
export const herdrName = (name: string): Effect.Effect<string> => {
  const clean = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "")
  if (clean === name && clean.length >= 1 && clean.length <= 32) return Effect.succeed(clean)
  // 15 + "-" + 16 = 32 at most.
  const kept = clean.slice(0, 15).replace(/-+$/, "")
  return shortHash(name).pipe(Effect.map((hash) => `${kept === "" ? "session" : kept}-${hash}`))
}

/** The orchestrator's own space, agent-board's HQ (like fleet's `fleet-hq`), and the name it shows. */
export const hqSpace = "ab-hq"
export const hqName = "🧭 agent-board"

/** The hc name of a role's standing session: `ab-orchestrator`, or `ab-lead-<project>`. */
export const standingName = (role: "orchestrator" | "lead", project?: string): Effect.Effect<string> =>
  role === "orchestrator" ? Effect.succeed("ab-orchestrator") : herdrName(`ab-lead-${project ?? ""}`)

/** The standing session a spec belongs to: the orchestrator's, or its project's lead's. Contributors have none. */
const standingNameOf = (spec: SessionSpec): Effect.Effect<Option.Option<string>> =>
  spec.role === "orchestrator"
    ? Effect.asSome(standingName("orchestrator"))
    : spec.role === "lead" && spec.project !== undefined
    ? Effect.asSome(standingName("lead", spec.project))
    : Effect.succeedNone

/**
 * Whether a handle's id names a standing session. Those are hc names starting `ab-`; every other
 * session's id is its terminal address (`t7`), which never does.
 */
export const isStanding = (id: string): boolean => id.startsWith("ab-")

/** Replaces every env value (longest first) in text meant for an error, so tokens never reach a log. */
export const redact = (text: string, env: Readonly<Record<string, string>>): string =>
  Object.values(env)
    .filter((value) => value !== "")
    .sort((x, y) => y.length - x.length)
    .reduce((out, value) => out.split(value).join("[redacted]"), text)

// --- hc's JSON --------------------------------------------------------------------------------

const RunOutput = Schema.Struct({
  address: Schema.String,
  first_message: Schema.optionalKey(Schema.NullOr(Schema.Struct({
    sent: Schema.Boolean,
    reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }))),
})

const LabelsOutput = Schema.Struct({
  labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
})

const GetOutput = Schema.Struct({
  address: Schema.optionalKey(Schema.String),
  state: Schema.String,
  /** What the agent reports, once it does: `{ state: "working" | "done" | "blocked", ... }`. */
  status: Schema.optionalKey(Schema.NullOr(Schema.Struct({ state: Schema.optionalKey(Schema.String) }))),
  exit_code: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  signal: Schema.optionalKey(Schema.NullOr(Schema.Int)),
})

const LsOutput = Schema.Struct({
  terminals: Schema.Array(Schema.Struct({ name: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
})

const ErrorOutput = Schema.Struct({
  error: Schema.Struct({ kind: Schema.String, message: Schema.optionalKey(Schema.String) }),
})

const decodeJson = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, text: string) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(schema))(text.trim())

/** True when hc says the terminal does not exist. */
const isNotFound = (result: CommandResult) =>
  Option.match(decodeJson(ErrorOutput, result.stdout || result.stderr), {
    onNone: () => false,
    onSome: (e) => e.error.kind === "not_found",
  })

/** hc's own words for a failure, never the argv. */
const describe = (result: CommandResult) =>
  Option.match(decodeJson(ErrorOutput, result.stdout || result.stderr), {
    onNone: () => (result.stderr.trim() || result.stdout.trim() || "no output").slice(0, 500),
    onSome: (e) => e.error.message ?? e.error.kind,
  })

// --- The host ---------------------------------------------------------------------------------

/** Builds the Herdr Host on top of whatever `HerdrCommands` is provided. */
export const make = (config: HerdrConfig = {}) =>
  Effect.gen(function*() {
    const commands = yield* HerdrCommands
    const hc = config.hc ?? defaults.hc
    const herdrApp = config.herdrApp ?? defaults.herdrApp

    const addressOf = (operation: string, handle: SessionHandle) =>
      handle.host === host && handle.id !== ""
        ? Effect.succeed(handle.id)
        : Effect.fail(fail(operation, `not a herdr handle: host "${handle.host}", id "${handle.id}"`))

    // The runner's own Herdr space, if it has one: sessions become tabs there rather than children of the runner's tab.
    const space = config.terminal === undefined
      ? Option.none<string>()
      : yield* commands.run([hc, "get", config.terminal, "--json"]).pipe(
        Effect.map((result) =>
          result.exitCode === 0
            ? decodeJson(LabelsOutput, result.stdout).pipe(Option.flatMap((out) => Option.fromNullishOr(out.labels?.["herdr.space"])))
            : Option.none<string>()
        ),
        Effect.orElseSucceed(() => Option.none<string>()),
      )
    const placement = Option.match(space, {
      onNone: () => [],
      onSome: (id) => ["--no-parent", "--label", `herdr.space=${id}`],
    })

    /** A project's Herdr space: a fixed id, so every session of the project finds it without a lookup. */
    const projectSpace = (project: string) => herdrName(project).pipe(Effect.map((name) => `ab-${name}`))

    /** The terminal's state (`live`, `exited`, ...) and address, or none when hc has no such terminal. */
    const lookup = (terminal: string) =>
      commands.run([hc, "get", terminal, "--json"]).pipe(
        Effect.map((result) => result.exitCode === 0 ? decodeJson(GetOutput, result.stdout) : Option.none()),
        Effect.orElseSucceed(() => Option.none<typeof GetOutput.Type>()),
      )
    const isLive = (terminal: string) =>
      lookup(terminal).pipe(Effect.map((got) => Option.isSome(got) && got.value.state === "live"))

    /** One start at a time per standing session, so two tasks claimed together never open it twice. */
    const locks = new Map<string, Semaphore.Semaphore>()
    const locked = (name: string) => {
      let lock = locks.get(name)
      if (lock === undefined) locks.set(name, lock = Semaphore.makeUnsafe(1))
      return lock.withPermit
    }

    /**
     * After fleet's `settle`: Claude asks before working in a folder it has not seen, and would wait
     * there for a person. Watch the new session until it works or is idle, choosing "Yes, I trust
     * this folder" if asked; give up quietly after about 20 seconds. The runner chose the folder.
     */
    const settle = (terminal: string) =>
      Effect.gen(function*() {
        for (let i = 0; i < (config.settleSeconds ?? 20) * 2; i++) {
          const screen = yield* commands.run([hc, "read", terminal, "--lines", "0"]).pipe(
            Effect.map((r) => (r.exitCode === 0 ? r.stdout : "")),
            Effect.orElseSucceed(() => ""),
          )
          if (screen.includes("trust this folder")) {
            const chosen = screen.split("\n").find((line) => line.includes("❯")) ?? ""
            yield* commands.run([hc, "keys", terminal, ...(chosen.includes("Yes") ? [] : ["down"]), "enter"]).pipe(Effect.ignore)
            return
          }
          const got = yield* lookup(terminal)
          if (Option.isNone(got) || got.value.state !== "live") return
          const agent = got.value.status?.state
          if (agent === "working" || agent === "done") return
          yield* Effect.sleep("500 millis")
        }
      })

    /**
     * A standing session, after fleet's Captain and leads: one orchestrator for the board, opened as
     * the first pane of its own HQ space (`ab-hq`), and one lead per project, opened as the
     * first pane of the project's space. It lives across tasks: the first task starts it with the
     * whole prompt; each later one is sent into it as a message with the task alone.
     */
    const startStanding = (spec: SessionSpec, name: string) =>
      locked(name)(Effect.gen(function*() {
        const startFailed = (reason: string) => fail("start", redact(reason, spec.env))
        const got = yield* lookup(name)
        if (Option.isSome(got) && got.value.state === "live") {
          const sent = yield* commands.run([hc, "send", name, spec.followUp ?? spec.prompt]).pipe(
            Effect.mapError((e) => startFailed(e.reason)),
          )
          if (sent.exitCode !== 0) return yield* startFailed(`hc send failed for "${name}": ${describe(sent)}`)
          return new SessionHandle({ host, id: name, where: `Herdr: sent to the standing ${spec.role}, "${name}"` })
        }
        if (Option.isSome(got)) yield* commands.run([hc, "rm", name]).pipe(Effect.ignore)
        const [spaceId, spaceName] = spec.role === "lead" && spec.project !== undefined
          ? [yield* projectSpace(spec.project), spec.project]
          : [hqSpace, hqName]
        // A standing session works on many tasks, so its environment names none; each task's message does.
        const { AGENT_BOARD_TASK: _, ...env } = spec.env
        const envArgs = Object.entries(env).map(([k, v]) => `${k}=${v}`)
        const result = yield* commands.run([
          hc, "run", "--bg", "--json", "--no-parent", "--keep", "--no-notify",
          "--label", `herdr.space=${spaceId}`, "--label", `agent-board.role=${spec.role}`,
          ...(spec.project === undefined ? [] : ["--label", `agent-board.project=${spec.project}`]),
          "--name", name, "--cwd", spec.cwd, "--", "env", ...envArgs, ...spec.command, ...(spec.promptArgs ?? []), spec.prompt,
        ]).pipe(Effect.mapError((e) => startFailed(e.reason)))
        if (result.exitCode !== 0) return yield* startFailed(`hc run failed for "${name}": ${describe(result)}`)
        const out = decodeJson(RunOutput, result.stdout)
        if (Option.isNone(out)) return yield* startFailed(`hc run printed no terminal address for "${name}"`)
        yield* settle(out.value.address)
        if (spaceName !== undefined) {
          yield* commands.run([herdrApp, "do", "space.rename", "--id", spaceId, "--name", spaceName]).pipe(Effect.ignore)
        }
        const where = spec.role === "lead" ? `space ${spec.project}` : "HQ"
        return new SessionHandle({ host, id: name, where: `Herdr: standing ${spec.role} in ${where}, "${name}" (${out.value.address})` })
      }))

    /**
     * Where a contributor goes: under its project's standing lead, listed beneath it, when the lead
     * runs; else a tab in the project's space; anything outside a project opens a tab in the runner's space.
     */
    const layout = (spec: SessionSpec) =>
      Effect.gen(function*() {
        if (spec.project === undefined) return { args: placement, where: "tab" as const }
        const lead = yield* standingName("lead", spec.project)
        if (yield* isLive(lead)) return { args: ["--parent", lead], where: "child" as const }
        return { args: ["--no-parent", "--label", `herdr.space=${yield* projectSpace(spec.project)}`], where: "tab" as const }
      })

    const start = Effect.fn("HerdrHost.start")(function*(spec: SessionSpec) {
      const standing = yield* standingNameOf(spec)
      if (Option.isSome(standing)) return yield* startStanding(spec, standing.value)
      const name = yield* herdrName(spec.name)
      // Everything start puts in an error goes through here: hc may echo the argv, which holds the env.
      const startFailed = (reason: string) => fail("start", redact(reason, spec.env))
      // hc run does not pass our environment on, so the agent gets it through `env`.
      const envArgs = Object.entries(spec.env).map(([k, v]) => `${k}=${v}`)
      const placed = yield* layout(spec)
      const labels = [
        "--label", `agent-board.role=${spec.role}`,
        ...(spec.project === undefined ? [] : ["--label", `agent-board.project=${spec.project}`]),
        ...(spec.env.AGENT_BOARD_TASK === undefined ? [] : ["--label", `agent-board.task=${spec.env.AGENT_BOARD_TASK}`]),
      ]
      const argv = [
        hc, "run", "--bg", "--json", "--outlive-parent", "--no-notify", ...placed.args, ...labels,
        "--name", name, "--cwd", spec.cwd, "--", "env", ...envArgs, ...spec.command, ...(spec.promptArgs ?? []), spec.prompt,
      ]
      const result = yield* commands.run(argv).pipe(Effect.mapError((e) => startFailed(e.reason)))
      if (result.exitCode !== 0) return yield* startFailed(`hc run failed for "${name}": ${describe(result)}`)
      const out = decodeJson(RunOutput, result.stdout)
      if (Option.isNone(out)) return yield* startFailed(`hc run printed no terminal address for "${name}"`)
      const { address, first_message } = out.value
      if (first_message && first_message.sent === false) {
        return yield* startFailed(
          `first message not sent to ${address} ("${name}")${first_message.reason ? `: ${first_message.reason}` : ""}`,
        )
      }
      yield* settle(address)
      const where = placed.where === "child"
        ? `Herdr: under the ${spec.project} lead, "${spec.name}" (${address})`
        : spec.project !== undefined && Option.isSome(space)
        ? `Herdr: tab in space ${spec.project}, "${spec.name}" (${address})`
        : `Herdr tab "${spec.name}" (${address})`
      return new SessionHandle({ host, id: address, where })
    })

    const status = Effect.fn("HerdrHost.status")(function*(handle: SessionHandle) {
      const address = yield* addressOf("status", handle)
      const result = yield* commands.run([hc, "get", address, "--json"]).pipe(Effect.mapError((e) => fail("status", e.reason, e)))
      if (result.exitCode !== 0) {
        if (isNotFound(result)) return { _tag: "Exited", code: unknownExitCode } satisfies SessionStatus
        return yield* fail("status", `hc get ${address} failed: ${describe(result)}`)
      }
      const got = decodeJson(GetOutput, result.stdout)
      if (Option.isNone(got)) return yield* fail("status", `hc get ${address} printed something unexpected`)
      const { state, exit_code, signal } = got.value
      if (state === "live") return { _tag: "Running" } satisfies SessionStatus
      const code = exit_code ?? (signal ? 128 + signal : unknownExitCode)
      return { _tag: "Exited", code } satisfies SessionStatus
    })

    const stop = Effect.fn("HerdrHost.stop")(function*(handle: SessionHandle) {
      const address = yield* addressOf("stop", handle)
      // A standing session outlives each of its tasks; only its own exit, or a person, ends it.
      if (isStanding(address)) return
      // `hc kill` hangs up, then escalates; a finished terminal succeeds, a missing one is already gone.
      const result = yield* commands.run([hc, "kill", address, "--json"]).pipe(Effect.mapError((e) => fail("stop", e.reason, e)))
      if (result.exitCode !== 0 && !isNotFound(result)) return yield* fail("stop", `hc kill ${address} failed: ${describe(result)}`)
    })

    const show = Effect.fn("HerdrHost.show")(function*(handle: SessionHandle) {
      const id = yield* addressOf("show", handle)
      // A standing session's handle is its name; herdr-app focuses by address.
      const address = isStanding(id)
        ? Option.match(yield* lookup(id), { onNone: () => id, onSome: (got) => got.address ?? id })
        : id
      const focused = yield* commands.run([herdrApp, "do", "agent.focus", "--terminal", address]).pipe(Effect.option)
      if (Option.isSome(focused) && focused.value.exitCode === 0) return
      // No window (or no herdr-app at all) is fine: there is nothing to bring forward.
      const app = yield* commands.run([herdrApp, "status"]).pipe(Effect.option)
      if (Option.isNone(app) || app.value.exitCode !== 0) return
      return yield* fail("show", `herdr-app could not focus ${address}: ${Option.isSome(focused) ? describe(focused.value) : "did not run"}`)
    })

    /** The projects with a standing lead: live terminals named ab-lead-…, read for their agent-board.project label. */
    const projects = Effect.fn("HerdrHost.projects")(function*() {
      const result = yield* commands.run([hc, "ls", "--json"]).pipe(Effect.mapError((e) => fail("projects", e.reason, e)))
      if (result.exitCode !== 0) return yield* fail("projects", `hc ls failed: ${describe(result)}`)
      const listed = decodeJson(LsOutput, result.stdout)
      if (Option.isNone(listed)) return yield* fail("projects", "hc ls printed something unexpected")
      const found = new Set<string>()
      for (const t of listed.value.terminals) {
        if (!t.name?.startsWith("ab-lead-")) continue
        const got = yield* commands.run([hc, "get", t.name, "--json"]).pipe(Effect.option)
        if (Option.isNone(got) || got.value.exitCode !== 0) continue
        const labels = decodeJson(LabelsOutput, got.value.stdout).pipe(Option.flatMap((o) => Option.fromNullishOr(o.labels)))
        const project = Option.getOrUndefined(labels)?.["agent-board.project"]
        if (project !== undefined && t.name === (yield* standingName("lead", project))) found.add(project)
      }
      return [...found]
    })

    /** End the project's standing lead (its contributors are its children and end with it) and close its space. */
    const closeProject = Effect.fn("HerdrHost.closeProject")(function*(project: string) {
      const lead = yield* standingName("lead", project)
      const killed = yield* commands.run([hc, "kill", lead, "--json"]).pipe(Effect.mapError((e) => fail("closeProject", e.reason, e)))
      if (killed.exitCode !== 0 && !isNotFound(killed)) return yield* fail("closeProject", `hc kill ${lead} failed: ${describe(killed)}`)
      yield* commands.run([hc, "rm", lead]).pipe(Effect.ignore)
      yield* commands.run([herdrApp, "do", "space.close", "--id", yield* projectSpace(project), "--confirmed", "true"]).pipe(Effect.ignore)
    })

    return Host.of({ start, status, stop, show, projects, closeProject })
  })

/** The Herdr Host over a `HerdrCommands` the caller provides (tests use a fake). */
export const layerNoDeps = (config: HerdrConfig = {}): Layer.Layer<Host, never, HerdrCommands> => Layer.effect(Host, make(config))

/** The Herdr Host, running the real `hc` and `herdr-app` through the program's `ChildProcessSpawner`; the runner's terminal comes from `HC_TERMINAL_ID` unless given. */
export const layer = (config: HerdrConfig = {}): Layer.Layer<Host> =>
  layerNoDeps({ ...(process.env.HC_TERMINAL_ID ? { terminal: process.env.HC_TERMINAL_ID } : {}), ...config })
    .pipe(Layer.provide(HerdrCommands.layer), Layer.provide(ambientSpawner))
