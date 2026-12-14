/** Self-hosting & auth commands: `board serve|backup|mint`, `gateway serve`, `token new|list|rotate|revoke`. */
import { randomBytes } from "node:crypto"
import { mkdirSync, readdirSync, rmSync } from "node:fs"
import { hostname } from "node:os"
import { join } from "node:path"
import { Console, Effect, Option, Redacted, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { expandHome, loadBoardSettings, loadGatewaySettings, loadStartSettings } from "../config.ts"
import { Refused } from "../errors.ts"
import { jsonFlag, printJson, projectFlag } from "../io.ts"

const pgDumpTarget = (rawUrl: string): { readonly url: string; readonly password?: string } => {
  const u = new URL(rawUrl)
  const password = u.password ? decodeURIComponent(u.password) : undefined
  if (u.password) u.password = ""
  return { url: u.toString().replace(/:@/, "@"), ...(password ? { password } : {}) }
}

const boardServe = Command.make(
  "serve",
  { quiet: Flag.Boolean("quiet").pipe(Flag.withDescription("Log errors only"), Flag.withDefault(false)) },
  Effect.fn(function*({ quiet }) {
    const cfg = yield* loadBoardSettings()
    const { describeServing, serveBoard } = yield* Effect.promise(() => import("@agent-board/server"))
    yield* Effect.scoped(
      Effect.gen(function*() {
        const serving = yield* serveBoard({
          url: cfg.url,
          port: cfg.port,
          hostname: cfg.hostname,
          databaseUrl: cfg.databaseUrl,
          files: cfg.files,
          quiet,
          auth: { token: cfg.token, ownerId: cfg.ownerId, ownerHandle: cfg.ownerHandle, ...(cfg.agents ? { agents: cfg.agents } : {}) },
        }).pipe(Effect.mapError((e) => new Refused({ message: e.message })))
        for (const line of describeServing(serving)) yield* Console.log(line)
        yield* Effect.never
      }),
    )
  }),
).pipe(Command.withDescription("Serve Vercel Board on Postgres"))

const boardBackup = Command.make(
  "backup",
  {
    dir: Flag.String("dir").pipe(Flag.withDescription("Backup directory"), Flag.withDefault("~/.local/state/agent-board/backups")),
    keep: Flag.Int("keep").pipe(Flag.withDescription("Backups to keep"), Flag.withDefault(14)),
  },
  Effect.fn(function*({ dir, keep }) {
    const cfg = yield* loadBoardSettings()
    const pgDump = Bun.which("pg_dump")
    if (!pgDump) return yield* new Refused({ message: "pg_dump not found on PATH" })
    const outDir = expandHome(dir)
    mkdirSync(outDir, { recursive: true, mode: 0o700 })
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    const file = join(outDir, `agent-board-${stamp}.dump`)
    const target = pgDumpTarget(Redacted.value(cfg.databaseUrl))
    const proc = yield* Effect.tryPromise({
      try: async () => {
        const p = Bun.spawn([pgDump, "-Fc", "-f", file, target.url], {
          env: { ...process.env, ...(target.password ? { PGPASSWORD: target.password } : {}) },
          stderr: "pipe",
        })
        const code = await p.exited
        const stderr = await new Response(p.stderr).text()
        return { code, stderr }
      },
      catch: (e) => new Refused({ message: `pg_dump failed: ${String(e)}` }),
    })
    if (proc.code !== 0) return yield* new Refused({ message: `pg_dump exited ${proc.code}: ${proc.stderr.trim()}` })
    const dumps = readdirSync(outDir).filter((f) => f.startsWith("agent-board-") && f.endsWith(".dump")).sort().reverse()
    for (const stale of dumps.slice(Math.max(1, keep))) rmSync(join(outDir, stale), { force: true })
    yield* Console.log(`Backup written: ${file}`)
  }),
).pipe(Command.withDescription("Dump the board's Postgres database via pg_dump"))

const boardMint = Command.make(
  "mint",
  {
    name: Argument.String("name"),
    can: Flag.String("can").pipe(Flag.withDescription("JSON channel grant map"), Flag.optional),
    json: jsonFlag,
  },
  Effect.fn(function*({ name, can, json }) {
    const { agentScope, DEFAULT_AGENT_CAN, sha256Hex } = yield* Effect.promise(() => import("@agent-board/server"))
    const parsedCan = Option.isSome(can)
      ? yield* Effect.try({ try: () => JSON.parse(can.value) as unknown, catch: () => new Refused({ message: "--can must be valid JSON" }) })
      : DEFAULT_AGENT_CAN
    const checked = agentScope(parsedCan)
    if (Result.isFailure(checked)) return yield* new Refused({ message: checked.failure })
    const plaintext = randomBytes(32).toString("base64url")
    const hash = sha256Hex(plaintext)
    const entry = { [hash]: { id: `token:agent:${name}`, handle: name, can: parsedCan } }
    if (json) return yield* printJson({ name, token: plaintext, hash, entry })
    yield* Console.log(`Token (save once): ${plaintext}`)
    yield* Console.log(`Add to [board] tokens JSON: ${JSON.stringify(entry)}`)
  }),
).pipe(Command.withDescription("Mint a scoped board agent token and print its config entry"))

export const boardCmd = Command.make("board").pipe(
  Command.withDescription("Self-host and maintain Vercel Board"),
  Command.withSubcommands([boardServe, boardBackup, boardMint]),
)

const gatewayServe = Command.make("serve", {}, Effect.fn(function*() {
  const cfg = yield* loadGatewaySettings()
  const [{ postgresBotTokensUrlLayer }, { serveGateway }] = yield* Effect.promise(() =>
    Promise.all([import("@agent-board/server"), import("@agent-board/gateway")]),
  )
  yield* Effect.scoped(
    Effect.gen(function*() {
      const { listening } = yield* serveGateway({
        boardUrl: cfg.boardUrl,
        boardToken: cfg.boardToken,
        ...(cfg.ownerBoardToken ? { ownerBoardToken: cfg.ownerBoardToken } : {}),
        routes: cfg.routes,
        port: cfg.port,
        hostname: cfg.hostname,
        ...(cfg.ratePerMinute ? { ratePerMinute: cfg.ratePerMinute } : {}),
        ...(cfg.rateBurst ? { rateBurst: cfg.rateBurst } : {}),
        ...(cfg.postingPerMinute ? { postingPerMinute: cfg.postingPerMinute } : {}),
      }).pipe(Effect.provide(postgresBotTokensUrlLayer(cfg.databaseUrl)), Effect.mapError((e) => new Refused({ message: e.message })))
      yield* Console.log(`gateway listening on http://${listening} (board: ${cfg.boardUrl})`)
      yield* Effect.never
    }),
  )
})).pipe(Command.withDescription("Serve the cloud-bot HTTP + MCP gateway"))

export const gatewayCmd = Command.make("gateway").pipe(
  Command.withDescription("Run the cloud-bot gateway"),
  Command.withSubcommands([gatewayServe]),
)

const withBotStore = Effect.fnUntraced(function*<A, E>(
  fn: (mod: typeof import("@agent-board/server")) => Effect.Effect<A, E, import("@agent-board/server").BotTokenStore>,
): Effect.fn.Return<A, Refused> {
  const cfg = yield* loadBoardSettings()
  const mod = yield* Effect.promise(() => import("@agent-board/server"))
  return yield* Effect.scoped(
    fn(mod).pipe(
      Effect.provide(mod.postgresBotTokensUrlLayer(cfg.databaseUrl)),
      Effect.mapError((e) => new Refused({ message: e instanceof Error ? e.message : String(e) })),
    ),
  )
})

const tokenNew = Command.make(
  "new",
  {
    role: Flag.String("role").pipe(Flag.withDescription("Bot role (builder, verifier, reviewer, owner)")),
    project: projectFlag,
    phase: Flag.String("phase").pipe(Flag.withDescription("Restrict token to one SDLC phase (e.g. build, verify, review)"), Flag.optional),
    agent: Flag.String("agent").pipe(Flag.withDescription("Restrict token to one routed agent name (e.g. devin-cloud, codex)"), Flag.optional),
    machine: Flag.String("machine").pipe(Flag.withDescription("Machine/bot name"), Flag.optional),
    label: Flag.String("label").pipe(Flag.withDescription("Display label"), Flag.optional),
    json: jsonFlag,
  },
  Effect.fn(function*({ role, project, phase, agent, machine, label, json }) {
    const m = Option.getOrElse(machine, () => hostname().split(".")[0]!.toLowerCase().replace(/[^a-z0-9-]/g, "-") || "bot")
    const issued = yield* withBotStore((s) =>
      s.issueBotToken({
        role,
        machine: m,
        ...(Option.isSome(project) ? { project: project.value } : {}),
        ...(Option.isSome(phase) ? { phase: phase.value } : {}),
        ...(Option.isSome(agent) ? { agent: agent.value } : {}),
        ...(Option.isSome(label) ? { label: label.value } : {}),
      }),
    )
    if (json) return yield* printJson({ ...issued.token, token: Redacted.value(issued.plaintext) })
    yield* Console.log(`Issued ${issued.token.id} (${issued.token.label})`)
    yield* Console.log(`Token (save once): ${Redacted.value(issued.plaintext)}`)
  }),
).pipe(Command.withDescription("Issue a new gateway bot token"))

const tokenList = Command.make("list", { json: jsonFlag }, Effect.fn(function*({ json }) {
  const rows = yield* withBotStore((s) => s.listBotTokens())
  if (json) return yield* printJson(rows)
  if (rows.length === 0) return yield* Console.log("No bot tokens.")
  for (const r of rows) {
    const scope = [r.role, r.project, r.phase, r.agent ? `@${r.agent}` : undefined].filter(Boolean).join("/")
    yield* Console.log(`${r.id}  ${scope}  ${r.machine}  ${r.revoked ? "[revoked]" : "[active]"}  ${r.label}`)
  }
})).pipe(Command.withDescription("List gateway bot tokens"))

const tokenRotate = Command.make("rotate", { id: Argument.String("id"), json: jsonFlag }, Effect.fn(function*({ id, json }) {
  const issued = yield* withBotStore((s) => s.rotateBotToken(id))
  if (json) return yield* printJson({ ...issued.token, token: Redacted.value(issued.plaintext) })
  yield* Console.log(`Rotated ${issued.token.id}`)
  yield* Console.log(`New token (save once): ${Redacted.value(issued.plaintext)}`)
})).pipe(Command.withDescription("Rotate a gateway bot token"))

const tokenRevoke = Command.make("revoke", { id: Argument.String("id"), json: jsonFlag }, Effect.fn(function*({ id, json }) {
  const revoked = yield* withBotStore((s) => s.revokeBotToken(id))
  if (json) return yield* printJson(revoked)
  yield* Console.log(`Revoked ${revoked.id}`)
})).pipe(Command.withDescription("Revoke a gateway bot token"))

export const tokenCmd = Command.make("token").pipe(
  Command.withDescription("Manage gateway bot tokens"),
  Command.withSubcommands([tokenNew, tokenList, tokenRotate, tokenRevoke]),
)

const startCmd = Command.make(
  "start",
  {
    quiet: Flag.Boolean("quiet").pipe(Flag.withDescription("Log errors only for board requests"), Flag.withDefault(false)),
    noInspector: Flag.Boolean("no-inspector").pipe(Flag.withDescription("Skip starting the VB Inspector UI"), Flag.withDefault(false)),
    noGateway: Flag.Boolean("no-gateway").pipe(Flag.withDescription("Skip starting the cloud-bot gateway"), Flag.withDefault(false)),
  },
  Effect.fn(function*({ quiet, noInspector, noGateway }) {
    const { board: boardCfg, inspector: inspCfg, gateway: gwCfg } = yield* loadStartSettings({ noInspector, noGateway })
    const [serverMod, gwMod] = yield* Effect.promise(() =>
      Promise.all([import("@agent-board/server"), gwCfg ? import("@agent-board/gateway") : Promise.resolve(undefined)]),
    )
    yield* Effect.scoped(
      Effect.gen(function*() {
        const serving = yield* serverMod.serveBoard({
          url: boardCfg.url,
          port: boardCfg.port,
          hostname: boardCfg.hostname,
          databaseUrl: boardCfg.databaseUrl,
          files: boardCfg.files,
          quiet,
          auth: {
            token: boardCfg.token,
            ownerId: boardCfg.ownerId,
            ownerHandle: boardCfg.ownerHandle,
            ...(boardCfg.agents ? { agents: boardCfg.agents } : {}),
          },
        }).pipe(Effect.mapError((e) => new Refused({ message: e.message })))
        for (const line of serverMod.describeServing(serving)) yield* Console.log(line)

        if (inspCfg) {
          const insp = yield* serverMod.serveInspector({
            boardUrl: boardCfg.url,
            token: boardCfg.token,
            port: inspCfg.port,
            hostname: inspCfg.hostname,
          }).pipe(Effect.mapError((e) => new Refused({ message: e.message })))
          yield* Console.log(`inspector: ${insp.url}`)
        }

        if (gwCfg && gwMod) {
          const { listening } = yield* gwMod.serveGateway({
            boardUrl: gwCfg.boardUrl,
            boardToken: gwCfg.boardToken,
            ...(gwCfg.ownerBoardToken ? { ownerBoardToken: gwCfg.ownerBoardToken } : {}),
            routes: gwCfg.routes,
            port: gwCfg.port,
            hostname: gwCfg.hostname,
            ...(gwCfg.ratePerMinute ? { ratePerMinute: gwCfg.ratePerMinute } : {}),
            ...(gwCfg.rateBurst ? { rateBurst: gwCfg.rateBurst } : {}),
            ...(gwCfg.postingPerMinute ? { postingPerMinute: gwCfg.postingPerMinute } : {}),
          }).pipe(
            Effect.provide(serverMod.postgresBotTokensUrlLayer(gwCfg.databaseUrl)),
            Effect.mapError((e) => new Refused({ message: e.message })),
          )
          yield* Console.log(`gateway: http://${listening} (board: ${gwCfg.boardUrl})`)
        }

        yield* Effect.never
      }),
    )
  }),
).pipe(Command.withDescription("Start Agent Board (board server, VB Inspector UI, and cloud-bot gateway)"))

export const adminCommands = [startCmd, boardCmd, gatewayCmd, tokenCmd] as const
