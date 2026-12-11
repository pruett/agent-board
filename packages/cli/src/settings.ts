/**
 * The machine's config file, `$XDG_CONFIG_HOME/agent-board/config.toml` (default
 * `~/.config/agent-board/`), mode 600. One file for everything a machine customizes: these settings
 * (the board's URL and token, this machine's name, what its runner serves) and, beside them, how
 * each role's agent runs (`harnesses`, `models`, `roles`, `env`, `prompt`; see agentsConfig.ts).
 * Writing the settings replaces only their keys and keeps the rest of the file as written, comments
 * included. Decoded with Schema, not ConfigProvider: the file is
 * one nested value that also feeds the agents layers. A missing or malformed value is an error naming
 * the field; the token decodes as Redacted, so no message or log ever carries it. The token may be
 * `"$NAME"`, read from the environment, or `"op://vault/item/field"`, read from 1Password (see
 * opRef.ts), so the file itself holds no secret; either is written back as written. A config file that
 * is a symlink is written through to its target.
 */
import { homedir, hostname, userInfo } from "node:os"
import { BunServices } from "@effect/platform-bun"
import { Effect, FileSystem, Layer, Option, Path, Redacted, Result, Schema } from "effect"
import { DEFAULT_WORKDAY, parseWorkday, Role, type WorkdayHours } from "@agent-board/protocol"
import { Refused } from "./errors.ts"
import { cachedOpValue, isOpReference, opAccountOf, readOpRef, tokenEnvName } from "./opRef.ts"
import { primeOpRef } from "./opShare.ts"
import { type MachineId, machineId } from "./machineId.ts"
import { localPort } from "./postgres.ts"
import { encodeToml, parseToml, replaceTopLevel } from "./toml.ts"

/** A board URL: http or https. */
export const BoardUrl = Schema.String.check(
  Schema.makeFilter((u: string) =>
    (/^https?:\/\/\S+$/.test(u) && URL.canParse(u)) || "must be an http or https URL, like https://example.com/api/board"
  ),
)

/** A machine's name: lowercase letters, digits, `-`; it ends up in setting keys and token handles. */
export const MachineName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/, { message: "must be 1-40 lowercase letters, digits or -" }),
)

/** A token. Its checks never echo the value. */
export const Token = Schema.String.check(
  Schema.isMinLength(32, { message: "must be a token of at least 32 characters" }),
)

/**
 * The host name's part before the first dot, lowercased, with anything but letters, digits and `-`
 * made `-`: what an older version named the machine by default.
 */
export const hostSlug = (host: string = hostname()): string =>
  host.split(".")[0]!.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+/, "").slice(0, 40) || "machine"

/**
 * This machine's name when the config file names none: `<host slug>-<6 hex>`, the hex from a hash of
 * the machine's id (see machineId.ts), so two machines with one host name still differ. Read fresh
 * each run, so one config file can be shared between machines, each still named for itself.
 */
export const defaultMachine = (host: string = hostname(), id: MachineId = machineId()): string =>
  `${hostSlug(host).slice(0, 33).replace(/-+$/, "") || "machine"}-${id.hash}`

/** Settings whose machine is the default name, not the file's: writing them back leaves it out. */
const hostNamed = new WeakSet<object>()

/** A token in the config file: a string there, Redacted once decoded, so it never prints. */
export const RedactedToken = Schema.RedactedFromValue(Token)

/** `$NAME` or `${NAME}`: a value read from the environment instead of written in the file. */
const reference = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/

/** The variable a `$NAME` value names, if it is one. */
const referenced = (value: unknown): string | undefined => {
  const m = typeof value === "string" ? reference.exec(value) : null
  return m === null ? undefined : (m[1] ?? m[2])
}

/** The `$NAME` or `op://` each decoded settings value's token came from, so writing it back keeps it. */
const tokenRefs = new WeakMap<object, string>()

/** The `op://` reference a settings value's token was read from, if it was. */
export const tokenOpReference = (settings: Settings): string | undefined => {
  const ref = tokenRefs.get(settings)
  return isOpReference(ref) ? ref : undefined
}

/**
 * An `op://` value from the config file: `fromEnv` when the environment has it (a session's, set by
 * the runner), else `op read` (never inside a session). The error names the reference.
 */
const readSecret = (
  ref: string,
  env: Readonly<Record<string, string | undefined>>,
  account: string | undefined,
  fromEnv?: string,
): Result.Result<string, string> => {
  const given = fromEnv === undefined ? undefined : env[fromEnv]
  return given !== undefined && given !== "" ? Result.succeed(given) : readOpRef(ref, env, account)
}

/**
 * Run `decode` after taking this machine's runner's values for the `op://` references among `refs`
 * (opShare.ts), so the reads in it need no `op` while a runner is up. Only the references the
 * command reads: a client command never asks for [board] databaseUrl or the agents env.
 */
const afterPriming = <A, E>(
  refs: ReadonlyArray<unknown>,
  env: Readonly<Record<string, string | undefined>>,
  decode: () => Effect.Effect<A, E>,
): Effect.Effect<A, E> => {
  const wanted = refs.filter(isOpReference)
  return wanted.length === 0
    ? decode()
    : Effect.promise(() => Promise.all(wanted.map((ref) => primeOpRef(ref, env)))).pipe(Effect.flatMap(decode))
}

