/**
 * The few Rex calls the Rex host and the HQ map need, over the `rex` CLI. Every call goes through
 * `RexCommands`, so tests can replace it. The argv of `rex new`/`rex window new` carries the
 * session's environment; nothing here logs an argv.
 */
import { constants } from "node:os"
import { Context, Effect, Layer, Option, Schema, Stream } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { HostError } from "@agent-board/runner"
import { expectedLabel } from "./names.ts"

export const host = "rex"

export const fail = (operation: string, reason: string, cause?: unknown) =>
  new HostError({ host, operation, reason, ...(cause === undefined ? {} : { cause }) })

export interface CommandResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** Runs `rex`. A non-zero exit is a result, not a failure; failing to spawn is. */
export class RexCommands extends Context.Service<RexCommands, {
  run(argv: ReadonlyArray<string>): Effect.Effect<CommandResult, HostError>
}>()("@agent-board/host-rex/RexCommands") {
  /**
   * Spawns the real `rex` through the `ChildProcessSpawner` the program provides, so a test can
   * swap either. Never logs the argv: a start's carries the session's environment.
   */
  static readonly layer: Layer.Layer<RexCommands, never, ChildProcessSpawner.ChildProcessSpawner> = Layer.effect(
    RexCommands,
    Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      return RexCommands.of({
        run: (argv) =>
          collect(argv).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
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
 * signals a group the command left behind (a server it started, say).
 */
export const collect = (argv: ReadonlyArray<string>) =>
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
export const ambientSpawner: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner> = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner).pipe(
    Effect.flatMap(Option.match({
      onNone: () => Effect.die(new Error("no ChildProcessSpawner: provide BunServices.layer to run rex")),
      onSome: Effect.succeed,
    })),
  ),
)

// --- Rex's JSON -------------------------------------------------------------------------------

export const SessionList = Schema.Struct({
  sessions: Schema.NullOr(Schema.Array(Schema.Struct({ session_id: Schema.String, label: Schema.String }))),
})

const Block = Schema.Struct({ block_id: Schema.NullOr(Schema.String), label: Schema.optionalKey(Schema.String) })
export const SessionView = Schema.Struct({
  session_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  label: Schema.String,
  active_window_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  windows: Schema.NullOr(Schema.Array(Schema.Struct({
    window_id: Schema.String,
    label: Schema.String,
    layers: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({
      layer_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
      kind: Schema.optionalKey(Schema.String),
      state: Schema.optionalKey(Schema.String),
      blocks: Schema.NullOr(Schema.Array(Block)),
    })))),
  }))),
})
export type SessionView = typeof SessionView.Type

export const Created = Schema.Struct({
  session_id: Schema.optionalKey(Schema.String),
  window_id: Schema.optionalKey(Schema.String),
  block_ids: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  initial_windows: Schema.optionalKey(Schema.Array(Schema.Struct({
    window_id: Schema.String,
    block_ids: Schema.NullOr(Schema.Array(Schema.String)),
  }))),
})

export const Process = Schema.Struct({
  last_exit: Schema.optionalKey(Schema.NullOr(Schema.Struct({ exit_code: Schema.optionalKey(Schema.NullOr(Schema.Int)) }))),
})

export const ProgramStatus = Schema.Struct({
  records: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({
    id: Schema.optionalKey(Schema.String),
    state: Schema.String,
    kind: Schema.optionalKey(Schema.String),
    msg: Schema.optionalKey(Schema.String),
  })))),
})

export const decodeJson = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, text: string) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(schema))(text.trim())

/** Rex's own words for a failure, never the argv. */
export const describe = (result: CommandResult) => (result.stderr.trim() || result.stdout.trim() || "no output").slice(0, 500)

/** A block in a session's view, with the window and layer it sits in. */
export interface PlacedBlock {
  readonly blockId: string
  readonly label: string
  readonly windowId: string
  readonly windowLabel: string
  /** The floating layer it is in, if any, and whether that layer is minimized. */
  readonly layer?: { readonly id: string; readonly minimized: boolean }
}

export const blocksOf = (view: SessionView): ReadonlyArray<PlacedBlock> =>
  (view.windows ?? []).flatMap((w) =>
    (w.layers ?? []).flatMap((layer) =>
      (layer.blocks ?? []).flatMap((b) =>
        b.block_id
          ? [{
            blockId: b.block_id,
            label: b.label ?? "",
            windowId: w.window_id,
            windowLabel: w.label,
            ...(layer.kind === "floating" && layer.layer_id
              ? { layer: { id: layer.layer_id, minimized: layer.state === "minimized" } }
              : {}),
          }]
          : []
      )
    )
  )

/** What a terminal says it is doing (OSC 7501 root record), or none. */
export interface AgentStatus {
  readonly state: string
  readonly kind?: string
  readonly msg?: string
}

