/**
 * Running a host's command-line program (`rex`, `hc`) to its end, shared by the Rex and Herdr hosts.
 * A command's argv can carry a session's environment (tokens included); nothing here logs an argv.
 */
import { constants } from "node:os"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

export interface CommandResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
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
 * signals a group the command left behind (`hc run --bg`'s terminal, a server it started).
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
 * layer is built. A host's `layer()` is typed as needing nothing because the runner builds its Host
 * layer that way; it dies naming the gap (and `program`) when no spawner is there.
 */
export const ambientSpawner = (program: string): Layer.Layer<ChildProcessSpawner.ChildProcessSpawner> =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner).pipe(
      Effect.flatMap(Option.match({
        onNone: () => Effect.die(new Error(`no ChildProcessSpawner: provide BunServices.layer to run ${program}`)),
        onSome: Effect.succeed,
      })),
    ),
  )

/** Replaces every env value (longest first) in text meant for an error, so tokens never reach a log. */
export const redact = (text: string, env: Readonly<Record<string, string>>): string =>
  Object.values(env)
    .filter((value) => value !== "")
    .sort((x, y) => y.length - x.length)
    .reduce((out, value) => out.split(value).join("[redacted]"), text)

/** A program's JSON output decoded with `schema`, or none. */
export const decodeJson = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, text: string) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(schema))(text.trim())
