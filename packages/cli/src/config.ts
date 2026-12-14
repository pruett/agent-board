/** Read-only config loader (`~/.config/agent-board/config.toml`, sibling `.env`, + environment variables). */
import { existsSync, readFileSync } from "node:fs"
import { homedir, hostname, userInfo } from "node:os"
import { dirname, join } from "node:path"
import { parseEnv } from "node:util"
import { Effect, Layer, Redacted, Schema } from "effect"
import { AgentName, Board, Caller, type CallerInfo, PhaseName, phaseRole, type PlanRoutes, Role, type Routes, TaskId } from "@agent-board/protocol"
import { Refused } from "./errors.ts"

const RouteValue = Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)])

const ConfigFile = Schema.Struct({
  url: Schema.optionalKey(Schema.String),
  token: Schema.optionalKey(Schema.String),
  machine: Schema.optionalKey(Schema.String),
  lease: Schema.optionalKey(Schema.Number),
  remote: Schema.optionalKey(
    Schema.Struct({
      url: Schema.optionalKey(Schema.String),
      token: Schema.optionalKey(Schema.String),
    }),
  ),
  board: Schema.optionalKey(
    Schema.Struct({
      databaseUrl: Schema.optionalKey(Schema.String),
      port: Schema.optionalKey(Schema.Number),
      hostname: Schema.optionalKey(Schema.String),
      files: Schema.optionalKey(Schema.String),
      ownerId: Schema.optionalKey(Schema.String),
      ownerHandle: Schema.optionalKey(Schema.String),
      tokens: Schema.optionalKey(Schema.String),
    }),
  ),
  gateway: Schema.optionalKey(
    Schema.Struct({
      boardUrl: Schema.optionalKey(Schema.String),
      boardToken: Schema.optionalKey(Schema.String),
      ownerBoardToken: Schema.optionalKey(Schema.String),
      port: Schema.optionalKey(Schema.Number),
      hostname: Schema.optionalKey(Schema.String),
      ratePerMinute: Schema.optionalKey(Schema.Number),
      rateBurst: Schema.optionalKey(Schema.Number),
      postingPerMinute: Schema.optionalKey(Schema.Number),
    }),
  ),
  inspector: Schema.optionalKey(
    Schema.Struct({
      port: Schema.optionalKey(Schema.Number),
      hostname: Schema.optionalKey(Schema.String),
    }),
  ),
  routes: Schema.optionalKey(Schema.Record(Schema.String, RouteValue)),
  pipeline: Schema.optionalKey(Schema.Struct({ order: Schema.optionalKey(Schema.Array(Schema.String)) })),
})
interface ConfigFile extends Schema.Schema.Type<typeof ConfigFile> {}

export const expandHome = (p: string): string => (p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : p)

export const configPath = (env: Record<string, string | undefined> = process.env): string =>
  join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agent-board", "config.toml")

export const envFilePath = (env: Record<string, string | undefined> = process.env): string =>
  join(dirname(configPath(env)), ".env")

/** Merge sibling `.env` beneath `env` so explicit environment variables always win. */
export const mergeEnvFile = (
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> => {
  const path = envFilePath(env)
  if (!existsSync(path)) return env
  try {
    const parsed = parseEnv(readFileSync(path, "utf8"))
    const merged: Record<string, string | undefined> = { ...env }
    for (const [k, v] of Object.entries(parsed)) {
      if (merged[k] === undefined && v !== undefined) merged[k] = v
    }
    return merged
  } catch {
    return env
  }
}

const ENV_REF = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/

const envRefName = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined
  const m = ENV_REF.exec(raw.trim())
  return m ? (m[1] ?? m[2]) : undefined
}

const isOpRef = (raw: string | undefined): boolean => raw !== undefined && raw.trim().startsWith("op://")

const expandEnvRef = (raw: string | undefined, env: Record<string, string | undefined>): string | undefined => {
  if (raw === undefined) return undefined
  const name = envRefName(raw)
  if (!name) return isOpRef(raw) ? undefined : raw
  return env[name]?.trim() || undefined
}

const displayPath = (p: string): string => {
  const home = homedir()
  return p === home ? "~" : p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p
}

const shellPath = (p: string): string => {
  const shown = displayPath(p)
  if (/^[~A-Za-z0-9._/@-]+$/.test(shown)) return shown
  const home = homedir()
  if (p.startsWith(`${home}/`)) return `"$HOME${p.slice(home.length).replace(/(["$`\\])/g, "\\$1")}"`
  return JSON.stringify(p)
}

