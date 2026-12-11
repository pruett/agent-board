/**
 * The gateway server: the HTTP API from api.ts, on one HttpRouter, as a fetch handler. Each call:
 * the bearer token is resolved to its bot (401 when unknown or revoked), the bot's token buckets are
 * charged (429 when empty), and the verb runs through the protocol's services as the bot, over the
 * private board with the gateway's own board token. One JSON log line per call: time, token id (never
 * the token), role, verb, task, status, ms, and the error's tag; never what the bot sent.
 *
 * Only `/v1/<verb>`, `/mcp` (the same verbs as MCP tools, mcp.ts) and `/healthz` are served: nothing
 * passes through to the board, so its routes and inspector stay private.
 */
import { Cause, Duration, Effect, Layer, Option, Redacted } from "effect"
import { FetchHttpClient, HttpClient, HttpRouter, HttpServer, HttpServerRequest } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import * as RateLimiter from "effect/persistence/RateLimiter"
import {
  ApprovalLive,
  Board,
  type BoardError,
  Caller,
  ClaimsLive,
  EntriesLive,
  ReadLive,
  type PlanRoutes,
  TalkLive,
  Workday,
  type WorkdayHours,
  type TaskId,
} from "@agent-board/protocol"
import { BotTokenStore, isServedRole, type ResolvedBot, resolve, unservedReason } from "@agent-board/bot-tokens"
import { BadInputsLive, BotAuth, GatewayApi } from "./api.ts"
import { Conflict, RateLimited, Refused, Unauthorized, Unavailable, type VerbError } from "./errors.ts"
import { type McpDeps, mcpLayer, mcpPath, type McpRecord } from "./mcp.ts"
import { noSkills, type Protocol, scopeWords, Session, type SkillLibrary, verbList, type VerbName, verbs } from "./verbs.ts"

/**
 * Calls a token may make: a bucket of `burst` refilled at `perMinute`; posting verbs also draw on a
 * bucket of `postingPerMinute`. Failed sign-ins (401) from one client address draw on a bucket of
 * `failedAuthBurst` refilled at `failedAuthPerMinute`; while it is empty, that address gets 429
 * before its token is looked up.
 */
export interface RateLimits {
  readonly perMinute: number
  readonly burst: number
  readonly postingPerMinute: number
  readonly failedAuthPerMinute: number
  readonly failedAuthBurst: number
}

export const defaultLimits: RateLimits = { perMinute: 60, burst: 20, postingPerMinute: 10, failedAuthPerMinute: 10, failedAuthBurst: 10 }

/** The most client addresses the failed sign-in buckets remember; the least recent goes first. */
const MAX_ADDRESSES = 10_000

/**
 * Token buckets by key, in memory: cheap enough to check before the token lookup. `wait` is how many
 * seconds until the key may try again (none while it has a token left); `spend` takes one.
 */
export const makeBuckets = (burst: number, perMinute: number, nowMs: () => number) => {
  const buckets = new Map<string, { tokens: number; at: number }>()
  const level = (key: string): number => {
    const b = buckets.get(key)
    return b === undefined ? burst : Math.min(burst, b.tokens + ((nowMs() - b.at) * perMinute) / 60_000)
  }
  return {
    wait: (key: string): number | undefined => {
      const l = level(key)
      return l >= 1 ? undefined : Math.max(1, Math.ceil(((1 - l) * 60) / perMinute))
    },
    spend: (key: string): void => {
      const l = level(key)
      buckets.delete(key)
      if (buckets.size >= MAX_ADDRESSES) buckets.delete(buckets.keys().next().value!)
      buckets.set(key, { tokens: Math.max(0, l - 1), at: nowMs() })
    },
  }
}

const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"])

/**
 * Who a request comes from, for the failed sign-in buckets: the peer's address, or, when the peer is
 * this machine (a Cloudflare Tunnel's cloudflared), the client address the tunnel puts in
 * CF-Connecting-IP. A header from anywhere else is not trusted.
 */
export const clientAddress = (request: Request, peer: string | undefined): string => {
  if (peer === undefined || loopback.has(peer)) return request.headers.get("cf-connecting-ip")?.trim() || (peer ?? "unknown")
  return peer
}

/** The largest request body the gateway reads. Every text field is capped well below it. */
export const MAX_BODY = 64 * 1024

