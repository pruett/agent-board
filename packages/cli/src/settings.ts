/**
 * The machine's settings file, `$XDG_CONFIG_HOME/agent-board/config.json` (default
 * `~/.config/agent-board/`), written with mode 600: the board's URL, this machine's name, a token
 * per role, and what this machine's runner serves. Decoded with Schema; a missing or malformed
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

/** One token per role; any may be missing until `tokens mint`. */
export const Tokens = Schema.Struct({
  owner: Schema.optionalKey(Token),
  orchestrator: Schema.optionalKey(Token),
  lead: Schema.optionalKey(Token),
  implementer: Schema.optionalKey(Token),
  reviewer: Schema.optionalKey(Token),
  researcher: Schema.optionalKey(Token),
})

/** Which host the runner starts sessions in. */
export const HostName = Schema.Literals(["herdr", "headless"])
export type HostName = typeof HostName.Type

const Command = Schema.Array(Schema.String).check(Schema.isMinLength(1, { message: "must name a program" }))

/** The settings file. */
export const Settings = Schema.Struct({
  /** The board's mount, `https://…/api/board`. */
  url: BoardUrl,
  /** This machine's name. */
  machine: MachineName,
  /** One token per role. Never printed. */
  tokens: Tokens,
  /** The roles this machine's runner serves. */
  roles: Schema.Array(Role),
  /** The projects this machine knows; its runner serves these, and `tokens mint` grants them. */
  projects: Schema.Array(Schema.String),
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

/** The token strings in an undecoded settings value, so no message can show one. */
const tokenStrings = (raw: unknown): ReadonlyArray<string> => {
  if (typeof raw !== "object" || raw === null) return []
  const tokens = (raw as { tokens?: unknown }).tokens
  if (typeof tokens !== "object" || tokens === null) return []
  return Object.values(tokens).flatMap((v) => (typeof v === "string" ? [v] : []))
}

/** Decode a settings value; the error names the field. */
export const decodeSettings = (raw: unknown, path: string): Effect.Effect<Settings, Refused> => {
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
    // The file holds tokens: make it private again if something loosened it.
    yield* Effect.sync(() => {
      if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600)
    })
    const raw = yield* Effect.try({
      try: () => JSON.parse(readFileSync(path, "utf8")) as unknown,
      catch: () => new Refused({ message: `settings file ${path} is not JSON` }),
    })
    return yield* decodeSettings(raw, path)
  })

/** The settings file if there is one. */
export const readSettingsIfAny = (path = settingsPath()): Effect.Effect<Settings | undefined, Refused> =>
  existsSync(path) ? readSettings(path) : Effect.succeed(undefined)

/** Write the settings file with mode 600, replacing it whole. */
export const writeSettings = (settings: Settings, path = settingsPath()): Effect.Effect<void, Refused> =>
  Effect.try({
    try: () => {
      const encoded = Schema.encodeSync(Settings)(settings)
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const tmp = `${path}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(encoded, null, 2) + "\n", { mode: 0o600 })
      chmodSync(tmp, 0o600)
      renameSync(tmp, path)
    },
    catch: (cause) => new Refused({ message: `could not write ${path}: ${cause instanceof Error ? cause.message : String(cause)}` }),
  })
