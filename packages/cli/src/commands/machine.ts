/** The machine: init (the settings file), tokens mint, and the runner. */
import { existsSync, mkdirSync } from "node:fs"
import { hostname } from "node:os"
import { resolve, sep } from "node:path"
import { Console, Duration, Effect, Layer, Logger, Option, Redacted, Schema, Semaphore } from "effect"
import { Command, Flag } from "effect/cli"
import { type Permissions, permissions, protocolLayer, type Role, Role as RoleSchema, roles as allRoles } from "@agent-board/protocol"
import { Host, run as runRunner, Runner, type RunnerConfig } from "@agent-board/runner"
import * as Headless from "@agent-board/host-headless"
import * as Herdr from "@agent-board/host-herdr"
import { builtInRoles, manual } from "../assets.ts"
import { Refused, Usage } from "../errors.ts"
import { json, printJson } from "../io.ts"
import {
  BoardUrl,
  decodeSettings,
  expandHome,
  HostName,
  MachineName,
  readSettings,
  type Settings,
  settingsPath,
  writeSettings,
} from "../settings.ts"

/** The roles that run as agents: everyone but the owner. */
const agentRoles = allRoles.filter((r): r is Exclude<Role, "owner"> => r !== "owner")

const list = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional)

const split = (text: string) => text.split(",").map((s) => s.trim()).filter((s) => s.length > 0)

const decodeRoles = (text: string): Effect.Effect<ReadonlyArray<Role>, Usage> =>
  Effect.forEach(split(text), (r) =>
    Schema.is(RoleSchema)(r) ? Effect.succeed(r) : Effect.fail(new Usage({ message: `${r} is not a role: use ${agentRoles.join(", ")}` })))

/** A default machine name from the host name: lowercase, letters, digits and -. */
const defaultMachine = () =>
  hostname().split(".")[0]!.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+/, "").slice(0, 40) || "machine"

export const init = Command.make(
  "init",
  {
    url: Flag.String("url").pipe(Flag.withDescription("The board's URL, https://…/api/board"), Flag.withSchema(BoardUrl)),
    machine: Flag.String("machine").pipe(
      Flag.withDescription("This machine's name; default from the host name"),
      Flag.withSchema(MachineName),
      Flag.optional,
    ),
    roles: list("roles", `Roles this machine's runner serves, comma separated; default ${agentRoles.join(",")}`),
    projects: list("projects", "Projects this machine serves, comma separated; default none yet"),
    host: Flag.Literals("host", HostName.literals).pipe(Flag.withDescription("Where sessions run; default herdr when hc is installed"), Flag.optional),
    max: Flag.Int("max").pipe(Flag.withDescription("Sessions at once on this machine"), Flag.withDefault(4)),
    root: Flag.String("root").pipe(
      Flag.withDescription("Where a project without a working directory runs"),
      Flag.withDefault("~/agent-board/work"),
    ),
    agent: Flag.String("agent").pipe(Flag.withDescription("The agent command for every role, default claude"), Flag.optional),
    printFlag: Flag.String("print-flag").pipe(Flag.withDescription("Headless host: the flag before the prompt, default -p"), Flag.optional),
    logDir: Flag.String("log-dir").pipe(Flag.withDescription("Headless host: where session logs go"), Flag.optional),
    checkEvery: Flag.Finite("check-every").pipe(Flag.withDescription("Seconds between checks on a running session, default 15"), Flag.optional),
    lease: Flag.Int("lease").pipe(Flag.withDescription("Seconds a claim lasts between renewals, 30 to 3600; default the board's"), Flag.optional),
    sessionLimit: Flag.Finite("session-limit").pipe(
      Flag.withDescription("Minutes a session may run before it is stopped and its task failed, default 120"),
      Flag.optional,
    ),
    force: Flag.Boolean("force").pipe(Flag.withDescription("Replace an existing settings file"), Flag.withDefault(false)),
    json,
  },
  Effect.fn(function*(o) {
    const path = settingsPath()
    if (existsSync(path) && !o.force) {
      return yield* new Refused({ message: `${path} exists; pass --force to replace it (its tokens are lost)` })
    }
    const roles = Option.isSome(o.roles) ? yield* decodeRoles(o.roles.value) : agentRoles
    const headless = {
      ...(Option.isSome(o.printFlag) ? { printFlag: o.printFlag.value } : {}),
      ...(Option.isSome(o.logDir) ? { logDir: resolve(expandHome(o.logDir.value)) } : {}),
    }
    const command = Option.map(o.agent, (a) => a.split(/\s+/).filter((s) => s.length > 0))
    const raw = {
      url: o.url,
      machine: Option.getOrElse(o.machine, defaultMachine),
      tokens: {},
      roles,
      projects: Option.match(o.projects, { onNone: () => [], onSome: split }),
      host: Option.getOrElse(o.host, () => (Bun.which("hc") ? "herdr" : "headless")),
      maxSessions: o.max,
      defaultRoot: resolve(expandHome(o.root)),
      ...(Option.isSome(command) ? { commands: Object.fromEntries(agentRoles.map((r) => [r, command.value])) } : {}),
      ...(Option.isSome(o.checkEvery) ? { checkEvery: o.checkEvery.value } : {}),
      ...(Option.isSome(o.lease) ? { lease: o.lease.value } : {}),
      ...(Option.isSome(o.sessionLimit) ? { sessionLimit: o.sessionLimit.value } : {}),
      ...(Object.keys(headless).length > 0 ? { headless } : {}),
    }
    const settings = yield* decodeSettings(raw, path)
    yield* writeSettings(settings, path)
    if (o.json) return yield* printJson({ path, machine: settings.machine, url: settings.url })
    yield* Console.log(`wrote ${path} for machine ${settings.machine}; next: agent-board tokens mint`)
  }),
).pipe(Command.withDescription("Write this machine's settings file; refuses to replace one without --force"))