export interface GatewayOptions {
  /**
   * The private board, and the gateway's own agent token for it (never the owner's), which can't
   * reach main. `ownerToken`: a second agent token, used only for an owner token's calls, that may
   * post in main (a request) and write the org rules doc; without it owner tokens are refused.
   */
  readonly board: {
    readonly url: string
    readonly token: Redacted.Redacted<string>
    readonly ownerToken?: Redacted.Redacted<string> | undefined
    readonly lease?: number
  }
  /** Where `get_skill` finds skills; none when absent. */
  readonly skills?: SkillLibrary
  /**
   * The routes and the pipeline's order that `plan_show` and `plan_approve` plan with (the CLI's
   * `gateway serve` reads them from this machine's config). Without one, both are refused.
   */
  readonly planRoutes?: PlanRoutes
  /** The owner's working day, for a question's default (`ask`'s default); 09:00-18:00 local when absent. */
  readonly workday?: WorkdayHours
  readonly limits?: Partial<RateLimits>
  /** Where a log line goes; stdout by default. */
  readonly log?: (line: string) => void
  readonly now?: () => Date
}

/** What one call's log line says, filled in as the call goes. */
type CallRecord = McpRecord

/** Each request's record, by the web Request it came as. */
const records = new WeakMap<object, CallRecord>()

const recordOf = (request: HttpServerRequest.HttpServerRequest): CallRecord => {
  const found = records.get(request.source)
  if (found !== undefined) return found
  const made: CallRecord = {}
  records.set(request.source, made)
  return made
}

/**
 * A protocol failure as the verb error a bot sees. The board answers 404 (or 403) for what the
 * gateway's own token can't reach, main above all, so those are the token's scope, said without the
 * board's message, which names internal message ids.
 */
export const toVerbError = (e: { readonly _tag: string }, bot?: ResolvedBot): VerbError => {
  switch (e._tag) {
    case "Refused":
    case "Conflict":
    case "RateLimited":
    case "Unavailable":
      return e as VerbError
    case "NotAllowed":
    case "NoCurrentTask":
      return new Refused({ reason: e._tag, message: (e as unknown as { reason: string }).reason })
    case "BoardError": {
      const b = e as BoardError
      if (b.status === 404 || b.code === "not_found" || b.status === 403) {
        const scope = bot === undefined ? "this token's project" : scopeWords(bot)
        return new Refused({
          reason: "OutOfScope",
          message: `this call reaches outside ${scope}, which this token works in (main is never served), or names something that isn't there`,
        })
      }
      if (b.status === 401) return new Unavailable({ message: "the board refused the gateway's own token" })
      if (b.code !== undefined || (b.status !== undefined && b.status < 500)) {
        return new Conflict({ ...(b.code === undefined ? {} : { code: b.code }), message: b.reason })
      }
      return new Unavailable({ message: `the board failed: ${b.reason}` })
    }
    default:
      return new Unavailable({ message: `the gateway failed (${e._tag})` })
  }
}

/** The protocol's services for one call, as the bot, with `task` as its current task. */
const protocolFor = (options: GatewayOptions, bot: ResolvedBot, task: TaskId | undefined, client: HttpClient.HttpClient) =>
  Layer.mergeAll(TalkLive, ReadLive, EntriesLive, ClaimsLive({ wait: 0 }), ApprovalLive.pipe(Layer.provideMerge(EntriesLive))).pipe(
    Layer.provideMerge(Layer.merge(
      Board.layer({
        url: options.board.url,
        // An owner token's calls go with the owner board token; admit refuses one when there is none.
        token: Redacted.value(bot.caller.role === "owner" && options.board.ownerToken !== undefined ? options.board.ownerToken : options.board.token),
        from: bot.caller.role,
        ...(options.board.lease === undefined ? {} : { lease: options.board.lease }),
      }),
      Caller.layer({ ...bot.caller, task: Option.fromNullishOr(task) }),
    )),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
  ) as Layer.Layer<Protocol>