/** The token reference a decode will read with `op`: none when the runner set AGENT_BOARD_TOKEN. */
const tokenToRead = (raw: unknown, env: Readonly<Record<string, string | undefined>>): unknown =>
  env[tokenEnvName] ? undefined : typeof raw === "object" && raw !== null ? (raw as { token?: unknown }).token : undefined

/** The `[board]` table's own value for `key`, as written. */
const boardValue = (raw: Record<string, unknown>, key: string): unknown =>
  typeof raw.board === "object" && raw.board !== null ? (raw.board as Record<string, unknown>)[key] : undefined

/** Which host the runner starts sessions in. Never stored: see `detectHost`. */
export const HostName = Schema.Literals(["herdr", "rex", "headless"])
export type HostName = typeof HostName.Type

/**
 * The host for this process, from where agent-board is running: `AGENT_BOARD_HOST` when set (for
 * services and tests), Rex inside a Rex terminal, Herdr inside a Herdr one, else Rex. A `--host`
 * flag wins over this.
 */
export const detectHost = (env: Readonly<Record<string, string | undefined>> = process.env): HostName => {
  const named = env.AGENT_BOARD_HOST
  if (named !== undefined && Schema.is(HostName)(named)) return named
  if (env.REX_SERVER || env.REX_BLOCK) return "rex"
  if (env.HC_TERMINAL_ID) return "herdr"
  return "rex"
}

/** Keys older config files have that are no longer settings; dropped when the settings are written. */
const retired: ReadonlyArray<string> = ["host"]

const Command = Schema.Array(Schema.String).check(Schema.isMinLength(1, { message: "must name a program" }))

/**
 * The config file's schema version this agent-board understands. Bump it with any change an older
 * agent-board would misread (a key that changes type, a new required key); writing the settings then
 * stamps it as `configVersion`, and an older agent-board that reads the file stops with
 * `olderThanConfig` instead of a parse error. A file without the key is version 1.
 */
export const configVersion: number = 1

/** The refusal when the config file is newer than this agent-board. */
export const olderThanConfig = (path: string, version: number): Refused =>
  new Refused({
    message: `agent-board is older than ${path} (schema ${version} > ${configVersion}): rebuild agent-board (bun run build:cli)`,
  })

/** The settings file. */
export const Settings = Schema.Struct({
  /** The config file's schema version; 1 when absent. See `configVersion`. */
  configVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0, { message: "must be at least 1" }))),
  /** The board's mount, `https://…/api/board`. */
  url: BoardUrl,
  /** This machine's name; `<host>-<6 hex>` when the file names none (see `defaultMachine`). */
  machine: MachineName,
  /** The board's token, shared by every role; who speaks is the `ab.from` label. Never printed. */
  token: RedactedToken,
  /** The 1Password account `op` reads `op://` values from (its `--account`), when it has more than one. */
  opAccount: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1, { message: "must name an account, like my.1password.com" }))),
  /** The roles this machine's runner serves. */
  serve: Schema.Array(Role),
  /** How many sessions may run at once on this machine. */
  maxSessions: Schema.Int.check(Schema.isGreaterThan(0, { message: "must be at least 1" })),
  /** Where a project without `working_directory.<machine>` runs: `<defaultRoot>/<project>`. */
  defaultRoot: Schema.String,
  /** The agent command per role, without the prompt (`init --agent`); `config init` moves it into the agent settings. */
  commands: Schema.optionalKey(Schema.Struct({
    orchestrator: Schema.optionalKey(Command),
    lead: Schema.optionalKey(Command),
    implementer: Schema.optionalKey(Command),
    reviewer: Schema.optionalKey(Command),
    researcher: Schema.optionalKey(Command),
  })),
  /** Seconds a claim's lease lasts before it must be renewed; the board's default when absent. */
  lease: Schema.optionalKey(
    Schema.Int.check(Schema.makeFilter((n: number) => (n >= 30 && n <= 3600) || "must be 30 to 3600 seconds")),
  ),
  /** Minutes a session may run before it is stopped and its task given to the next session; 120 when absent. */
  sessionLimit: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0, { message: "must be above 0" }))),
  /** Seconds between checks on a running session; 15 when absent. */
  checkEvery: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0, { message: "must be above 0" }))),
  /**
   * Whether each role's verbs are checked (chain.ts): `true` refuses a verb the role may not use;
   * `false`, the default while exploring, lets any role use any verb. Approving a project and
   * rewriting the org rules doc stay the owner's either way.
   */
  strict: Schema.optionalKey(Schema.Boolean),
  /** The headless host's options. */
  headless: Schema.optionalKey(Schema.Struct({
    printFlag: Schema.optionalKey(Schema.String),
    logDir: Schema.optionalKey(Schema.String),
  })),
})
export type Settings = typeof Settings.Type

/** The platform services the config functions need: the CLI's main provides them; tests use this. */
export const platformLayer: Layer.Layer<FileSystem.FileSystem | Path.Path> = BunServices.layer

