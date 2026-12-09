/**
 * The machine's config file, `$XDG_CONFIG_HOME/agent-board/config.toml` (default
 * `~/.config/agent-board/`), mode 600. One file for everything a machine customizes: these settings
 * (the board's URL and token, this machine's name, what its runner serves) and, beside them, how
 * each role's agent runs (`harnesses`, `models`, `roles`, `env`, `prompt`; see agentsConfig.ts).
 * Writing the settings replaces only their keys and keeps the rest of the file as written, comments
 * included. An older `config.json` (JSON with comments) beside it is moved into config.toml on the
 * first read and kept as `config.json.migrated`. Decoded with Schema, not ConfigProvider: the file is
 * one nested value that also feeds the agents layers. A missing or malformed value is an error naming
 * the field; the token decodes as Redacted, so no message or log ever carries it. The token may be
 * `"$NAME"`, read from the environment, or `"op://vault/item/field"`, read from 1Password (see
 * opRef.ts), so the file itself holds no secret; either is written back as written. A config file that
 * is a symlink is written through to its target.
 */
import { homedir, hostname, userInfo } from "node:os"
import { BunServices } from "@effect/platform-bun"
import { Console, Effect, FileSystem, Layer, Option, Path, Redacted, Result, Schema } from "effect"
import { Role } from "@agent-board/protocol"
import { Refused } from "./errors.ts"
import { cachedOpValue, isOpReference, opAccountOf, readOpRef, tokenEnvName } from "./opRef.ts"
import { type MachineId, machineId } from "./machineId.ts"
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
  /** The roles this machine's runner serves. (Older files call it `roles`, as a list.) */
  serve: Schema.Array(Role),
  /** How many sessions may run at once on this machine. */
  maxSessions: Schema.Int.check(Schema.isGreaterThan(0, { message: "must be at least 1" })),
  /** Where a project without `working_directory.<machine>` runs: `<defaultRoot>/<project>`. */
  defaultRoot: Schema.String,
  /** The agent command per role, without the prompt; `claude` when absent. */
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

/** An older file's `roles` list is `serve`; `roles` is now the per-role agent settings. */
export const upgrade = (raw: unknown): unknown => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw
  const { roles, typesafeApiKey, ...rest } = raw as Record<string, unknown>
  const out: Record<string, unknown> = Array.isArray(roles)
    ? ("serve" in rest ? rest : { ...rest, serve: roles })
    : roles === undefined ? rest : { ...rest, roles }
  // An older file's `typesafeApiKey` is the key in `env`, where every key lives now.
  if (typeof typesafeApiKey === "string" && typesafeApiKey !== "") {
    const env = typeof out.env === "object" && out.env !== null && !Array.isArray(out.env) ? out.env as Record<string, unknown> : {}
    if (!("TYPESAFE_API_KEY" in env)) out.env = { ...env, TYPESAFE_API_KEY: typesafeApiKey }
  }
  return out
}

/** Where the config file is: the given path, else the default. */
const pathOr = (path: string | undefined) => (path === undefined ? settingsPath() : Effect.succeed(path))

/** Drops `null` values, which TOML cannot hold: an older JSON file used them to remove a key. */
const withoutNulls = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.filter((x) => x !== null).map(withoutNulls)
    : typeof v === "object" && v !== null
    ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, withoutNulls(x)]))
    : v

/** A text written as an array of lines, as one string: TOML writes it as a multi-line string. */
const joined = (v: unknown): unknown =>
  Array.isArray(v) && v.every((x) => typeof x === "string") ? v.join("\n") : v

/** An older file's texts (everything under `prompt`, each role's `prompt`) as strings. */
const textsJoined = (raw: Record<string, unknown>): Record<string, unknown> => {
  const all = (v: unknown): unknown =>
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, all(x)]))
      : joined(v)
  const roles = typeof raw.roles === "object" && raw.roles !== null && !Array.isArray(raw.roles)
    ? Object.fromEntries(Object.entries(raw.roles).map(([role, r]) => [
      role,
      typeof r === "object" && r !== null && "prompt" in r ? { ...r, prompt: joined((r as { prompt: unknown }).prompt) } : r,
    ]))
    : raw.roles
  return { ...raw, ...(raw.prompt === undefined ? {} : { prompt: all(raw.prompt) }), ...(roles === undefined ? {} : { roles }) }
}

/**
 * When config.toml is missing and an older config.json (JSON with comments) is beside it: write its
 * contents to config.toml, mode 600, keep it as config.json.migrated, and say so on stderr.
 */
