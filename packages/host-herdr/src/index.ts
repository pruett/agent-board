/**
 * The Herdr host: the agent runs interactively in a Herdr terminal (`hc run --bg`), so the user can
 * open it, watch and type. The handle's id is the terminal's address (`t7`), which any process can
 * pass back to `hc`.
 *
 * Every call to `hc` and `herdr-app` goes through `HerdrCommands`, so tests can replace it. The argv
 * of `hc run` carries the session's environment (tokens included); nothing here logs an argv.
 */
import { createHash } from "node:crypto"
import { Context, Effect, Layer, Option, Schema } from "effect"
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
  /** Spawns the real programs. Never logs the argv: `hc run`'s carries the session's environment. */
  static readonly layer = Layer.succeed(
    HerdrCommands,
    HerdrCommands.of({
      run: (argv) =>
        Effect.tryPromise({
          try: async () => {
            const proc = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
            const [stdout, stderr, exitCode] = await Promise.all([
              new Response(proc.stdout).text(),
              new Response(proc.stderr).text(),
              proc.exited,
            ])
            return { exitCode, stdout, stderr }
          },
          // Name the program only, never its arguments.
          catch: (cause) => fail("command", `could not run ${argv[0] ?? "(nothing)"}: ${String(cause)}`, cause),
        }),
    }),
  )
}

// --- Names ------------------------------------------------------------------------------------

/** 16 hex digits of the SHA-256 of the whole name: a stable suffix for names that had to change. */
const shortHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16)

/** A valid Herdr name (1 to 32 of `a-z 0-9 - _`) derived from a session name; the same input gives the same name. */
export const herdrName = (name: string): string => {
  const clean = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "")
  if (clean === name && clean.length >= 1 && clean.length <= 32) return clean
  // 15 + "-" + 16 = 32 at most.
  const kept = clean.slice(0, 15).replace(/-+$/, "")
  return `${kept === "" ? "session" : kept}-${shortHash(name)}`
}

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
  state: Schema.String,
  exit_code: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  signal: Schema.optionalKey(Schema.NullOr(Schema.Int)),
})