/** 32 random bytes as base64url: a token. */
const newToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")

const sha256Hex = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")

/** One `BOARD_TOKENS` entry, in the format `adapters/auth-token` reads. */
interface TokenEntry {
  readonly id: string
  readonly handle: string
  readonly can: Permissions
}

/** The `BOARD_TOKENS` entries for this machine's tokens: hash to who it is and what it may do. */
export const boardTokens = (settings: Settings): Effect.Effect<Record<string, TokenEntry>> =>
  Effect.promise(async () => {
    const out: Record<string, TokenEntry> = {}
    for (const role of allRoles) {
      const token = settings.tokens[role]
      if (token === undefined) continue
      const name = `${role}-${settings.machine}`
      out[await sha256Hex(token)] = { id: `token:agent:${name}`, handle: name, can: permissions(role, settings.projects) }
    }
    return out
  })

export const mint = Command.make(
  "mint",
  {
    rotate: Flag.Boolean("rotate").pipe(Flag.withDescription("Replace every token, not only the missing ones"), Flag.withDefault(false)),
    json,
  },
  Effect.fn(function*({ rotate }) {
    const path = settingsPath()
    const settings = yield* readSettings(path)
    const tokens = { ...settings.tokens }
    const made: Array<Role> = []
    for (const role of allRoles) {
      if (rotate || tokens[role] === undefined) {
        tokens[role] = newToken()
        made.push(role)
      }
    }
    const next: Settings = { ...settings, tokens }
    yield* writeSettings(next, path)
    const entries = yield* boardTokens(next)
    // stdout is the JSON alone, so it can be piped; the note goes to stderr.
    yield* Console.log(JSON.stringify(entries))
    yield* Console.error(
      `${made.length === 0 ? "kept every token" : `made tokens for ${made.join(", ")}`}; saved in ${path}. ` +
        `Merge the JSON above into the Worker's BOARD_TOKENS secret; projects granted: ${settings.projects.join(", ") || "none"}.`,
    )
  }),
).pipe(Command.withDescription("Make one token per role, save them, and print BOARD_TOKENS for the Worker"))

export const tokens = Command.make("tokens").pipe(
  Command.withDescription("This machine's tokens"),
  Command.withSubcommands([mint]),
)

/** Makes a missing default working directory before the host starts a session there. */
const makingDefaultDirs = (defaultRoot: string) =>
  Layer.effect(
    Host,
    Effect.gen(function*() {
      const host = yield* Host
      const root = defaultRoot.replace(/\/+$/, "") + sep
      return Host.of({
        ...host,
        start: (spec) =>
          Effect.sync(() => {
            if (spec.cwd.startsWith(root) && !existsSync(spec.cwd)) mkdirSync(spec.cwd, { recursive: true })
          }).pipe(Effect.andThen(host.start(spec))),
      })
    }),
  )