/** Signs a bearer token in: the Session for the call, or Unauthorized; the token id goes in the call's record. */
const signInWith = (options: GatewayOptions, store: BotTokenStore["Service"], client: HttpClient.HttpClient): McpDeps["signIn"] =>
  (credential, record) =>
    Effect.gen(function*() {
      const bot = yield* resolve(credential).pipe(
        Effect.provideService(BotTokenStore, store),
        Effect.catchTags({
          BotTokenRefused: (e) => {
            if (e.tokenId !== undefined) record.token = e.tokenId
            return Effect.fail(new Unauthorized({ message: e.message }))
          },
          BotTokenStoreError: (e) => Effect.die(e),
        }),
      )
      record.token = bot.tokenId
      record.role = bot.caller.role
      return Session.of({
        bot,
        as: (effect, task) =>
          effect.pipe(
            Effect.provide(protocolFor(options, bot, task, client)),
            options.workday === undefined ? (e) => e : Effect.provideService(Workday, options.workday),
            Effect.mapError((e) => toVerbError(e as { readonly _tag: string }, bot)),
          ),
        note: (task) => Effect.sync(() => void (record.task = task)),
        skills: options.skills ?? noSkills,
        planRoutes: options.planRoutes,
        noteSkill: (skill) => Effect.sync(() => void (record.skill = skill)),
      })
    })

/** Bot-token auth: the Session for the call, or 401. */
const BotAuthLive = (options: GatewayOptions) =>
  Layer.effect(
    BotAuth,
    Effect.gen(function*() {
      const signIn = signInWith(options, yield* BotTokenStore, yield* HttpClient.HttpClient)
      return BotAuth.of({
        bearer: (httpEffect, { credential }) =>
          Effect.gen(function*() {
            const session = yield* signIn(credential, recordOf(yield* HttpServerRequest.HttpServerRequest))
            return yield* Effect.provideService(httpEffect, Session, session)
          }),
      })
    }),
  )

/**
 * Why the gateway refuses this token before any verb: an orchestrator's (an older record; its work in
 * main stays local), or an owner's when the gateway has no owner board token.
 */
const admitWith = (options: GatewayOptions): McpDeps["admit"] => ({ bot }) => {
  if (!isServedRole(bot.caller.role)) {
    return new Refused({
      reason: "NotAllowed",
      message: `${unservedReason(bot.caller.role) ?? `the gateway doesn't serve the ${bot.caller.role}`}; revoke ${bot.tokenId}`,
    })
  }
  if (bot.caller.role === "owner" && options.board.ownerToken === undefined) {
    return new Refused({
      reason: "NotAllowed",
      message: "this gateway takes no owner tokens: its [gateway] ownerBoardToken is not set (docs/gateway.md)",
    })
  }
  return undefined
}

/** Owner tokens call only the verbs marked for them; bot tokens never call the owner's. */
const whoRefusal = (name: VerbName, role: string): Refused | undefined => {
  const who = verbs[name].who ?? "bots"
  if (who === "owner" && role !== "owner") {
    return new Refused({ reason: "NotAllowed", message: `${name} is the owner's: only an owner token may call it` })
  }
  if (who === "bots" && role === "owner") {
    const mine = verbList.filter((v) => v.who === "owner" || v.who === "any").map((v) => v.name)
    return new Refused({ reason: "NotAllowed", message: `${name} is a bot's verb; an owner token calls ${mine.join(", ")}` })
  }
  return undefined
}

/**
 * Runs one verb for both front ends (HTTP and MCP): refuse a role the gateway doesn't serve, charge
 * the token's buckets, then run the verb from the table. `chargeCall` takes one from the token's call
 * bucket for MCP requests that aren't verbs (initialize, tools/list).
 */
const verbRunner = (options: GatewayOptions) =>
  Effect.gen(function*() {
    const limiter = yield* RateLimiter.RateLimiter
    const limits = { ...defaultLimits, ...options.limits }
    const admit = admitWith(options)
    const charge = (key: string, limit: number, window: Duration.Duration) =>
      limiter.consume({ algorithm: "token-bucket", onExceeded: "fail", key, limit, window }).pipe(
        Effect.asVoid,
        Effect.catchTag("RateLimiterError", (e) =>
          e.reason._tag === "RateLimitExceeded"
            ? Effect.fail(
              new RateLimited({
                retryAfterSeconds: Math.max(1, Math.ceil(Duration.toMillis(e.reason.retryAfter) / 1000)),
                message: `too many calls from this token; try again in ${Math.max(1, Math.ceil(Duration.toMillis(e.reason.retryAfter) / 1000))}s`,
              }),
            )
            : Effect.die(e)),
      )
    // A bucket of `burst` calls refills at `perMinute`: one call every 60/perMinute s.
    const window = Duration.millis(Math.round((limits.burst * 60_000) / limits.perMinute))
    const chargeCall: McpDeps["chargeCall"] = ({ bot }) => charge(`calls:${bot.tokenId}`, limits.burst, window)
    const run: McpDeps["runVerb"] = (name, input) =>
      Effect.gen(function*() {
        const v = verbs[name]
        const session = yield* Session
        const refused = admit(session) ?? whoRefusal(name, session.bot.caller.role)
        if (refused !== undefined) return yield* refused
        yield* chargeCall(session)
        if (v.posting) yield* charge(`posts:${session.bot.tokenId}`, limits.postingPerMinute, Duration.minutes(1))
        return yield* (v.handler as (input: unknown) => Effect.Effect<unknown, VerbError, Session>)(input)
      })
    return { run, chargeCall }
  })