/** `herdr-app ls`: the window's spaces, their tabs and the terminals in each. */
const LsOutput = Schema.Struct({
  spaces: Schema.Array(Schema.Struct({
    id: Schema.String,
    tabs: Schema.Array(Schema.Struct({
      id: Schema.String,
      terminals: Schema.Array(Schema.Struct({ terminal: Schema.String })),
    })),
  })),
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

    /** The tab a terminal sits in, once the window has placed it (it does so a moment after hc run). */
    const tabOf = (address: string) =>
      Effect.gen(function*() {
        for (let i = 0; i < 10; i++) {
          const ls = yield* commands.run([herdrApp, "ls"]).pipe(Effect.option)
          if (Option.isSome(ls) && ls.value.exitCode === 0) {
            const out = decodeJson(LsOutput, ls.value.stdout)
            if (Option.isSome(out)) {
              for (const s of out.value.spaces) {
                for (const t of s.tabs) if (t.terminals.some((x) => x.terminal === address)) return Option.some(t.id)
              }
            }
          }
          yield* Effect.sleep("200 millis")
        }
        return Option.none<string>()
      })

    /**
     * A new tab for a project, opened by a pane that shows `agent-board tree <project>` every 5 s and
     * holds the tab open between sessions. Named after the project; none when Herdr won't place it.
     */
    const projectTab = (spec: SessionSpec, project: string) =>
      Effect.gen(function*() {
        if (Option.isNone(space)) return Option.none<string>()
        // The project goes in as $1, never as AGENT_BOARD_PROJECT: that variable makes the CLI read itself as a session.
        const watch = `while :; do clear; agent-board tree "$1"; sleep 5; done`
        const result = yield* commands.run([
          hc, "run", "--bg", "--json", "--no-parent", "--outlive-parent", "--label", `herdr.space=${space.value}`,
          "--name", herdrName(`${spec.name}-tree`), "--cwd", spec.cwd, "--",
          "sh", "-c", watch, "tree", project,
        ]).pipe(Effect.option)
        if (Option.isNone(result) || result.value.exitCode !== 0) return Option.none<string>()
        const out = decodeJson(RunOutput, result.value.stdout)
        if (Option.isNone(out)) return Option.none<string>()
        const tab = yield* tabOf(out.value.address)
        if (Option.isSome(tab)) {
          yield* commands.run([herdrApp, "do", "tab.rename", "--id", tab.value, "--name", project]).pipe(Effect.ignore)
        }
        return tab
      })

    const start = Effect.fn("HerdrHost.start")(function*(spec: SessionSpec) {
      const name = herdrName(spec.name)
      // Everything start puts in an error goes through here: hc may echo the argv, which holds the env.
      const startFailed = (reason: string) => fail("start", redact(reason, spec.env))
      // hc run does not pass our environment on, so the agent gets it through `env`.
      const envArgs = Object.entries(spec.env).map(([k, v]) => `${k}=${v}`)
      // In a space, a session opens in the tab it was given (a split beside the others there). A
      // project's first session (its lead's) gets a tab of its own, held open by a pane showing the
      // project's tree, so the tab outlives each session and its contributors open there too.
      const project = spec.env.AGENT_BOARD_PROJECT
      const tabFor = spec.place !== undefined
        ? Option.some(spec.place)
        : Option.isSome(space) && project !== undefined
        ? yield* projectTab(spec, project)
        : Option.none<string>()
      const intoTab = Option.isSome(space) && Option.isSome(tabFor) ? ["--label", `herdr.tab=${tabFor.value}`] : []
      const place = Option.getOrUndefined(tabFor)
      const argvWith = (tab: ReadonlyArray<string>) => [
        hc, "run", "--bg", "--json", "--outlive-parent", ...placement, ...tab, "--name", name, "--cwd", spec.cwd, "--",
        "env", ...envArgs, ...spec.command, spec.prompt,
      ]
      let result = yield* commands.run(argvWith(intoTab)).pipe(Effect.mapError((e) => startFailed(e.reason)))
      // The tab may be gone (closed by hand): open a new one instead.
      if (result.exitCode !== 0 && intoTab.length > 0) {
        result = yield* commands.run(argvWith([])).pipe(Effect.mapError((e) => startFailed(e.reason)))
      }
      if (result.exitCode !== 0) return yield* startFailed(`hc run failed for "${name}": ${describe(result)}`)
      const out = decodeJson(RunOutput, result.stdout)
      if (Option.isNone(out)) return yield* startFailed(`hc run printed no terminal address for "${name}"`)
      const { address, first_message } = out.value
      if (first_message && first_message.sent === false) {
        return yield* startFailed(
          `first message not sent to ${address} ("${name}")${first_message.reason ? `: ${first_message.reason}` : ""}`,
        )
      }
      if (Option.isNone(space)) return new SessionHandle({ host, id: address, where: `Herdr tab "${spec.name}" (${address})` })
      const tab = yield* tabOf(address)
      // A new tab is named after the session that opened it.
      if (Option.isSome(tab) && tab.value !== place) {
        yield* commands.run([herdrApp, "do", "tab.rename", "--id", tab.value, "--name", spec.name]).pipe(Effect.ignore)
      }
      const where = Option.isSome(tab) && tab.value === place
        ? `Herdr pane "${spec.name}" (${address}) in tab ${tab.value}`
        : `Herdr tab "${spec.name}" (${address})`
      return new SessionHandle({ host, id: address, where, ...(Option.isSome(tab) ? { place: tab.value } : {}) })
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
      // `hc kill` hangs up, then escalates; a finished terminal succeeds, a missing one is already gone.
      const result = yield* commands.run([hc, "kill", address, "--json"]).pipe(Effect.mapError((e) => fail("stop", e.reason, e)))
      if (result.exitCode !== 0 && !isNotFound(result)) return yield* fail("stop", `hc kill ${address} failed: ${describe(result)}`)
    })

    const show = Effect.fn("HerdrHost.show")(function*(handle: SessionHandle) {
      const address = yield* addressOf("show", handle)
      const focused = yield* commands.run([herdrApp, "do", "agent.focus", "--terminal", address]).pipe(Effect.option)
      if (Option.isSome(focused) && focused.value.exitCode === 0) return
      // No window (or no herdr-app at all) is fine: there is nothing to bring forward.
      const app = yield* commands.run([herdrApp, "status"]).pipe(Effect.option)
      if (Option.isNone(app) || app.value.exitCode !== 0) return
      return yield* fail("show", `herdr-app could not focus ${address}: ${Option.isSome(focused) ? describe(focused.value) : "did not run"}`)
    })

    return Host.of({ start, status, stop, show })
  })

/** The Herdr Host over a `HerdrCommands` the caller provides (tests use a fake). */
export const layerNoDeps = (config: HerdrConfig = {}): Layer.Layer<Host, never, HerdrCommands> => Layer.effect(Host, make(config))

/** The Herdr Host, running the real `hc` and `herdr-app`; the runner's terminal comes from `HC_TERMINAL_ID` unless given. */
export const layer = (config: HerdrConfig = {}): Layer.Layer<Host> =>
  layerNoDeps({ ...(process.env.HC_TERMINAL_ID ? { terminal: process.env.HC_TERMINAL_ID } : {}), ...config })
    .pipe(Layer.provide(HerdrCommands.layer))