interface MissingVar {
  readonly name: string
  readonly example: string
}

const formatBootstrapError = (
  heading: string,
  missing: ReadonlyArray<MissingVar>,
  env: Record<string, string | undefined>,
  opts: { readonly opRefs?: ReadonlyArray<string>; readonly footer?: string } = {},
): string => {
  const envFile = envFilePath(env)
  const cfgFile = configPath(env)
  const envShown = displayPath(envFile)
  const cfgShown = displayPath(cfgFile)
  const envExists = existsSync(envFile)
  const cfgExists = existsSync(cfgFile)

  const seen = new Set<string>()
  const unique = missing.filter((m) => (seen.has(m.name) ? false : (seen.add(m.name), true)))

  const lines: Array<string> = [heading]
  if (opts.opRefs && opts.opRefs.length > 0) {
    lines.push(
      `  ${cfgShown} contains op:// references (${opts.opRefs.join(", ")}), which agent-board no longer resolves directly.`,
    )
  }
  if (!envExists) {
    lines.push(`  ${envShown} was not found${cfgExists ? ` (referenced by ${cfgShown})` : ""}.`)
  } else {
    lines.push(`  ${envShown} exists, but does not define: ${unique.map((m) => m.name).join(", ")}.`)
  }
  lines.push("")
  if (!envExists) {
    lines.push(`Create ${envShown} with chmod 600 (or export these variables in your environment):`)
    lines.push("")
    lines.push(`  mkdir -p ${shellPath(dirname(envFile))} && umask 077 && cat > ${shellPath(envFile)} <<'EOF'`)
    for (const m of unique) lines.push(`  ${m.name}="${m.example}"`)
    lines.push("  EOF")
  } else {
    lines.push(`Add the missing variables to ${envShown} (or export them in your environment):`)
    lines.push("")
    for (const m of unique) lines.push(`  ${m.name}="${m.example}"`)
  }
  if (opts.footer) {
    lines.push("")
    lines.push(opts.footer)
  }
  return lines.join("\n")
}

export const readConfigFile = Effect.fn("Cli.readConfigFile")(function*(
  env: Record<string, string | undefined> = process.env,
): Effect.fn.Return<ConfigFile, Refused> {
  const path = configPath(env)
  if (!existsSync(path)) return {}
  const parsed = yield* Effect.try({
    try: () => Bun.TOML.parse(readFileSync(path, "utf8")),
    catch: (e) => new Refused({ message: `could not read ${path}: ${e instanceof Error ? e.message : String(e)}` }),
  })
  return yield* Schema.decodeUnknownEffect(ConfigFile)(parsed).pipe(
    Effect.mapError((e) => new Refused({ message: `invalid ${path}: ${e.message.replace(/\n\s*/g, " ")}` })),
  )
})

export interface DirectConnection {
  readonly mode: "direct"
  readonly url: string
  readonly token: Redacted.Redacted<string>
  readonly lease?: number | undefined
}

export interface RemoteConnection {
  readonly mode: "remote"
  readonly url: string
  readonly token: Redacted.Redacted<string>
}

export type Connection = DirectConnection | RemoteConnection

export const loadConnection = Effect.fn("Cli.loadConnection")(function*(
  rawEnv: Record<string, string | undefined> = process.env,
): Effect.fn.Return<Connection, Refused> {
  const env = mergeEnvFile(rawEnv)
  const cfg = yield* readConfigFile(env)
  const abUrl = env.AGENT_BOARD_URL?.trim()
  const abToken = env.AGENT_BOARD_TOKEN?.trim()
  if (abUrl && abToken) {
    return abToken.startsWith("abt_")
      ? { mode: "remote", url: abUrl.replace(/\/+$/, ""), token: Redacted.make(abToken) }
      : { mode: "direct", url: abUrl.replace(/\/+$/, ""), token: Redacted.make(abToken) }
  }
  const rUrl = expandEnvRef(cfg.remote?.url, env)
  const rToken = expandEnvRef(cfg.remote?.token, env)
  if (rUrl && rToken) {
    return { mode: "remote", url: rUrl.replace(/\/+$/, ""), token: Redacted.make(rToken) }
  }
  const url = env.BOARD_URL?.trim() || expandEnvRef(cfg.url, env)
  const token = env.BOARD_TOKEN?.trim() || expandEnvRef(cfg.token, env)
  if (url && token) {
    return { mode: "direct", url: url.replace(/\/+$/, ""), token: Redacted.make(token), ...(cfg.lease ? { lease: cfg.lease } : {}) }
  }
  const missing: Array<MissingVar> = []
  const opRefs: Array<string> = []
  if (!url) missing.push({ name: envRefName(cfg.url) ?? "BOARD_URL", example: "http://localhost:8788/api/board" })
  if (!token) {
    if (isOpRef(cfg.token)) opRefs.push("token")
    missing.push({ name: envRefName(cfg.token) ?? "BOARD_TOKEN", example: "..." })
  }
  return yield* new Refused({
    message: formatBootstrapError(
      `not configured (missing ${missing.map((m) => m.name).join(", ")})`,
      missing,
      env,
      {
        opRefs,
        footer: "(Or set AGENT_BOARD_URL + AGENT_BOARD_TOKEN for remote gateway mode.)",
      },
    ),
  })
})