/** The verbs' HTTP handlers, one per table entry. */
const VerbsLive = (options: GatewayOptions) =>
  HttpApiBuilder.group(
    GatewayApi,
    "verbs",
    Effect.fn(function*(handlers) {
      const { run } = yield* verbRunner(options)
      // The table holds each verb's types; the group's handlers are made from it, one per verb.
      const all = Object.fromEntries(verbList.map((v) => [
        v.name,
        ({ payload }: { readonly payload: unknown }) => run(v.name as VerbName, payload),
      ]))
      return handlers.handleAll(all as Parameters<typeof handlers.handleAll>[0])
    }),
  )

/**
 * A defect's detail, logged under a new id (the bot is told only the id): never the bot's arguments,
 * and never a token, the gateway's board token included.
 */
const incidentLogger = (options: GatewayOptions, write: (line: string) => void, now: () => Date): McpDeps["incident"] =>
  (record, defect) => {
    const id = `inc_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`
    record.incident = id
    const board = Redacted.value(options.board.token)
    const detail = Cause.pretty(Cause.die(defect)).replaceAll(board, "<board token>").replace(/Bearer\s+\S+/gi, "Bearer <token>")
    write(JSON.stringify({
      time: now().toISOString(),
      incident: id,
      token: record.token ?? null,
      role: record.role ?? null,
      verb: record.verb ?? null,
      task: record.task ?? null,
      defect: detail,
    }))
    return id
  }

/** The MCP endpoint, over the same sign-in and verb runner. */
const McpLive = (options: GatewayOptions, write: (line: string) => void, now: () => Date) =>
  Layer.unwrap(Effect.gen(function*() {
    const signIn = signInWith(options, yield* BotTokenStore, yield* HttpClient.HttpClient)
    const { run, chargeCall } = yield* verbRunner(options)
    return mcpLayer({ signIn, admit: admitWith(options), runVerb: run, chargeCall, recordOf, incident: incidentLogger(options, write, now) })
  }))

const HealthLive = HttpApiBuilder.group(GatewayApi, "health", (handlers) => handlers.handle("healthz", () => Effect.succeed({ ok: true as const })))

/**
 * The gateway's routes on an HttpRouter: the API and its handlers, and the MCP endpoint. Needs the bot token store, an
 * HttpClient to reach the board, and a RateLimiter.
 */
export const gatewayRoutes = (
  options: GatewayOptions,
  write: (line: string) => void = options.log ?? ((line) => console.log(line)),
  now: () => Date = options.now ?? (() => new Date()),
) =>
  Layer.mergeAll(
    HttpApiBuilder.layer(GatewayApi).pipe(
      Layer.provide([VerbsLive(options), HealthLive]),
      Layer.provide(BadInputsLive),
      Layer.provideMerge(BotAuthLive(options)),
    ),
    McpLive(options, write, now),
  )

/** A gateway as a fetch handler, with its log line per call. */
export interface Gateway {
  /** Serve one request; `peer` is the address it came from (the server's view of the socket). */
  readonly fetch: (request: Request, peer?: string) => Promise<Response>
  readonly dispose: () => Promise<void>
}

/** What the bot sent says nothing in the log: only the verb from its path (or, over MCP, the tool it called). */
const verbOf = (url: string, record: CallRecord): string => {
  const path = new URL(url).pathname
  if (path === mcpPath) return record.verb ?? "mcp"
  return path.startsWith("/v1/") ? path.slice(4) : path
}

/** The error's tag from an error answer's JSON body, when it has one. */
const errorTag = async (response: Response): Promise<string | undefined> => {
  if (response.status < 400) return undefined
  try {
    const body = (await response.clone().json()) as { _tag?: unknown }
    return typeof body._tag === "string" ? body._tag : undefined
  } catch {
    return undefined
  }
}