/** The calls, over whatever `RexCommands` is provided. */
export const makeClient = Effect.gen(function*() {
  const commands = yield* RexCommands
  const rex = (args: ReadonlyArray<string>) => commands.run(["rex", ...args])

  /** `rex api call METHOD JSON`, decoded, or a HostError naming the method. */
  const api = <S extends Schema.Top & { readonly DecodingServices: never }>(
    operation: string,
    method: string,
    args: unknown,
    schema: S,
  ) =>
    Effect.gen(function*() {
      const result = yield* rex(["api", "call", method, JSON.stringify(args)])
      if (result.exitCode !== 0) return yield* fail(operation, `rex ${method} failed: ${describe(result)}`)
      const out = decodeJson(schema, result.stdout)
      if (Option.isNone(out)) return yield* fail(operation, `rex ${method} printed something unexpected`)
      return out.value
    })

  const sessions = (operation: string) =>
    api(operation, "session.list", {}, SessionList).pipe(Effect.map((l) => l.sessions ?? []))

  const view_ = (operation: string, sessionId: string) =>
    api(operation, "session.view", { session_id: sessionId }, SessionView)
  const view = view_

  /**
   * Give back their names to sessions an agent renamed (HQ, a project's), judged by the blocks in
   * them. Returns how many it renamed.
   */
  const reclaim = (operation: string) =>
    Effect.gen(function*() {
      let renamed = 0
      for (const s of yield* sessions(operation)) {
        const view = yield* view_(operation, s.session_id).pipe(Effect.option)
        if (Option.isNone(view)) continue
        const want = expectedLabel(blocksOf(view.value).map((b) => b.label))
        if (want === undefined || want === s.label) continue
        yield* api(operation, "session.set_label", { session_id: s.session_id, label: want }, Schema.Unknown).pipe(Effect.ignore)
        renamed++
      }
      return renamed
    })

  /** The session with this exact label, if any; when none has it, after giving renamed sessions their names back. */
  const sessionByLabel = (operation: string, label: string) =>
    Effect.gen(function*() {
      const find = sessions(operation).pipe(Effect.map((all) => Option.fromNullishOr(all.find((s) => s.label === label))))
      const found = yield* find
      if (Option.isSome(found)) return found
      return (yield* reclaim(operation)) > 0 ? yield* find : found
    })

  /** The session that holds a block, and its view; Rex's API wants a session id where the CLI takes a block. */
  const sessionOf = (operation: string, blockId: string) =>
    Effect.gen(function*() {
      for (const s of yield* sessions(operation)) {
        const v = yield* view_(operation, s.session_id).pipe(Effect.option)
        if (Option.isSome(v) && blocksOf(v.value).some((b) => b.blockId === blockId)) {
          return Option.some({ sessionId: s.session_id, view: v.value })
        }
      }
      return Option.none<{ sessionId: string; view: SessionView }>()
    })

  /** The block's process: running (no last exit), exited with a code, or gone. */
  const processOf = (blockId: string) =>
    rex(["block", "call", "-s", blockId, "-b", blockId, "process"]).pipe(
      Effect.map((r) => r.exitCode === 0 ? decodeJson(Process, r.stdout) : Option.none()),
      Effect.orElseSucceed(() => Option.none<typeof Process.Type>()),
    )

  const isAlive = (blockId: string) =>
    processOf(blockId).pipe(Effect.map((p) => Option.isSome(p) && (p.value.last_exit ?? null) === null))

  /** The root OSC 7501 record a block's program reports (Claude Code reports one). */
  const statusOf = (blockId: string) =>
    rex(["block", "call", "-s", blockId, "-b", blockId, "program_status"]).pipe(
      Effect.map((r): Option.Option<AgentStatus> =>
        r.exitCode !== 0 ? Option.none() : decodeJson(ProgramStatus, r.stdout).pipe(
          Option.flatMap((s) => Option.fromNullishOr((s.records ?? []).find((rec) => rec.id === undefined || rec.id === ""))),
          Option.map((rec) => ({
            state: rec.state,
            ...(rec.kind === undefined ? {} : { kind: rec.kind }),
            ...(rec.msg === undefined ? {} : { msg: rec.msg }),
          })),
        )
      ),
      Effect.orElseSucceed(() => Option.none<AgentStatus>()),
    )

  const capture = (blockId: string) =>
    rex(["capture", "-s", blockId, "-b", blockId, "--trim"]).pipe(
      Effect.map((r) => (r.exitCode === 0 ? r.stdout : "")),
      Effect.orElseSucceed(() => ""),
    )

  const sendKeys = (blockId: string, keys: ReadonlyArray<string>) =>
    Effect.forEach(keys, (key) => rex(["send-key", "-s", blockId, "-b", blockId, key]), { discard: true })

  const setBlockLabel = (operation: string, sessionId: string, blockId: string, label: string) =>
    api(operation, "session.set_block_label", { session_id: sessionId, block_id: blockId, label }, Schema.Unknown)

  return { rex, api, sessions, view, reclaim, sessionByLabel, sessionOf, processOf, isAlive, statusOf, capture, sendKeys, setBlockLabel }
})

export type RexClient = Effect.Success<typeof makeClient>