/** Where the settings file lives. */
export const settingsPath = (env: Record<string, string | undefined> = process.env): Effect.Effect<string, never, Path.Path> =>
  Effect.gen(function*() {
    const path = yield* Path.Path
    return path.join(env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "agent-board", "config.toml")
  })

/** The schema line config.toml starts with, for editors (Taplo, Zed); config init writes the schema. */
export const schemaLine = "#:schema ./config.schema.json"

/** `~/x` as an absolute path. */
export const expandHome = (path: string): string => (path === "~" || path.startsWith("~/") ? homedir() + path.slice(1) : path)

/** A schema failure on one line. Schema messages name the field, never the value. */
export const describeIssue = (error: Schema.SchemaError): string => error.message.replace(/\n\s*/g, " ")

/** Where the config file is: the given path, else the default. */
const pathOr = (path: string | undefined) => (path === undefined ? settingsPath() : Effect.succeed(path))

/** The config file as written; undefined when there is none. */
export const readConfigText = (
  at?: string,
): Effect.Effect<string | undefined, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    const fs = yield* FileSystem.FileSystem
    const unreadable = new Refused({ message: `could not read config file ${path}` })
    if (!(yield* fs.exists(path).pipe(Effect.mapError(() => unreadable)))) return undefined
    return yield* fs.readFileString(path).pipe(Effect.mapError(() => unreadable))
  })

/** A key only an older layout of the file has, and where it lives now; none in a current file. */
const oldKey = (raw: Record<string, unknown>): string | undefined =>
  Array.isArray(raw.roles) ? "roles as a list (now serve)"
  : "typesafeApiKey" in raw ? "typesafeApiKey (now TYPESAFE_API_KEY in [env])"
  : undefined

/** The config file's text as data; the error names the file and never quotes it. */
const parseConfig = (text: string, path: string): Effect.Effect<Record<string, unknown>, Refused> => {
  const parsed = parseToml(text)
  if (Result.isFailure(parsed)) return Effect.fail(new Refused({ message: `config file ${path} is not TOML` }))
  const version = parsed.success.configVersion
  if (typeof version === "number" && version > configVersion) return Effect.fail(olderThanConfig(path, version))
  const old = oldKey(parsed.success)
  return old === undefined
    ? Effect.succeed(parsed.success)
    : Effect.fail(new Refused({ message: `config file ${path} has ${old}, from an older layout this agent-board no longer reads; move it there` }))
}

/** The config file as data; `{}` when there is none. */
export const readRawConfig = (
  at?: string,
): Effect.Effect<Record<string, unknown>, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    const text = yield* readConfigText(path)
    if (text === undefined) return {}
    return yield* parseConfig(text, path)
  })

/** Counts this process's config writes, so concurrent writes never share a temp file. */
let writes = 0

/**
 * Write the config file's text with mode 600, atomically: each write goes to its own temp file, then
 * a rename. Concurrent writes leave one of them whole.
 */
export const writeConfigText = (
  text: string,
  at?: string,
): Effect.Effect<void, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const given = yield* pathOr(at)
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    // Through a symlink (a config file kept in a dotfiles repo), write the file it points at, so the
    // rename replaces that file and the link stays.
    const linked = yield* fs.readLink(given).pipe(Effect.option)
    const path = Option.isNone(linked)
      ? given
      : yield* fs.realPath(given).pipe(Effect.orElseSucceed(() => paths.resolve(paths.dirname(given), linked.value)))
    const tmp = `${path}.${process.pid}.${++writes}.tmp`
    yield* Effect.gen(function*() {
      yield* fs.makeDirectory(paths.dirname(path), { recursive: true, mode: 0o700 })
      yield* fs.writeFileString(tmp, text, { mode: 0o600 })
      yield* fs.chmod(tmp, 0o600)
      yield* fs.rename(tmp, path)
    }).pipe(Effect.mapError((cause) => new Refused({ message: `could not write ${path}: ${cause.message}` })))
  })

/** Write the whole config file as TOML (see writeConfigText); comments in the old file are not kept. */
export const writeRawConfig = (
  raw: Record<string, unknown>,
  at?: string,
): Effect.Effect<void, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    const text = yield* Effect.try({
      try: () => encodeToml(raw, { first: schemaLine }),
      catch: () => new Refused({ message: `could not write ${path}: a value TOML cannot hold` }),
    })
    yield* writeConfigText(text, path)
  })

/** Whether the config file has the machine's settings yet (`agent-board init` writes them). */
export const hasSettings = (raw: Record<string, unknown>): boolean => "url" in raw