/** The request's body, read up to `MAX_BODY` bytes; "too large" past that, whatever its content-length says. */
const readCapped = async (request: Request): Promise<Uint8Array<ArrayBuffer> | undefined | "too large"> => {
  if (request.body === null) return undefined
  if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY) return "too large"
  const reader = request.body.getReader()
  const chunks: Array<Uint8Array> = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_BODY) {
      await reader.cancel()
      return "too large"
    }
    chunks.push(value)
  }
  const all = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    all.set(c, at)
    at += c.byteLength
  }
  return all
}

/**
 * The gateway as a fetch handler over these services: the bot token store (Postgres in production,
 * memory in tests), and optionally the HttpClient that reaches the board (fetch by default).
 */
export const makeGateway = <E>(
  options: GatewayOptions,
  services: Layer.Layer<BotTokenStore, E>,
  client: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer,
): Gateway => {
  const write = options.log ?? ((line: string) => console.log(line))
  const now = options.now ?? (() => new Date())
  const app = gatewayRoutes(options, write, now).pipe(
    Layer.provide(Layer.mergeAll(
      HttpServer.layerServices,
      services,
      client,
      RateLimiter.layer.pipe(Layer.provide(RateLimiter.layerStoreMemory)),
    )),
  )
  const { handler, dispose } = HttpRouter.toWebHandler(app, { disableLogger: true })
  const limits = { ...defaultLimits, ...options.limits }
  const failedAuth = makeBuckets(limits.failedAuthBurst, limits.failedAuthPerMinute, () => now().getTime())
  const fetch = async (incoming: Request, peer?: string): Promise<Response> => {
    const started = performance.now()
    const record: CallRecord = {}
    let response: Response
    const address = clientAddress(incoming, peer)
    const path = new URL(incoming.url).pathname
    const verbCall = path.startsWith("/v1/") || path === mcpPath
    const wait = verbCall ? failedAuth.wait(address) : undefined
    const body = wait === undefined ? await readCapped(incoming) : undefined
    if (wait !== undefined) {
      response = Response.json(
        { _tag: "RateLimited", retryAfterSeconds: wait, message: `too many failed sign-ins from this address; try again in ${wait}s` },
        { status: 429 },
      )
    } else if (body === "too large") {
      response = Response.json({ _tag: "TooLarge", message: `the body is over ${MAX_BODY} bytes` }, { status: 413 })
    } else {
      const request = body === undefined ? incoming : new Request(incoming, { body })
      records.set(request, record)
      try {
        response = await handler(request)
      } catch {
        response = Response.json({ _tag: "Unavailable", message: "the gateway failed" }, { status: 500 })
      }
    }
    if (verbCall && response.status === 401) failedAuth.spend(address)
    const tag = (await errorTag(response)) ?? record.error
    if (response.status === 429) {
      const body = (await response.clone().json().catch(() => ({}))) as { retryAfterSeconds?: unknown }
      if (typeof body.retryAfterSeconds === "number") {
        const headers = new Headers(response.headers)
        headers.set("retry-after", String(body.retryAfterSeconds))
        response = new Response(response.body, { status: response.status, statusText: response.statusText, headers })
      }
    }
    write(JSON.stringify({
      time: now().toISOString(),
      token: record.token ?? null,
      role: record.role ?? null,
      verb: verbOf(incoming.url, record),
      ...(record.via === undefined ? {} : { via: record.via }),
      task: record.task ?? null,
      ...(record.skill === undefined ? {} : { skill: record.skill }),
      status: response.status,
      ms: Math.round(performance.now() - started),
      ...(tag === undefined ? {} : { error: tag }),
      ...(record.incident === undefined ? {} : { incident: record.incident }),
    }))
    return response
  }
  return { fetch, dispose }
}

/** Where the gateway listens: loopback by default, so only a tunnel publishes it. */
export interface Listen {
  readonly hostname?: string
  readonly port: number
}

/** Serve the gateway with Bun until the scope closes. */
export const serveGateway = (gateway: Gateway, listen: Listen) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: listen.hostname ?? "127.0.0.1",
        port: listen.port,
        maxRequestBodySize: MAX_BODY,
        fetch: (request, server) => gateway.fetch(request, server.requestIP(request)?.address),
      })
    ),
    (server) => Effect.promise(async () => {
      server.stop(true)
      await gateway.dispose()
    }),
  )