export const loadCaller = Effect.fn("Cli.loadCaller")(function*(
  rawEnv: Record<string, string | undefined> = process.env,
): Effect.fn.Return<CallerInfo, Refused> {
  const env = mergeEnvFile(rawEnv)
  const cfg = yield* readConfigFile(env)
  const phaseRaw = env.AGENT_BOARD_PHASE?.trim()
  const phase = phaseRaw
    ? yield* Schema.decodeUnknownEffect(PhaseName)(phaseRaw).pipe(
        Effect.mapError((e) => new Refused({ message: `invalid AGENT_BOARD_PHASE: ${e.message.replace(/\n\s*/g, " ")}` })),
      )
    : undefined
  const agentRaw = env.AGENT_BOARD_AGENT?.trim()
  const agent = agentRaw
    ? yield* Schema.decodeUnknownEffect(AgentName)(agentRaw).pipe(
        Effect.mapError((e) => new Refused({ message: `invalid AGENT_BOARD_AGENT: ${e.message.replace(/\n\s*/g, " ")}` })),
      )
    : undefined
  const roleRaw = env.AGENT_BOARD_ROLE?.trim() || (phase ? phaseRole(phase) : "owner")
  const role = yield* Schema.decodeUnknownEffect(Role)(roleRaw).pipe(
    Effect.mapError((e) => new Refused({ message: `invalid AGENT_BOARD_ROLE: ${e.message.replace(/\n\s*/g, " ")}` })),
  )
  const machine = (env.AGENT_BOARD_MACHINE?.trim() || cfg.machine || hostname().split(".")[0]!.toLowerCase())
    .replace(/[^a-z0-9-]/g, "-")
    .slice(0, 40) || "machine"
  const project = env.AGENT_BOARD_PROJECT?.trim() || undefined
  const task = env.AGENT_BOARD_TASK?.trim() ? TaskId.make(env.AGENT_BOARD_TASK.trim()) : undefined
  return {
    role,
    machine,
    ...(project ? { project } : {}),
    ...(phase ? { phase } : {}),
    ...(agent ? { agent } : {}),
    ...(task ? { task } : {}),
  }
})

export const loadRoutes = Effect.fn("Cli.loadRoutes")(function*(
  env: Record<string, string | undefined> = process.env,
): Effect.fn.Return<PlanRoutes, Refused> {
  const cfg = yield* readConfigFile(env)
  const routes: Routes = cfg.routes ?? {}
  const order = cfg.pipeline?.order
  return { routes, ...(order && order.length > 0 ? { order } : {}) }
})

export const directLayer = (conn: DirectConnection, caller: CallerInfo): Layer.Layer<Board | Caller> =>
  Layer.merge(
    Board.layer({ url: conn.url, token: Redacted.value(conn.token), from: caller.role, ...(conn.lease ? { lease: conn.lease } : {}) }),
    Caller.layer(caller),
  )

export interface BoardServerSettings {
  readonly url: string
  readonly port: number
  readonly hostname: string
  readonly databaseUrl: Redacted.Redacted<string>
  readonly files: string
  readonly token: Redacted.Redacted<string>
  readonly ownerId: string
  readonly ownerHandle: string
  readonly agents?: Redacted.Redacted<string> | undefined
}