/** Decode a settings value; the error names the field. */
export const decodeSettings = (
  input: unknown,
  path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Effect.Effect<Settings, Refused> => afterPriming([tokenToRead(input, env)], env, () => decodeSettingsNow(input, path, env))

const decodeSettingsNow = (
  input: unknown,
  path: string,
  env: Readonly<Record<string, string | undefined>>,
): Effect.Effect<Settings, Refused> => {
  const given = input
  // No machine in the file: this machine's default name.
  const fromHost = typeof given === "object" && given !== null && !("machine" in given)
  const raw = fromHost ? { ...(given as object), machine: defaultMachine() } : given
  const written = typeof raw === "object" && raw !== null ? (raw as { token?: unknown }).token : undefined
  // A token written as "$NAME" is read from this process's environment, so the file can be shared.
  const name = referenced(written)
  if (name !== undefined && !env[name]) {
    return Effect.fail(new Refused({ message: `settings file ${path}: token is $${name}, which is not set in this environment` }))
  }
  // One written "op://…" is AGENT_BOARD_TOKEN when the runner set it for a session, else op read.
  const op = isOpReference(written) ? readSecret(written, env, opAccountOf(raw), tokenEnvName) : undefined
  if (op !== undefined && Result.isFailure(op)) {
    return Effect.fail(new Refused({ message: `settings file ${path}: token: ${op.failure}` }))
  }
  const token = name !== undefined ? env[name] : op !== undefined ? op.success : written
  const decoded = Schema.decodeUnknownResult(Settings)(token === written ? raw : { ...(raw as object), token })
  if (Result.isFailure(decoded)) {
    const issue = describeIssue(decoded.failure)
    // Name the reference only when the token itself is wrong.
    const about = issue.includes(`["token"]`) ? (name !== undefined ? `$${name}: ` : op !== undefined ? `${written}: ` : "") : ""
    return Effect.fail(new Refused({ message: `settings file ${path}: ${about}${issue}` }))
  }
  if (name !== undefined || op !== undefined) tokenRefs.set(decoded.success, written as string)
  if (fromHost) hostNamed.add(decoded.success)
  return Effect.succeed(decoded.success)
}

/** The settings file, or a refusal saying how to make one. */
export const readSettings = (at?: string): Effect.Effect<Settings, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    const fs = yield* FileSystem.FileSystem
    if (!(yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false)))) {
      return yield* new Refused({ message: `no settings file at ${path}; run agent-board init` })
    }
    // The file holds the token: make it private again if something loosened it.
    yield* fs.stat(path).pipe(
      Effect.flatMap((info) => ((info.mode & 0o077) !== 0 ? fs.chmod(path, 0o600) : Effect.void)),
      Effect.mapError((cause) => new Refused({ message: `could not read ${path}: ${cause.message}` })),
    )
    const raw = yield* readRawConfig(path)
    if (!hasSettings(raw)) return yield* new Refused({ message: `${path} has no board settings yet; run agent-board init` })
    return yield* decodeSettings(raw, path)
  })

/** Who the board's token signs in as when `[board]` says nothing: the principal the board's history was written under. */
export const defaultOwnerId = "token:user:pruett"
export const defaultOwnerHandle = "pruett"

/**
 * The optional `[board]` table: this machine serves the board (`agent-board board serve`) on
 * Postgres, at the `url` above. Not part of `Settings`, so writing the settings keeps it as written.
 */
export const BoardTable = Schema.Struct({
  databaseUrl: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1, { message: "must be a connection string, $NAME or op://" })).annotate({
      description:
        "The Postgres connection string, \"$NAME\" to read it from the environment, or \"op://vault/item/field\" to read it from 1Password. Never printed. Default: the local brew Postgres, postgres://<you>@localhost:5432/agent_board, which agent-board up starts and creates.",
    }),
  ),
  port: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }, { message: "must be 1 to 65535" })).annotate({
      description: "The port to listen on; default the url's port.",
    }),
  ),
  hostname: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)).annotate({
    description:
      "The address to listen on; default 127.0.0.1 whatever the url, so the board is reachable only from this machine. Set it to listen wider: a Tailscale address, or 0.0.0.0 for every interface.",
  })),
  files: Schema.optionalKey(Schema.String.annotate({
    description: "Where attachments are kept; default ~/.local/state/agent-board/files.",
  })),
  ownerId: Schema.optionalKey(Schema.String.annotate({
    description: `Who the top-level token signs in as, like "token:user:<name>"; default "${defaultOwnerId}".`,
  })),
  ownerHandle: Schema.optionalKey(Schema.String.annotate({
    description: `The owner's handle; default "${defaultOwnerHandle}".`,
  })),
  tokens: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1, { message: "must be a JSON object, $NAME or op://" })).annotate({
    description:
      "Optional extra tokens, one per agent: a JSON object of a token's sha256 hex -> {\"id\": \"token:agent:<name>\", \"handle\": \"<name>\", \"can\"?: {...}}, \"$NAME\" to read it from the environment, or \"op://vault/item/field\". Without it every role uses the top-level token.",
  })),
}).annotate({
  description: "This machine serves the board: `agent-board board serve` on Postgres, at the top-level url. One database is one board.",
})

/**
 * The board's database when `[board]` names none: \`agent_board\` on this machine's Homebrew
 * postgresql@18 service, as the current user (brew's initdb makes that user the superuser, no password).
 */
export const defaultDatabaseUrl = (user: string = userInfo().username): string =>
  `postgres://${encodeURIComponent(user)}@localhost:${localPort}/agent_board`

/** Where `board serve` keeps files and `board backup` its dumps, by default. */
export const stateDir = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  `${env.XDG_STATE_HOME || `${homedir()}/.local/state`}/agent-board`

