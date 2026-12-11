/**
 * `gateway serve`: the public gateway for cloud bots, on this machine, in front of the private
 * board. Bots call POST /v1/<verb> with their bot token; the gateway checks it against the bot
 * token records in the board's Postgres (`[board] databaseUrl`) and calls the board with its own
 * agent token (`[gateway] boardToken`), never the owner's. See docs/gateway.md.
 */
import { Console, Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import { Refused } from "../errors.ts"
import { planRoutes } from "./approve.ts"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { expandHome, readBoardConfig, readWorkday, readGatewayConfig, readSettingsIfAny, settingsPath } from "../settings.ts"
import { phaseNames, skillLibrary } from "../skills.ts"

/** Refuse unless the owner runs it: an agent session never serves the gateway. */
const ownerOnly = (env: Readonly<Record<string, string | undefined>> = process.env): Effect.Effect<void, Refused> => {
  const role = env.AGENT_BOARD_ROLE
  return role === undefined || role === "" || role === "owner"
    ? Effect.void
    : Effect.fail(new Refused({ message: `gateway serve is the owner's; this session is the ${role}`, reason: "NotAllowed" }))
}

export const serve = Command.make(
  "serve",
  {
    port: Flag.Int("port").pipe(Flag.withDescription("Listen on this port instead of [gateway] port"), Flag.optional),
  },
  Effect.fn(function*(o) {
    yield* ownerOnly()
    const path = yield* settingsPath()
    const gateway = yield* readGatewayConfig()
    if (Option.isNone(gateway)) {
      return yield* new Refused({
        message: `${path} has no [gateway] table; add one with the gateway's own board token (see docs/gateway.md):\n[gateway]\nboardToken = "op://vault/item/field"`,
      })
    }
    const board = yield* readBoardConfig()
    if (Option.isNone(board)) {
      return yield* new Refused({
        message: `${path} has no [board] table: bot tokens live in the board's database, so serve the gateway on the board's machine`,
      })
    }
    const config = gateway.value
    const port = Option.getOrElse(o.port, () => config.port)
    // Loaded here: pg and the server are big, and only this command needs them.
    const { layerPostgresUrl } = yield* Effect.promise(() => import("@agent-board/bot-tokens/postgres"))
    const { makeGateway, serveGateway } = yield* Effect.promise(() => import("@agent-board/gateway"))
    // plan_show and plan_approve: this machine's [routes] and pipeline order, as `plan show` and `plan approve` read them here.
    const plan = yield* planRoutes
    // get_skill: the phases' skills, then a project's checkout here (<defaultRoot>/<project>), if any.
    const settings = yield* readSettingsIfAny(path)
    // ask's default: the owner's working day from [owner] workday here.
    const workday = yield* readWorkday(path)
    const configDir = dirname(path)
    const skills = skillLibrary({
      configDir,
      phases: phaseNames(configDir, plan.order),
      repoFor: (project) => {
        if (settings === undefined) return undefined
        const repo = join(expandHome(settings.defaultRoot), project)
        return existsSync(repo) ? repo : undefined
      },
    })
    yield* Effect.scoped(Effect.gen(function*() {
      const gw = makeGateway(
        {
          board: { url: config.boardUrl, token: config.boardToken, ownerToken: Option.getOrUndefined(config.ownerBoardToken) },
          limits: config.limits,
          skills,
          planRoutes: plan,
          workday,
        },
        layerPostgresUrl(board.value.databaseUrl),
      )
      const server = yield* serveGateway(gw, { hostname: config.hostname, port })
      yield* Console.log(`gateway: http://${server.hostname}:${server.port} (POST /v1/<verb>, MCP at /mcp, GET /healthz) → ${config.boardUrl}`)
      yield* Console.log(`gateway: ${config.limits.perMinute}/min per token, burst ${config.limits.burst}, posting ${config.limits.postingPerMinute}/min`)
      yield* Effect.never
    }))
  }),
).pipe(Command.withDescription(
  "Serve the gateway for cloud bots on this machine until stopped: POST /v1/<verb>, or the same verbs as MCP tools at /mcp, with a bot token, one JSON log line per call; settings in config.toml [gateway] (port, hostname, boardUrl, boardToken, ratePerMinute, rateBurst, postingPerMinute)",
))

export const gatewayCommand = Command.make("gateway").pipe(
  Command.withDescription("The public gateway for cloud bots: serve it in front of the private board"),
  Command.withSubcommands([serve]),
)
