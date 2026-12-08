/**
 * `board serve` and `board backup`: this machine serves the board on Postgres, from the config
 * file's `[board]` table, at its `url`; and dumps that database nightly.
 */
import { existsSync } from "node:fs"
import { Console, Effect, FileSystem, Option, Path, Redacted } from "effect"
import { Command, Flag } from "effect/cli"
import { backupName, pgDumpTarget, toPrune } from "../backup.ts"
import { Refused } from "../errors.ts"
import { type BoardConfig, expandHome, readBoardAuth, readBoardConfig, settingsPath, stateDir } from "../settings.ts"

/** The `[board]` table, or a refusal saying how to add one. */
const boardConfig = Effect.gen(function*() {
  const config = yield* readBoardConfig()
  if (Option.isSome(config)) return config.value
  const path = yield* settingsPath()
  return yield* new Refused({
    message: `${path} has no [board] table; add one to serve the board here:\n[board]\ndatabaseUrl = "postgres://localhost:5432/agent_board"`,
  })
})

export const serve = Command.make(
  "serve",
  {
    quiet: Flag.Boolean("quiet").pipe(
      Flag.withDescription("No log line per request; errors and Postgres connection news still print"),
      Flag.withDefault(false),
    ),
  },
  Effect.fn(function*(o) {
    const config: BoardConfig = yield* boardConfig
    const auth = yield* readBoardAuth()
    // Loaded here, not at the top: Board and pg are big, and only this command needs them.
    const server = yield* Effect.promise(() => import("@agent-board/board-server"))
    yield* Effect.scoped(Effect.gen(function*() {
      const serving = yield* server.serve({ ...config, auth, quiet: o.quiet }).pipe(Effect.mapError((e) => new Refused({ message: e.message })))
      for (const line of server.describeServing(serving)) yield* Console.log(line)
      yield* Effect.never
    }))
  }),
).pipe(Command.withDescription(
  "Serve the board on this machine, on Postgres, at the config file's url, until stopped, logging a line per request (--quiet for errors only); all settings in config.toml: the top-level token and [board] (databaseUrl, port, files, ownerId, ownerHandle, tokens)",
))

/** pg_dump: on the PATH, else where Homebrew puts it (launchd's PATH is short). */
const findPgDump = (): string | undefined =>
  Bun.which("pg_dump") ?? ["/opt/homebrew/bin/pg_dump", "/usr/local/bin/pg_dump"].find((p) => existsSync(p))

export const backup = Command.make(
  "backup",
  {
    keep: Flag.Int("keep").pipe(Flag.withDescription("How many dumps to keep, newest first"), Flag.withDefault(14)),
    dir: Flag.String("dir").pipe(Flag.withDescription("Where dumps go; default ~/.local/state/agent-board/backups"), Flag.optional),
  },
  Effect.fn(function*(o) {
    if (o.keep < 1) return yield* new Refused({ message: "--keep must be at least 1" })
    const config = yield* boardConfig
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const dir = paths.resolve(expandHome(Option.getOrElse(o.dir, () => `${stateDir()}/backups`)))
    const pgDump = findPgDump()
    if (pgDump === undefined) return yield* new Refused({ message: "pg_dump is not on the PATH; install it (brew install postgresql@17)" })
    const cannot = (what: string) => (e: { readonly message: string }) => new Refused({ message: `could not ${what}: ${e.message}` })
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(Effect.mapError(cannot(`make ${dir}`)))

    const target = pgDumpTarget(Redacted.value(config.databaseUrl))
    const file = paths.join(dir, backupName(new Date()))
    const tmp = `${file}.tmp`
    const result = yield* Effect.promise(async () => {
      const child = Bun.spawn([pgDump, "--format=custom", "--no-password", "--file", tmp, "--dbname", target.dbname], {
        env: { ...process.env, ...(target.password === undefined ? {} : { PGPASSWORD: target.password }) },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      })
      const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
      return { stderr, code }
    })
    if (result.code !== 0) {
      yield* fs.remove(tmp).pipe(Effect.ignore)
      const secret = target.password
      const said = secret === undefined ? result.stderr : result.stderr.split(secret).join("[redacted]")
      return yield* new Refused({ message: `pg_dump failed (exit ${result.code}): ${said.trim()}` })
    }
    yield* fs.chmod(tmp, 0o600).pipe(Effect.andThen(fs.rename(tmp, file)), Effect.mapError(cannot(`save ${file}`)))
    const size = (yield* fs.stat(file).pipe(Effect.mapError(cannot(`read ${file}`)))).size

    const old = toPrune(yield* fs.readDirectory(dir).pipe(Effect.mapError(cannot(`list ${dir}`))), o.keep)
    for (const name of old) yield* fs.remove(paths.join(dir, name)).pipe(Effect.mapError(cannot(`remove ${name}`)))
    yield* Console.log(`backup: ${file} (${Number(size)} bytes); removed ${old.length} older, keeping ${o.keep}`)
  }),
).pipe(Command.withDescription("Dump the [board] database with pg_dump -Fc to ~/.local/state/agent-board/backups, keeping the newest 14"))

export const boardCommand = Command.make("board").pipe(
  Command.withDescription("The board on this machine: serve it on Postgres, back it up"),
  Command.withSubcommands([serve, backup]),
)