/** The `[board]` table, decoded: what `board serve` and `board backup` need. */
export type BoardConfig = {
  /** The board's URL, from the top-level `url`. */
  readonly url: string
  readonly port: number
  /** `[board] hostname`, when set: the address to listen on instead of loopback. */
  readonly hostname?: string
  readonly files: string
  readonly databaseUrl: Redacted.Redacted<string>
  /** Whether `databaseUrl` is \`defaultDatabaseUrl\` because \`[board]\` names none. */
  readonly databaseDerived: boolean
}

/** Whether the config file has a `[board]` table. */
export const hasBoardTable = (raw: Record<string, unknown>): boolean => raw.board !== undefined

/**
 * The `[board]` table and the top-level `url`, or none when the file has no `[board]`. A
 * `databaseUrl` of `"$NAME"` is read from this environment; an unset one is a refusal naming it.
 * Without `databaseUrl`, the database is `defaultDatabaseUrl()`; an explicit one wins.
 */
export const decodeBoardConfig = (
  raw: Record<string, unknown>,
  path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Effect.Effect<Option.Option<BoardConfig>, Refused> =>
  afterPriming([boardValue(raw, "databaseUrl")], env, () => decodeBoardConfigNow(raw, path, env))

const decodeBoardConfigNow = (
  raw: Record<string, unknown>,
  path: string,
  env: Readonly<Record<string, string | undefined>>,
): Effect.Effect<Option.Option<BoardConfig>, Refused> => {
  if (!hasBoardTable(raw)) return Effect.succeed(Option.none())
  const table = Schema.decodeUnknownResult(BoardTable)(raw.board)
  if (Result.isFailure(table)) {
    return Effect.fail(new Refused({ message: `config file ${path}: [board] ${describeIssue(table.failure)}` }))
  }
  const url = Schema.decodeUnknownResult(BoardUrl)(raw.url)
  if (Result.isFailure(url)) {
    return Effect.fail(new Refused({ message: `config file ${path}: [board] serves the top-level url, which ${describeIssue(url.failure)}` }))
  }
  const written = table.success.databaseUrl ?? defaultDatabaseUrl()
  const databaseDerived = table.success.databaseUrl === undefined
  if (isOpReference(written)) {
    const read = readOpRef(written, env, opAccountOf(raw))
    if (Result.isFailure(read)) return Effect.fail(new Refused({ message: `config file ${path}: [board] databaseUrl: ${read.failure}` }))
  }
  const name = referenced(written)
  const databaseUrl = isOpReference(written) ? cachedOpValue(written) : name === undefined ? written : env[name]
  if (databaseUrl === undefined || databaseUrl === "") {
    return Effect.fail(new Refused({ message: `config file ${path}: [board] databaseUrl is $${name}, which is not set in this environment` }))
  }
  const parsed = new URL(url.success)
  const port = table.success.port ?? (parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80)
  return Effect.succeed(Option.some({
    url: url.success,
    port,
    ...(table.success.hostname === undefined ? {} : { hostname: table.success.hostname }),
    files: expandHome(table.success.files ?? `${stateDir(env)}/files`),
    databaseUrl: Redacted.make(databaseUrl),
    databaseDerived,
  }))
}

/** Who may call the board `board serve` serves: its token, its owner, and any agent tokens. */
export type BoardAuth = {
  /** The top-level `token`, resolved. */
  readonly token: Redacted.Redacted<string>
  readonly ownerId: string
  readonly ownerHandle: string
  /** `[board] tokens`, resolved: a JSON object of sha256 hex -> owner. */
  readonly agents?: Redacted.Redacted<string>
}

/** A secret written in the file: as written, `$NAME` from the environment, or `op://` read with op. */
const resolveWritten = (
  written: string,
  env: Readonly<Record<string, string | undefined>>,
  raw: Record<string, unknown>,
  fromEnv?: string,
): Result.Result<string, string> => {
  if (isOpReference(written)) return readSecret(written, env, opAccountOf(raw), fromEnv)
  const name = referenced(written)
  if (name === undefined) return Result.succeed(written)
  const value = env[name]
  return value === undefined || value === "" ? Result.fail(`$${name}, which is not set in this environment`) : Result.succeed(value)
}

/**
 * What `board serve` signs callers in with, all from the config file: the top-level `token` (one for
 * every role; `$NAME` or `op://` as for the runner), `[board] ownerId` and `ownerHandle` (defaults
 * `defaultOwnerId`, `defaultOwnerHandle`), and the optional `[board] tokens`. Only `serve` reads it,
 * so `board backup` never needs the token. The values are checked when the server starts.
 */
export const decodeBoardAuth = (
  raw: Record<string, unknown>,
  path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Effect.Effect<BoardAuth, Refused> =>
  afterPriming([tokenToRead(raw, env), boardValue(raw, "tokens")], env, () => decodeBoardAuthNow(raw, path, env))

const decodeBoardAuthNow = (
  raw: Record<string, unknown>,
  path: string,
  env: Readonly<Record<string, string | undefined>>,
): Effect.Effect<BoardAuth, Refused> => {
  const table = Schema.decodeUnknownResult(BoardTable)(raw.board ?? {})
  if (Result.isFailure(table)) {
    return Effect.fail(new Refused({ message: `config file ${path}: [board] ${describeIssue(table.failure)}` }))
  }
  if (typeof raw.token !== "string" || raw.token === "") {
    return Effect.fail(new Refused({ message: `config file ${path}: the board's token is the top-level token, which is missing; run agent-board init --token <token>` }))
  }
  const token = resolveWritten(raw.token, env, raw, tokenEnvName)
  if (Result.isFailure(token)) return Effect.fail(new Refused({ message: `config file ${path}: token: ${token.failure}` }))
  const written = table.success.tokens
  const agents = written === undefined ? undefined : resolveWritten(written, env, raw)
  if (agents !== undefined && Result.isFailure(agents)) {
    return Effect.fail(new Refused({ message: `config file ${path}: [board] tokens: ${agents.failure}` }))
  }
  return Effect.succeed({
    token: Redacted.make(token.success),
    ownerId: table.success.ownerId ?? defaultOwnerId,
    ownerHandle: table.success.ownerHandle ?? defaultOwnerHandle,
    ...(agents === undefined ? {} : { agents: Redacted.make(agents.success) }),
  })
}

/** The port `gateway serve` listens on when `[gateway]` names none. */
export const defaultGatewayPort = 8790

/** The address `gateway serve` listens on when `[gateway]` names none: this machine only. */
export const defaultGatewayHostname = "127.0.0.1"

const PerMinute = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }, { message: "must be 1 to 100000" }))