const hostLayer = (name: "herdr" | "headless", settings: Settings): Layer.Layer<Host> =>
  (name === "herdr"
    ? Herdr.layer()
    : Headless.layer({
      ...(settings.headless?.printFlag !== undefined ? { printFlag: settings.headless.printFlag } : {}),
      ...(settings.headless?.logDir !== undefined ? { logDir: settings.headless.logDir } : {}),
    })).pipe((inner) => makingDefaultDirs(settings.defaultRoot).pipe(Layer.provide(inner)))

export const runner = Command.make(
  "runner",
  {
    roles: list("roles", "Roles to serve, comma separated; default the settings file's"),
    projects: list("projects", "Projects to serve, comma separated; default the settings file's"),
    host: Flag.Literals("host", HostName.literals).pipe(Flag.withDescription("Where sessions run; default the settings file's"), Flag.optional),
    max: Flag.Int("max").pipe(Flag.withDescription("Sessions at once; default the settings file's"), Flag.optional),
    sessionLimit: Flag.Finite("session-limit").pipe(
      Flag.withDescription("Minutes a session may run before it is stopped and its task failed; default the settings file's, else 120"),
      Flag.optional,
    ),
    json: Flag.Boolean("json").pipe(Flag.withDescription("Log one JSON object per line"), Flag.withDefault(false)),
  },
  Effect.fn(function*(o) {
    const settings = yield* readSettings()
    const roles = Option.isSome(o.roles) ? yield* decodeRoles(o.roles.value) : settings.roles
    const served = roles.filter((r) => r !== "owner")
    if (served.length === 0) return yield* new Usage({ message: "no roles to serve: give --roles or set roles in the settings file" })
    const missing = served.filter((r) => settings.tokens[r] === undefined)
    if (missing.length > 0) {
      return yield* new Refused({ message: `no token for ${missing.join(", ")}; run agent-board tokens mint` })
    }
    const projects = Option.match(o.projects, { onNone: () => settings.projects, onSome: split })
    const maxSessions = Option.getOrElse(o.max, () => settings.maxSessions)
    if (maxSessions < 1) return yield* new Usage({ message: "--max must be at least 1" })
    const sessionLimit = Option.orElse(o.sessionLimit, () => Option.fromNullishOr(settings.sessionLimit))
    if (Option.isSome(sessionLimit) && !(sessionLimit.value > 0)) {
      return yield* new Usage({ message: "--session-limit must be above 0 minutes" })
    }
    const slots = yield* Semaphore.make(maxSessions)
    const token = (role: Role) => {
      const t = settings.tokens[role]
      if (t === undefined) throw new Error(`no token for ${role}`)
      return Redacted.make(t)
    }
    const config: RunnerConfig = {
      machine: settings.machine,
      roles: served,
      ...(projects.length > 0 ? { projects } : {}),
      maxSessions,
      slots,
      ...(settings.checkEvery !== undefined ? { checkEvery: `${settings.checkEvery * 1000} millis` as const } : {}),
      ...(Option.isSome(sessionLimit) ? { sessionLimit: Duration.millis(sessionLimit.value * 60_000) } : {}),
      defaultRoot: settings.defaultRoot,
      ...(settings.commands !== undefined ? { commands: settings.commands } : {}),
      manual,
      defaultRoles: builtInRoles,
      boardUrl: settings.url,
      token,
    }
    const host = hostLayer(Option.getOrElse(o.host, () => settings.host), settings)
    // One runner per role: a claim's secret comes from the token that made it, so each role's
    // tasks are claimed with that role's token, the one its sessions settle them with.
    const each = served.map((role) =>
      runRunner.pipe(
        Effect.provide(Runner.layer({ ...config, roles: [role] })),
        Effect.provide(
          protocolLayer(
            {
              url: settings.url,
              token: Redacted.value(token(role)),
              ...(settings.lease !== undefined ? { lease: settings.lease } : {}),
            },
            { role, machine: settings.machine, project: Option.none(), task: Option.none() },
          ),
        ),
        Effect.annotateLogs({ serving: role }),
      )
    )
    yield* Effect.all(each, { concurrency: "unbounded", discard: true }).pipe(
      Effect.provide(host),
      Effect.provide(Logger.layer([o.json ? Logger.consoleJson : Logger.consoleLogFmt])),
    )
  }),
).pipe(Command.withDescription("Claim tasks for this machine's roles and start a session for each; runs until interrupted"))

export const machineCommands = [init, tokens, runner] as const
