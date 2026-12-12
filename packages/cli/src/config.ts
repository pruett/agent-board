/** Read-only config loader (`~/.config/agent-board/config.toml` + environment variables). */
import { existsSync, readFileSync } from "node:fs"
import { homedir, hostname, userInfo } from "node:os"
import { join } from "node:path"
import { Effect, Layer, Redacted, Schema } from "effect"
import { Board, Caller, type CallerInfo, type PlanRoutes, Role, type Routes, TaskId } from "@agent-board/protocol"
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
  routes: Schema.optionalKey(Schema.Record(Schema.String, RouteValue)),
  pipeline: Schema.optionalKey(Schema.Struct({ order: Schema.optionalKey(Schema.Array(Schema.String)) })),
})
interface ConfigFile extends Schema.Schema.Type<typeof ConfigFile> {}

export const expandHome = (p: string): string => (p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : p)

export const configPath = (env: Record<string, string | undefined> = process.env): string =>
  join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agent-board", "config.toml")

const expandEnvRef = (raw: string | undefined, env: Record<string, string | undefined>): string | undefined => {
  if (raw === undefined) return undefined
  const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(raw.trim())
  if (!m) return raw
  return env[m[1] ?? m[2]!] || undefined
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
  env: Record<string, string | undefined> = process.env,
): Effect.fn.Return<Connection, Refused> {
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
  return yield* new Refused({
    message: `not configured: set AGENT_BOARD_URL + AGENT_BOARD_TOKEN (or BOARD_URL + BOARD_TOKEN, or ${configPath(env)})`,
  })
})

export const loadCaller = Effect.fn("Cli.loadCaller")(function*(
  env: Record<string, string | undefined> = process.env,
): Effect.fn.Return<CallerInfo, Refused> {
  const cfg = yield* readConfigFile(env)
  const role = yield* Schema.decodeUnknownEffect(Role)(env.AGENT_BOARD_ROLE?.trim() || "owner").pipe(
    Effect.mapError((e) => new Refused({ message: `invalid AGENT_BOARD_ROLE: ${e.message.replace(/\n\s*/g, " ")}` })),
  )
  const machine = (env.AGENT_BOARD_MACHINE?.trim() || cfg.machine || hostname().split(".")[0]!.toLowerCase())
    .replace(/[^a-z0-9-]/g, "-")
    .slice(0, 40) || "machine"
  const project = env.AGENT_BOARD_PROJECT?.trim() || undefined
  const task = env.AGENT_BOARD_TASK?.trim() ? TaskId.make(env.AGENT_BOARD_TASK.trim()) : undefined
  return { role, machine, ...(project ? { project } : {}), ...(task ? { task } : {}) }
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

export const loadBoardSettings = Effect.fn("Cli.loadBoardSettings")(function*(
  env: Record<string, string | undefined> = process.env,
): Effect.fn.Return<BoardServerSettings, Refused> {
  const cfg = yield* readConfigFile(env)
  const b = cfg.board
  const url = env.BOARD_URL?.trim() || expandEnvRef(cfg.url, env) || "http://localhost:8788/api/board"
  const token = env.BOARD_TOKEN?.trim() || expandEnvRef(cfg.token, env)
  if (!token) return yield* new Refused({ message: "missing board token: set BOARD_TOKEN or top-level `token` in config.toml" })
  const user = userInfo().username
  const databaseUrl = env.DATABASE_URL?.trim() || expandEnvRef(b?.databaseUrl, env) || `postgres://${user}@localhost:5432/agent_board`
  const port = b?.port ?? (Number(new URL(url).port) || 8788)
  const host = b?.hostname ?? "127.0.0.1"
  const files = expandHome(b?.files ?? join(homedir(), ".local/state/agent-board/files"))
  const ownerHandle = b?.ownerHandle ?? user
  const ownerId = b?.ownerId ?? `token:user:${ownerHandle}`
  const agents = expandEnvRef(b?.tokens, env)
  return {
    url,
    port,
    hostname: host,
    databaseUrl: Redacted.make(databaseUrl),
    files,
    token: Redacted.make(token),
    ownerId,
    ownerHandle,
    ...(agents ? { agents: Redacted.make(agents) } : {}),
  }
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

export const loadGatewaySettings = Effect.fn("Cli.loadGatewaySettings")(function*(
  env: Record<string, string | undefined> = process.env,
): Effect.fn.Return<GatewayServerSettings, Refused> {
  const cfg = yield* readConfigFile(env)
  const g = cfg.gateway
  const b = cfg.board
  const boardUrl = expandEnvRef(g?.boardUrl, env) || env.BOARD_URL?.trim() || expandEnvRef(cfg.url, env) || "http://localhost:8788/api/board"
  const boardToken = env.GATEWAY_BOARD_TOKEN?.trim() || expandEnvRef(g?.boardToken, env)
  if (!boardToken) return yield* new Refused({ message: "missing gateway boardToken: set GATEWAY_BOARD_TOKEN or [gateway] boardToken" })
  const ownerBoardToken = env.GATEWAY_OWNER_BOARD_TOKEN?.trim() || expandEnvRef(g?.ownerBoardToken, env)
  const user = userInfo().username
  const databaseUrl = env.DATABASE_URL?.trim() || expandEnvRef(b?.databaseUrl, env) || `postgres://${user}@localhost:5432/agent_board`
  const routes = yield* loadRoutes(env)
  return {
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
  }
})
