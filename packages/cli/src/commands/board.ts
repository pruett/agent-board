/**
 * `board serve`, `board backup` and `board mint`: this machine serves the board on Postgres, from
 * the config file's `[board]` table, at its `url`; dumps that database nightly; and mints the
 * agent tokens `[board] tokens` signs in (the gateway's, for one).
 */
import { Console, Effect, FileSystem, Option, Path, Redacted, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { backupName, pgDumpTarget, toPrune } from "../backup.ts"
import { addBoardToken } from "../boardTokens.ts"
import { Refused, Usage } from "../errors.ts"
import { opAccountOf } from "../opRef.ts"
import { type OpRun, writeOpSecret } from "../opWrite.ts"
import { findPgTool, formula } from "../postgres.ts"
import { type BoardConfig, expandHome, readBoardAuth, readBoardConfig, readConfigText, readRawConfig, settingsPath, stateDir } from "../settings.ts"
import { ownerOnly } from "./token.ts"

/** The `[board]` table, or a refusal saying how to add one. */
const boardConfig = Effect.gen(function*() {
  const config = yield* readBoardConfig()
  if (Option.isSome(config)) return config.value
  const path = yield* settingsPath()
  return yield* new Refused({
    message: `${path} has no [board] table; add one to serve the board here (its database defaults to agent_board on the local brew Postgres):\n[board]`,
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
  "Serve the board on this machine, on Postgres, at the config file's url, until stopped, logging a line per request (--quiet for errors only); all settings in config.toml: the top-level token and [board] (databaseUrl, port, hostname, files, ownerId, ownerHandle, tokens)",
))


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
    const pgDump = findPgTool("pg_dump")
    if (pgDump === undefined) return yield* new Refused({ message: `pg_dump is not installed; brew install ${formula}` })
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

/**
 * The body of `board mint`, on any config file and op (tests fake both). The token goes to
 * 1Password (with `op`) before the config file changes, so a failed write leaves no entry for a
 * token nobody has; the file is checked to take the entry before either.
 */
export const boardMint = (
  o: { name: string; can: Option.Option<string>; op: Option.Option<string> },
  deps: { readonly account?: string | undefined; readonly run?: OpRun; readonly path?: string } = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
) =>
  Effect.gen(function*() {
    yield* ownerOnly(env)
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(o.name)) {
      return yield* new Usage({ message: `${JSON.stringify(o.name)} is not a token name: lowercase letters, digits and -, at most 64` })
    }
    // Loaded here, not at the top: auth-token brings Board, which only this command and serve need.
    const auth = yield* Effect.promise(() => import("@board/auth-token"))
    let can: unknown
    if (Option.isSome(o.can)) {
      try {
        can = JSON.parse(o.can.value)
      } catch {
        return yield* new Usage({ message: `--can must be JSON like {"p/": "all"}` })
      }
      const checked = auth.agentScope(can, "--can")
      if (Result.isFailure(checked)) return yield* new Usage({ message: checked.failure })
    }
    const path = deps.path ?? (yield* settingsPath())
    const text = yield* readConfigText(path)
    if (text === undefined) return yield* new Refused({ message: `there is no config file at ${path}` })
    const token = Redacted.make(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"))
    const hash = yield* auth.hashToken(Redacted.value(token))
    const id = `token:agent:${o.name}`
    const edited = addBoardToken(text, hash, { id, handle: o.name, ...(can === undefined ? {} : { can }) })
    if (Result.isFailure(edited)) return yield* new Refused({ message: `${path}: ${edited.failure}` })
    if (Option.isSome(o.op)) {
      yield* writeOpSecret(o.op.value, token, deps).pipe(Effect.mapError((message) => new Refused({ message })))
    }
    const fs = yield* FileSystem.FileSystem
    // writeFileString follows a symlink (a stowed config.toml) and keeps the link.
    yield* fs.writeFileString(path, edited.success).pipe(Effect.mapError(() => new Refused({ message: `could not write ${path}` })))
    yield* Console.log(`minted ${id}${can === undefined ? " (no --can: read, post, react and label on every channel)" : ""}; its sha256 is in ${path} [board] tokens`)
    if (Option.isSome(o.op)) yield* Console.log(`the token is in 1Password at ${o.op.value}; it was not printed`)
    else {
      yield* Console.log(Redacted.value(token))
      yield* Console.log("shown once: the board keeps only its sha256")
    }
    yield* Console.log("restart agent-board board serve to sign it in")
  })

export const mint = Command.make(
  "mint",
  {
    name: Argument.String("name").pipe(Argument.withDescription("The agent's name: its handle, and its id token:agent:<name>")),
    can: Flag.String("can").pipe(
      Flag.withDescription(`Its grant as JSON, {"<channel pattern>": ["read", ...] | "all"}; default read, post, react and label on every channel`),
      Flag.optional,
    ),
    op: Flag.String("op").pipe(
      Flag.withDescription("Write the token to 1Password at op://vault/item/field (op item create or edit) instead of printing it"),
      Flag.optional,
    ),
  },
  (o) => Effect.flatMap(readRawConfig(), (raw) => boardMint(o, { account: opAccountOf(raw) })),
).pipe(Command.withDescription(
  "Mint an agent token for the board (the gateway's, say): its sha256 goes into config.toml's [board] tokens, the token to 1Password with --op or printed once",
))

export const boardCommand = Command.make("board").pipe(
  Command.withDescription("The board on this machine: serve it on Postgres, back it up, mint agent tokens"),
  Command.withSubcommands([serve, backup, mint]),
)