const inspectBoardSettings = (
  cfg: ConfigFile,
  env: Record<string, string | undefined>,
): {
  readonly settings?: BoardServerSettings
  readonly missing: Array<MissingVar>
  readonly opRefs: Array<string>
} => {
  const b = cfg.board
  const url = env.BOARD_URL?.trim() || expandEnvRef(cfg.url, env) || "http://localhost:8788/api/board"
  const token = env.BOARD_TOKEN?.trim() || expandEnvRef(cfg.token, env)
  const missing: Array<MissingVar> = []
  const opRefs: Array<string> = []
  if (!token) {
    if (isOpRef(cfg.token)) opRefs.push("token")
    missing.push({ name: envRefName(cfg.token) ?? "BOARD_TOKEN", example: "..." })
  }
  const dbRef = envRefName(b?.databaseUrl)
  const explicitDb = env.DATABASE_URL?.trim() || expandEnvRef(b?.databaseUrl, env)
  if (!explicitDb && (dbRef || isOpRef(b?.databaseUrl))) {
    if (isOpRef(b?.databaseUrl)) opRefs.push("board.databaseUrl")
    missing.push({ name: dbRef ?? "DATABASE_URL", example: "postgres://user:pass@host:5432/db" })
  }
  if (missing.length > 0 || !token) return { missing, opRefs }
  const user = userInfo().username
  const databaseUrl = explicitDb || `postgres://${user}@localhost:5432/agent_board`
  const port = b?.port ?? (Number(new URL(url).port) || 8788)
  const host = b?.hostname ?? "127.0.0.1"
  const files = expandHome(b?.files ?? join(homedir(), ".local/state/agent-board/files"))
  const ownerHandle = b?.ownerHandle ?? user
  const ownerId = b?.ownerId ?? `token:user:${ownerHandle}`
  const agents = expandEnvRef(b?.tokens, env)
  return {
    missing,
    opRefs,
    settings: {
      url,
      port,
      hostname: host,
      databaseUrl: Redacted.make(databaseUrl),
      files,
      token: Redacted.make(token),
      ownerId,
      ownerHandle,
      ...(agents ? { agents: Redacted.make(agents) } : {}),
    },
  }
}

export const loadBoardSettings = Effect.fn("Cli.loadBoardSettings")(function*(
  rawEnv: Record<string, string | undefined> = process.env,
): Effect.fn.Return<BoardServerSettings, Refused> {
  const env = mergeEnvFile(rawEnv)
  const cfg = yield* readConfigFile(env)
  const res = inspectBoardSettings(cfg, env)
  if (!res.settings) {
    return yield* new Refused({
      message: formatBootstrapError(
        `missing required secrets: ${res.missing.map((m) => m.name).join(", ")}`,
        res.missing,
        env,
        { opRefs: res.opRefs },
      ),
    })
  }
  return res.settings
})

export interface GatewayServerSettings {
  readonly boardUrl: string
  readonly boardToken: Redacted.Redacted<string>
  readonly ownerBoardToken?: Redacted.Redacted<string> | undefined
  readonly databaseUrl: Redacted.Redacted<string>
  readonly port: number
  readonly hostname: string
  readonly ratePerMinute?: number | undefined
  readonly rateBurst?: number | undefined
  readonly postingPerMinute?: number | undefined
  readonly routes: PlanRoutes
}

export interface InspectorServerSettings {
  readonly port: number
  readonly hostname: string
}

export const loadInspectorSettings = Effect.fn("Cli.loadInspectorSettings")(function*(
  rawEnv: Record<string, string | undefined> = process.env,
): Effect.fn.Return<InspectorServerSettings, Refused> {
  const env = mergeEnvFile(rawEnv)
  const cfg = yield* readConfigFile(env)
  return {
    port: cfg.inspector?.port ?? 8789,
    hostname: cfg.inspector?.hostname ?? "127.0.0.1",
  }
})