/**
 * The optional `[gateway]` table: this machine serves the public gateway for cloud bots
 * (`agent-board gateway serve`), in front of the board at `boardUrl`.
 */
export const GatewayTable = Schema.Struct({
  port: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }, { message: "must be 1 to 65535" })).annotate({
      description: `The port to listen on; default ${defaultGatewayPort}.`,
    }),
  ),
  hostname: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "The address to listen on; default 127.0.0.1, so only a tunnel publishes the gateway.",
  })),
  boardUrl: Schema.optionalKey(BoardUrl.annotate({
    description: "The private board the gateway calls; default the top-level url.",
  })),
  boardToken: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1, { message: "must be a token, $NAME or op://" })).annotate({
    description:
      "The gateway's own agent token for the board, \"op://vault/item/field\" or \"$NAME\": one of [board] tokens, whose can reaches p/ and context/ but not main (never the owner's token). Never printed.",
  })),
  ownerBoardToken: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1, { message: "must be a token, $NAME or op://" })).annotate({
    description:
      "A second agent token for the board, used only for owner tokens' calls (a request in main, the org rules doc): one of [board] tokens whose can reaches main (post) and context/. Without it the gateway refuses owner tokens. Never printed.",
  })),
  ratePerMinute: Schema.optionalKey(PerMinute.annotate({ description: "Calls a bot token may make per minute; default 60." })),
  rateBurst: Schema.optionalKey(PerMinute.annotate({ description: "Calls a bot token may make at once before the per-minute rate applies; default 20." })),
  postingPerMinute: Schema.optionalKey(PerMinute.annotate({
    description: "Posting calls (done, fail, ask, assign, answer, cancel, remember) a bot token may make per minute; default 10.",
  })),
}).annotate({
  description: "This machine serves the gateway for cloud bots: `agent-board gateway serve`, POST /v1/<verb> with a bot token, in front of the private board.",
})

/** The `[gateway]` table, decoded: what `gateway serve` needs. */
export type GatewayConfig = {
  readonly port: number
  readonly hostname: string
  readonly boardUrl: string
  readonly boardToken: Redacted.Redacted<string>
  /** For owner tokens' calls; none: owner tokens are refused. */
  readonly ownerBoardToken: Option.Option<Redacted.Redacted<string>>
  readonly limits: { readonly perMinute: number; readonly burst: number; readonly postingPerMinute: number }
}

/**
 * The `[owner]` table: the owner's working hours, local time, every day of the week. A question with
 * a default (`ask --default`) waiting on the owner is answered with it 2 hours after asking inside
 * them, else at the next workday start. Kept out of the board settings, so `init --force` leaves it.
 */
export const OwnerTable = Schema.Struct({
  workday: Schema.optionalKey(Schema.String.check(
    Schema.makeFilter((text: string) => Option.isSome(parseWorkday(text)) || `must be "HH:MM-HH:MM", start before end, like "${DEFAULT_WORKDAY}"`),
  ).annotate({ description: `The owner's working day, "HH:MM-HH:MM" local time; "${DEFAULT_WORKDAY}" when unset.` })),
})

/** The owner's working day from the config file's `[owner] workday`, else 09:00-18:00. */
export const decodeWorkday = (raw: Record<string, unknown>, path: string): Effect.Effect<WorkdayHours, Refused> => {
  const table = Schema.decodeUnknownResult(OwnerTable)(raw.owner ?? {})
  if (Result.isFailure(table)) {
    return Effect.fail(new Refused({ message: `config file ${path}: [owner] ${describeIssue(table.failure)}` }))
  }
  return Effect.succeed(Option.getOrThrow(parseWorkday(table.success.workday ?? DEFAULT_WORKDAY)))
}

