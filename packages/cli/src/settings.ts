/**
 * The machine's config file, `$XDG_CONFIG_HOME/agent-board/config.json` (default
 * `~/.config/agent-board/`), mode 600. One file for everything a machine customizes: these settings
 * (the board's URL and token, this machine's name, what its runner serves) and, beside them, how
 * each role's agent runs (`harnesses`, `models`, `roles`, `env`; see agentsConfig.ts). Writing the
 * settings keeps every other key in the file. The file is JSONC: it may hold comments, which a
 * rewrite drops. Decoded with Schema, not ConfigProvider: the file is one nested JSON value that
 * also feeds the agents layers. A missing or malformed value is an error naming the field; the
 * token and TypeSafe key decode as Redacted, so no message or log ever carries them.
 */
import { homedir } from "node:os"
import { BunServices } from "@effect/platform-bun"
import { Effect, FileSystem, Layer, Path, Result, Schema } from "effect"
import { Jsonc } from "effect/encoding"
import { Role } from "@agent-board/protocol"
import { Refused } from "./errors.ts"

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

/** A token in the config file: a string there, Redacted once decoded, so it never prints. */
export const RedactedToken = Schema.RedactedFromValue(Token)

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

/** The settings file. */
export const Settings = Schema.Struct({
  /** The board's mount, `https://…/api/board`. */
  url: BoardUrl,
  /** This machine's name. */
  machine: MachineName,
  /** The board's token, shared by every role; who speaks is the `ab.from` label. Never printed. */
  token: RedactedToken,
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
  /** Minutes a session may run before it is stopped and its task failed; 120 when absent. */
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
    return path.join(env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "agent-board", "config.json")
  })

/** `~/x` as an absolute path. */
export const expandHome = (path: string): string => (path === "~" || path.startsWith("~/") ? homedir() + path.slice(1) : path)

/** A schema failure on one line. Schema messages name the field, never the value. */
export const describeIssue = (error: Schema.SchemaError): string => error.message.replace(/\n\s*/g, " ")

/** An older file's `roles` list is `serve`; `roles` is now the per-role agent settings. */
const upgrade = (raw: unknown): unknown => {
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

/**
 * The config file as JSON (comments allowed), with an older `roles` list moved to `serve`; `{}`
 * when there is none.
 */
export const readRawConfig = (
  at?: string,
): Effect.Effect<Record<string, unknown>, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    const fs = yield* FileSystem.FileSystem
    const notJson = new Refused({ message: `config file ${path} is not JSON` })
    if (!(yield* fs.exists(path).pipe(Effect.mapError(() => notJson)))) return {}
    const text = yield* fs.readFileString(path).pipe(Effect.mapError(() => notJson))
    const parsed = Jsonc.parse(text)
    if (Result.isFailure(parsed)) return yield* notJson
    return upgrade(parsed.success) as Record<string, unknown>
  })

/** Counts this process's config writes, so concurrent writes never share a temp file. */
let writes = 0

/**
 * Write the whole config file with mode 600, atomically: each write goes to its own temp file, then
 * a rename. Concurrent writes leave one of them whole. Comments in the old file are not kept.
 */
export const writeRawConfig = (
  raw: Record<string, unknown>,
  at?: string,
): Effect.Effect<void, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const tmp = `${path}.${process.pid}.${++writes}.tmp`
    yield* Effect.gen(function*() {
      yield* fs.makeDirectory(paths.dirname(path), { recursive: true, mode: 0o700 })
      yield* fs.writeFileString(tmp, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 })
      yield* fs.chmod(tmp, 0o600)
      yield* fs.rename(tmp, path)
    }).pipe(Effect.mapError((cause) => new Refused({ message: `could not write ${path}: ${cause.message}` })))
  })

/** Whether the config file has the machine's settings yet (`agent-board init` writes them). */
export const hasSettings = (raw: Record<string, unknown>): boolean => "url" in raw

/** Decode a settings value; the error names the field. */
export const decodeSettings = (input: unknown, path: string): Effect.Effect<Settings, Refused> => {
  const decoded = Schema.decodeUnknownResult(Settings)(upgrade(input))
  return Result.isSuccess(decoded)
    ? Effect.succeed(decoded.success)
    : Effect.fail(new Refused({ message: `settings file ${path}: ${describeIssue(decoded.failure)}` }))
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

/** The settings, if the config file has them. */
export const readSettingsIfAny = (
  at?: string,
): Effect.Effect<Settings | undefined, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    return hasSettings(yield* readRawConfig(path)) ? yield* readSettings(path) : undefined
  })

/** Write the settings into the config file, mode 600, keeping its other keys (the agent settings). */
export const writeSettings = (
  settings: Settings,
  at?: string,
): Effect.Effect<void, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* pathOr(at)
    const existing = yield* readRawConfig(path)
    const others = Object.fromEntries(Object.entries(existing).filter(([key]) => !(key in Settings.fields) && !retired.includes(key)))
    const encoded = yield* Schema.encodeEffect(Settings)(settings).pipe(
      Effect.mapError((cause) => new Refused({ message: `could not write ${path}: ${describeIssue(cause)}` })),
    )
    yield* writeRawConfig({ ...encoded, ...others }, path)
  })