export const migrateJsonConfig = (path: string): Effect.Effect<void, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    if (!path.endsWith(".toml")) return
    const fs = yield* FileSystem.FileSystem
    const exists = (p: string) => fs.exists(p).pipe(Effect.orElseSucceed(() => false))
    const json = path.replace(/\.toml$/, ".json")
    if ((yield* exists(path)) || !(yield* exists(json))) return
    const notJson = new Refused({ message: `config file ${json} is not JSON` })
    const text = yield* fs.readFileString(json).pipe(Effect.mapError(() => notJson))
    const parsed = yield* Effect.try({ try: () => Bun.JSONC.parse(text) as unknown, catch: () => notJson })
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return yield* notJson
    const { $schema: _schema, ...raw } = withoutNulls(upgrade(parsed)) as Record<string, unknown>
    yield* writeRawConfig(textsJoined(raw), path)
    // Another process may have moved it first.
    yield* fs.rename(json, `${json}.migrated`).pipe(Effect.andThen(fs.chmod(`${json}.migrated`, 0o600)), Effect.ignore)
    yield* Console.error(`moved ${json} to ${path}; the old file is kept as ${json}.migrated`)
  })

/** The config file as written, migrating an older config.json first; undefined when there is none. */
export const readConfigText = (
  at?: string,
): Effect.Effect<string | undefined, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    const fs = yield* FileSystem.FileSystem
    yield* migrateJsonConfig(path)
    const unreadable = new Refused({ message: `could not read config file ${path}` })
    if (!(yield* fs.exists(path).pipe(Effect.mapError(() => unreadable)))) return undefined
    return yield* fs.readFileString(path).pipe(Effect.mapError(() => unreadable))
  })

/** The config file's text as data; the error names the file and never quotes it. */
const parseConfig = (text: string, path: string): Effect.Effect<Record<string, unknown>, Refused> => {
  const parsed = parseToml(text)
  if (Result.isFailure(parsed)) return Effect.fail(new Refused({ message: `config file ${path} is not TOML` }))
  const version = parsed.success.configVersion
  return typeof version === "number" && version > configVersion
    ? Effect.fail(olderThanConfig(path, version))
    : Effect.succeed(parsed.success)
}

/**
 * The config file as data, with an older `roles` list moved to `serve`; `{}` when there is none.
 * An older config.json beside it is migrated first.
 */
export const readRawConfig = (
  at?: string,
): Effect.Effect<Record<string, unknown>, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    const text = yield* readConfigText(path)
    if (text === undefined) return {}
    return upgrade(yield* parseConfig(text, path)) as Record<string, unknown>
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
): Effect.Effect<Settings, Refused> => {
  const given = upgrade(input)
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
    yield* migrateJsonConfig(path)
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
 * postgresql@17 service, as the current user (brew's initdb makes that user the superuser, no password).
 */
export const defaultDatabaseUrl = (user: string = userInfo().username): string =>
  `postgres://${encodeURIComponent(user)}@localhost:5432/agent_board`

/** Where `board serve` keeps files and `board backup` its dumps, by default. */
export const stateDir = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  `${env.XDG_STATE_HOME || `${homedir()}/.local/state`}/agent-board`

/** The `[board]` table, decoded: what `board serve` and `board backup` need. */
export type BoardConfig = {
  /** The board's URL, from the top-level `url`. */
  readonly url: string
  readonly port: number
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
  readonly limits: { readonly perMinute: number; readonly burst: number; readonly postingPerMinute: number }
}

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
  return Effect.succeed(Option.some({
    port: t.port ?? defaultGatewayPort,
    hostname: t.hostname ?? "127.0.0.1",
    boardUrl: boardUrl.success,
    boardToken: Redacted.make(token.success),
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
 * written, comments included. A file this cannot edit in place (an older layout to upgrade) is
 * rewritten whole, without its comments.
 */
export const writeSettings = (
  settings: Settings,
  at?: string,
): Effect.Effect<void, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    const text = yield* readConfigText(path)
    const parsed = text === undefined ? {} : yield* parseConfig(text, path)
    const existing = upgrade(parsed) as Record<string, unknown>
    const owned = [...Object.keys(Settings.fields), ...retired]
    const others = Object.fromEntries(Object.entries(existing).filter(([key]) => !owned.includes(key)))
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
    // Edit in place unless the upgrade moved a key (typesafeApiKey into env, a roles list to serve).
    const inPlace = text !== undefined && !("typesafeApiKey" in parsed) && !Array.isArray(parsed.roles)
      ? replaceTopLevel(text, owned, encoded)
      : undefined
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
