/**
 * The machine's config file, `$XDG_CONFIG_HOME/agent-board/config.json` (default
 * `~/.config/agent-board/`), mode 600. One file for everything a machine customizes: these settings
 * (the board's URL and token, this machine's name, what its runner serves) and, beside them, how
 * each role's agent runs (`harnesses`, `models`, `roles`, `env`; see agentsConfig.ts). Writing the
 * settings keeps every other key in the file. Decoded with Schema; a missing or malformed
 * value is an error naming the field, and no message ever carries a token.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { Effect, Result, Schema } from "effect"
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

/** Which host the runner starts sessions in. */
export const HostName = Schema.Literals(["herdr", "rex", "headless"])
export type HostName = typeof HostName.Type

const Command = Schema.Array(Schema.String).check(Schema.isMinLength(1, { message: "must name a program" }))

/** The settings file. */
export const Settings = Schema.Struct({
  /** The board's mount, `https://…/api/board`. */
  url: BoardUrl,
  /** This machine's name. */
  machine: MachineName,
  /** The board's token, shared by every role; who speaks is the `ab.from` label. Never printed. */
  token: Token,
  /** The roles this machine's runner serves. (Older files call it `roles`, as a list.) */
  serve: Schema.Array(Role),
  /** Which host sessions run in. */
  host: HostName,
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
  /**
   * TypeSafe's API key, for Jev to propose each owner request's intent before the orchestrator reads
   * it; `TYPESAFE_API_KEY` stands in when absent, and without either requests go in unproposed. Never printed.
   */
  typesafeApiKey: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1, { message: "must not be empty" }))),
  /** The headless host's options. */
  headless: Schema.optionalKey(Schema.Struct({
    printFlag: Schema.optionalKey(Schema.String),
    logDir: Schema.optionalKey(Schema.String),
  })),
})
export type Settings = typeof Settings.Type

/** Where the settings file lives. */
export const settingsPath = (env: Record<string, string | undefined> = process.env): string =>
  join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agent-board", "config.json")

/** `~/x` as an absolute path. */
export const expandHome = (path: string): string => (path === "~" || path.startsWith("~/") ? homedir() + path.slice(1) : path)

/** A schema failure on one line, with every token value cut out. */
export const describeIssue = (error: Schema.SchemaError, secrets: ReadonlyArray<string>): string =>
  secrets
    .flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)])
    .filter((secret) => secret.length > 0)
    .reduce((text, secret) => text.split(secret).join("[token]"), error.message.replace(/\n\s*/g, " "))

/** The token string in an undecoded settings value, so no message can show it. */
const tokenStrings = (raw: unknown): ReadonlyArray<string> => {
  const token = typeof raw === "object" && raw !== null ? (raw as { token?: unknown }).token : undefined
  return typeof token === "string" ? [token] : []
}

/** An older file's `roles` list is `serve`; `roles` is now the per-role agent settings. */
const upgrade = (raw: unknown): unknown => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw
  const { roles, ...rest } = raw as Record<string, unknown>
  if (!Array.isArray(roles)) return raw
  return "serve" in rest ? rest : { ...rest, serve: roles }
}

/** The config file as JSON, with an older `roles` list moved to `serve`; `{}` when there is none. */
export const readRawConfig = (path = settingsPath()): Effect.Effect<Record<string, unknown>, Refused> =>
  Effect.try({
    try: () => (existsSync(path) ? upgrade(JSON.parse(readFileSync(path, "utf8"))) as Record<string, unknown> : {}),
    catch: () => new Refused({ message: `config file ${path} is not JSON` }),
  })

/** Write the whole config file with mode 600, atomically. */
export const writeRawConfig = (raw: Record<string, unknown>, path = settingsPath()): Effect.Effect<void, Refused> =>
  Effect.try({
    try: () => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const tmp = `${path}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 })
      chmodSync(tmp, 0o600)
      renameSync(tmp, path)
    },
    catch: (cause) => new Refused({ message: `could not write ${path}: ${cause instanceof Error ? cause.message : String(cause)}` }),
  })

/** Whether the config file has the machine's settings yet (`agent-board init` writes them). */
export const hasSettings = (raw: Record<string, unknown>): boolean => "url" in raw

/** Decode a settings value; the error names the field. */
export const decodeSettings = (input: unknown, path: string): Effect.Effect<Settings, Refused> => {
  const raw = upgrade(input)
  const decoded = Schema.decodeUnknownResult(Settings)(raw)
  return Result.isSuccess(decoded)
    ? Effect.succeed(decoded.success)
    : Effect.fail(new Refused({ message: `settings file ${path}: ${describeIssue(decoded.failure, tokenStrings(raw))}` }))
}

/** The settings file, or a refusal saying how to make one. */
export const readSettings = (path = settingsPath()): Effect.Effect<Settings, Refused> =>
  Effect.gen(function*() {
    if (!existsSync(path)) {
      return yield* new Refused({ message: `no settings file at ${path}; run agent-board init` })
    }
    // The file holds the token: make it private again if something loosened it.
    yield* Effect.sync(() => {
      if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600)
    })
    const raw = yield* readRawConfig(path)
    if (!hasSettings(raw)) return yield* new Refused({ message: `${path} has no board settings yet; run agent-board init` })
    return yield* decodeSettings(raw, path)
  })

/** The settings, if the config file has them. */
export const readSettingsIfAny = (path = settingsPath()): Effect.Effect<Settings | undefined, Refused> =>
  readRawConfig(path).pipe(Effect.flatMap((raw) => (hasSettings(raw) ? readSettings(path) : Effect.succeed(undefined))))

/** Write the settings into the config file, mode 600, keeping its other keys (the agent settings). */
export const writeSettings = (settings: Settings, path = settingsPath()): Effect.Effect<void, Refused> =>
  Effect.gen(function*() {
    const existing = yield* readRawConfig(path)
    const others = Object.fromEntries(Object.entries(existing).filter(([key]) => !(key in Settings.fields)))
    const encoded = yield* Effect.try({
      try: () => Schema.encodeSync(Settings)(settings),
      catch: (cause) => new Refused({ message: `could not write ${path}: ${String(cause)}` }),
    })
    yield* writeRawConfig({ ...encoded, ...others }, path)
  })