/** The config file's `[owner] workday` (see `decodeWorkday`); 09:00-18:00 without a file. */
export const readWorkday = (at?: string): Effect.Effect<WorkdayHours, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    return yield* decodeWorkday(yield* readRawConfig(path), path)
  })

/**
 * The `[gateway]` table, or none when the file has none. `boardToken` is required, and read from the
 * environment (`$NAME`) or 1Password (`op://`) when written so; the board's URL defaults to the
 * top-level url.
 */
export const decodeGatewayConfig = (
  raw: Record<string, unknown>,
  path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Effect.Effect<Option.Option<GatewayConfig>, Refused> => {
  const written = typeof raw.gateway === "object" && raw.gateway !== null ? (raw.gateway as Record<string, unknown>) : {}
  // gateway serve has no terminal to unlock 1Password in: take the runner's values first.
  return afterPriming([written.boardToken, written.ownerBoardToken], env, () => decodeGatewayConfigNow(raw, path, env))
}

const decodeGatewayConfigNow = (
  raw: Record<string, unknown>,
  path: string,
  env: Readonly<Record<string, string | undefined>>,
): Effect.Effect<Option.Option<GatewayConfig>, Refused> => {
  if (raw.gateway === undefined) return Effect.succeed(Option.none())
  const table = Schema.decodeUnknownResult(GatewayTable)(raw.gateway)
  if (Result.isFailure(table)) {
    return Effect.fail(new Refused({ message: `config file ${path}: [gateway] ${describeIssue(table.failure)}` }))
  }
  const t = table.success
  const url = t.boardUrl ?? raw.url
  const boardUrl = Schema.decodeUnknownResult(BoardUrl)(url)
  if (Result.isFailure(boardUrl)) {
    return Effect.fail(new Refused({ message: `config file ${path}: [gateway] calls the board at boardUrl or the top-level url, which ${describeIssue(boardUrl.failure)}` }))
  }
  if (t.boardToken === undefined) {
    return Effect.fail(new Refused({
      message: `config file ${path}: [gateway] boardToken is missing: give the gateway its own agent token (one of [board] tokens, not reaching main), as "op://vault/item/field" or "$NAME"`,
    }))
  }
  const token = resolveWritten(t.boardToken, env, raw)
  if (Result.isFailure(token)) return Effect.fail(new Refused({ message: `config file ${path}: [gateway] boardToken: ${token.failure}` }))
  const ownerToken = t.ownerBoardToken === undefined ? undefined : resolveWritten(t.ownerBoardToken, env, raw)
  if (ownerToken !== undefined && Result.isFailure(ownerToken)) {
    return Effect.fail(new Refused({ message: `config file ${path}: [gateway] ownerBoardToken: ${ownerToken.failure}` }))
  }
  return Effect.succeed(Option.some({
    port: t.port ?? defaultGatewayPort,
    hostname: t.hostname ?? defaultGatewayHostname,
    boardUrl: boardUrl.success,
    boardToken: Redacted.make(token.success),
    ownerBoardToken: ownerToken === undefined ? Option.none() : Option.some(Redacted.make(ownerToken.success)),
    limits: { perMinute: t.ratePerMinute ?? 60, burst: t.rateBurst ?? 20, postingPerMinute: t.postingPerMinute ?? 10 },
  }))
}

/** The config file's `[gateway]` table (see `decodeGatewayConfig`). */
export const readGatewayConfig = (
  at?: string,
): Effect.Effect<Option.Option<GatewayConfig>, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    return yield* decodeGatewayConfig(yield* readRawConfig(path), path)
  })

/** The config file's `decodeBoardAuth`. */
export const readBoardAuth = (at?: string): Effect.Effect<BoardAuth, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    return yield* decodeBoardAuth(yield* readRawConfig(path), path)
  })

/** The config file's `[board]` table (see `decodeBoardConfig`). */
export const readBoardConfig = (
  at?: string,
): Effect.Effect<Option.Option<BoardConfig>, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    return yield* decodeBoardConfig(yield* readRawConfig(path), path)
  })

/** The settings, if the config file has them. */
export const readSettingsIfAny = (
  at?: string,
): Effect.Effect<Settings | undefined, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    return hasSettings(yield* readRawConfig(path)) ? yield* readSettings(path) : undefined
  })

/**
 * Write the settings into the config file, mode 600, keeping its other keys (the agent settings) as
 * written, comments included. A file this cannot edit in place is rewritten whole, without its comments.
 */