const inspectGatewaySettings = (
  cfg: ConfigFile,
  env: Record<string, string | undefined>,
): {
  readonly settings?: GatewayServerSettings
  readonly missing: Array<MissingVar>
  readonly opRefs: Array<string>
} => {
  const g = cfg.gateway
  const b = cfg.board
  const boardUrl = expandEnvRef(g?.boardUrl, env) || env.BOARD_URL?.trim() || expandEnvRef(cfg.url, env) || "http://localhost:8788/api/board"
  const boardToken = env.GATEWAY_BOARD_TOKEN?.trim() || expandEnvRef(g?.boardToken, env)
  const ownerBoardToken = env.GATEWAY_OWNER_BOARD_TOKEN?.trim() || expandEnvRef(g?.ownerBoardToken, env)
  const missing: Array<MissingVar> = []
  const opRefs: Array<string> = []
  if (!boardToken) {
    if (isOpRef(g?.boardToken)) opRefs.push("gateway.boardToken")
    missing.push({ name: envRefName(g?.boardToken) ?? "GATEWAY_BOARD_TOKEN", example: "..." })
  }
  const ownerRef = envRefName(g?.ownerBoardToken)
  if (!ownerBoardToken && (ownerRef || isOpRef(g?.ownerBoardToken))) {
    if (isOpRef(g?.ownerBoardToken)) opRefs.push("gateway.ownerBoardToken")
    missing.push({ name: ownerRef ?? "GATEWAY_OWNER_BOARD_TOKEN", example: "..." })
  }
  const dbRef = envRefName(b?.databaseUrl)
  const explicitDb = env.DATABASE_URL?.trim() || expandEnvRef(b?.databaseUrl, env)
  if (!explicitDb && (dbRef || isOpRef(b?.databaseUrl))) {
    if (isOpRef(b?.databaseUrl)) opRefs.push("board.databaseUrl")
    missing.push({ name: dbRef ?? "DATABASE_URL", example: "postgres://user:pass@host:5432/db" })
  }
  if (missing.length > 0 || !boardToken) return { missing, opRefs }
  const user = userInfo().username
  const databaseUrl = explicitDb || `postgres://${user}@localhost:5432/agent_board`
  const routes: PlanRoutes = {
    routes: cfg.routes ?? {},
    ...(cfg.pipeline?.order && cfg.pipeline.order.length > 0 ? { order: cfg.pipeline.order } : {}),
  }
  return {
    missing,
    opRefs,
    settings: {
      boardUrl,
      boardToken: Redacted.make(boardToken),
      ...(ownerBoardToken ? { ownerBoardToken: Redacted.make(ownerBoardToken) } : {}),
      databaseUrl: Redacted.make(databaseUrl),
      port: g?.port ?? 8790,
      hostname: g?.hostname ?? "127.0.0.1",
      ...(g?.ratePerMinute !== undefined ? { ratePerMinute: g.ratePerMinute } : {}),
      ...(g?.rateBurst !== undefined ? { rateBurst: g.rateBurst } : {}),
      ...(g?.postingPerMinute !== undefined ? { postingPerMinute: g.postingPerMinute } : {}),
      routes,
    },
  }
}

export const loadGatewaySettings = Effect.fn("Cli.loadGatewaySettings")(function*(
  rawEnv: Record<string, string | undefined> = process.env,
): Effect.fn.Return<GatewayServerSettings, Refused> {
  const env = mergeEnvFile(rawEnv)
  const cfg = yield* readConfigFile(env)
  const res = inspectGatewaySettings(cfg, env)
  if (!res.settings) {
    return yield* new Refused({
      message: formatBootstrapError(
        `missing required secrets: ${res.missing.map((m) => m.name).join(", ")}`,
        res.missing,
        env,
        { opRefs: res.opRefs },
      ),
    })
  }
  return res.settings
})

export interface StartSettings {
  readonly board: BoardServerSettings
  readonly inspector?: InspectorServerSettings | undefined
  readonly gateway?: GatewayServerSettings | undefined
}

export const loadStartSettings = Effect.fn("Cli.loadStartSettings")(function*(
  opts: { readonly noInspector?: boolean; readonly noGateway?: boolean } = {},
  rawEnv: Record<string, string | undefined> = process.env,
): Effect.fn.Return<StartSettings, Refused> {
  const env = mergeEnvFile(rawEnv)
  const cfg = yield* readConfigFile(env)
  const boardRes = inspectBoardSettings(cfg, env)
  const gwRes = opts.noGateway ? undefined : inspectGatewaySettings(cfg, env)
  const missing = [...boardRes.missing, ...(gwRes?.missing ?? [])]
  const opRefs = [...boardRes.opRefs, ...(gwRes?.opRefs ?? [])]
  if (!boardRes.settings || (gwRes && !gwRes.settings)) {
    const seen = new Set<string>()
    const names = missing.map((m) => m.name).filter((n) => (seen.has(n) ? false : (seen.add(n), true)))
    return yield* new Refused({
      message: formatBootstrapError(
        `missing required secrets: ${names.join(", ")}`,
        missing,
        env,
        {
          opRefs,
          ...(gwRes && gwRes.missing.length > 0 ? { footer: "(Pass --no-gateway to start without gateway tokens.)" } : {}),
        },
      ),
    })
  }
  const inspector: InspectorServerSettings | undefined = opts.noInspector
    ? undefined
    : { port: cfg.inspector?.port ?? 8789, hostname: cfg.inspector?.hostname ?? "127.0.0.1" }
  return {
    board: boardRes.settings,
    ...(inspector ? { inspector } : {}),
    ...(gwRes?.settings ? { gateway: gwRes.settings } : {}),
  }
})