export const writeSettings = (
  settings: Settings,
  at?: string,
): Effect.Effect<void, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    const text = yield* readConfigText(path)
    const parsed = text === undefined ? {} : yield* parseConfig(text, path)
    const owned = [...Object.keys(Settings.fields), ...retired]
    const others = Object.fromEntries(Object.entries(parsed).filter(([key]) => !owned.includes(key)))
    const plain = yield* Schema.encodeEffect(Settings)(settings).pipe(
      Effect.mapError((cause) => new Refused({ message: `could not write ${path}: ${describeIssue(cause)}` })),
    )
    // A token that came from "$NAME" or "op://…" is written back as written: the one it was decoded
    // from, else the file's own when that names the same value (an op:// one only if already read).
    const fileRef = referenced(parsed.token) !== undefined || isOpReference(parsed.token) ? parsed.token as string : undefined
    const fileValue = fileRef === undefined
      ? undefined
      : isOpReference(fileRef)
      ? cachedOpValue(fileRef) ?? process.env[tokenEnvName]
      : process.env[referenced(fileRef)!]
    const ref = tokenRefs.get(settings) ?? (fileRef !== undefined && fileValue === plain.token ? fileRef : undefined)
    // A machine with the default name stays out of the file, so the file still fits any machine.
    const hostName = hostNamed.has(settings) || (!("machine" in parsed) && text !== undefined && plain.machine === defaultMachine())
    const { machine: _machine, ...rest } = plain
    const named = hostName ? rest : plain
    const stamped = configVersion > 1 ? { ...named, configVersion: Math.max(configVersion, named.configVersion ?? 1) } : named
    const encoded = ref === undefined ? stamped : { ...stamped, token: ref }
    const inPlace = text !== undefined ? replaceTopLevel(text, owned, encoded) : undefined
    if (inPlace !== undefined) return yield* writeConfigText(inPlace, path)
    yield* writeRawConfig({ ...encoded, ...others }, path)
  })

/**
 * The optional `[remote]` table: this agent-board is a cloud bot's, and talks to the public gateway
 * (`url`) with its bot token instead of the board. `AGENT_BOARD_URL` and `AGENT_BOARD_TOKEN` in the
 * environment do the same and win over it.
 */
export const RemoteTable = Schema.Struct({
  url: BoardUrl.annotate({ description: "The gateway's base URL, like https://board-gw.example.com (POST /v1/<verb> below it)." }),
  token: Schema.String.check(Schema.isMinLength(1, { message: "must be a bot token, $NAME or op://" })).annotate({
    description: "The bot token (`agent-board token new`), \"op://vault/item/field\" or \"$NAME\"; its role and project are the bot's. Never printed.",
  }),
}).annotate({
  description: "Remote mode: talk to the gateway for cloud bots instead of the board; the bot's role and project come from its token.",
})

/** Where remote mode sends calls: the gateway's base URL and the bot token, resolved. */
export type RemoteConfig = {
  readonly url: string
  readonly token: Redacted.Redacted<string>
  /** Where it was set: the environment or the config file. */
  readonly from: "env" | "config"
}

/** The environment variable that turns remote mode on: the gateway's base URL. */
export const remoteUrlEnvName = "AGENT_BOARD_URL"

/**
 * Remote mode's settings, or none: `AGENT_BOARD_URL` (with `AGENT_BOARD_TOKEN`) in the environment,
 * else the config file's `[remote]` table. A runner session's `AGENT_BOARD_TOKEN` alone (the board's
 * token, handed by the runner) never turns it on.
 */
export const decodeRemoteConfig = (
  raw: Record<string, unknown>,
  path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Effect.Effect<Option.Option<RemoteConfig>, Refused> => {
  const envUrl = env[remoteUrlEnvName]
  if (envUrl !== undefined && envUrl !== "") {
    const url = Schema.decodeUnknownResult(BoardUrl)(envUrl)
    if (Result.isFailure(url)) {
      return Effect.fail(new Refused({ message: `${remoteUrlEnvName} ${describeIssue(url.failure).replace(/like \S+/, "like https://board-gw.example.com")}` }))
    }
    const token = env[tokenEnvName]
    if (token === undefined || token === "") {
      return Effect.fail(new Refused({ message: `${remoteUrlEnvName} is set (remote mode) but ${tokenEnvName} is not: set it to this bot's token` }))
    }
    return Effect.succeed(Option.some({ url: url.success.replace(/\/+$/, ""), token: Redacted.make(token), from: "env" as const }))
  }
  if (raw.remote === undefined) return Effect.succeed(Option.none())
  const table = Schema.decodeUnknownResult(RemoteTable)(raw.remote)
  if (Result.isFailure(table)) {
    return Effect.fail(new Refused({ message: `config file ${path}: [remote] ${describeIssue(table.failure)}` }))
  }
  const token = resolveWritten(table.success.token, env, raw, tokenEnvName)
  if (Result.isFailure(token)) return Effect.fail(new Refused({ message: `config file ${path}: [remote] token: ${token.failure}` }))
  return Effect.succeed(Option.some({ url: table.success.url.replace(/\/+$/, ""), token: Redacted.make(token.success), from: "config" as const }))
}

/** The environment's or the config file's remote mode (see `decodeRemoteConfig`). */
export const readRemoteConfig = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  at?: string,
): Effect.Effect<Option.Option<RemoteConfig>, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const envUrl = env[remoteUrlEnvName]
    // The environment alone decides: no config file needed on a bot's machine.
    if (envUrl !== undefined && envUrl !== "") return yield* decodeRemoteConfig({}, "", env)
    const path = at ?? (yield* settingsPath({ ...env }))
    return yield* decodeRemoteConfig(yield* readRawConfig(path), path, env)
  })
