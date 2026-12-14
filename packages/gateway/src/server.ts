/** Public gateway for cloud bots: `POST /v1/<verb>`, `POST /mcp`, and `GET /healthz`. */
import { Effect, Layer, Redacted, Schema, type Scope } from "effect"
import { HttpRouter } from "effect/http"
import { Board, Caller, type PlanRoutes } from "@agent-board/protocol"
import { BotTokenStore, isServedRole, resolveBotToken } from "@agent-board/server"
import { BadInput, type GatewayError, RateLimited, Refused, statusOf, Unauthorized, Unavailable, type VerbError } from "./errors.ts"
import { type CallLog, mcpLayer, mcpPath } from "./mcp.ts"
import { isVerbName, mapProtocolError, Session, type SessionService, type VerbName, verbs } from "./verbs.ts"

export const MAX_BODY_BYTES = 64 * 1024

export interface GatewayOptions {
  readonly boardUrl: string
  readonly boardToken: Redacted.Redacted<string>
  readonly ownerBoardToken?: Redacted.Redacted<string> | undefined
  readonly routes?: PlanRoutes | undefined
  readonly ratePerMinute?: number | undefined
  readonly rateBurst?: number | undefined
  readonly postingPerMinute?: number | undefined
  readonly log?: ((line: string) => void) | undefined
  readonly now?: (() => number) | undefined
}

export interface ServeGatewayOptions extends GatewayOptions {
  readonly port: number
  readonly hostname?: string | undefined
}

interface Bucket { tokens: number; at: number }

const makeBuckets = (capacity: number, perMinute: number, now: () => number, maxKeys = 4096) => {
  const rate = perMinute / 60_000
  const map = new Map<string, Bucket>()
  const available = (key: string, t: number): number => {
    const b = map.get(key)
    return b ? Math.min(capacity, b.tokens + Math.max(0, t - b.at) * rate) : capacity
  }
  const waitOf = (tokens: number): number => (tokens < 1 ? Math.max(1, Math.ceil((1 - tokens) / rate / 1000)) : 0)
  return {
    peek: (key: string): number => waitOf(available(key, now())),
    take: (key: string): number => {
      const t = now()
      const tokens = available(key, t)
      map.delete(key)
      if (map.size >= maxKeys) map.delete(map.keys().next().value!)
      if (tokens < 1) {
        map.set(key, { tokens, at: t })
        return waitOf(tokens)
      }
      map.set(key, { tokens: tokens - 1, at: t })
      return 0
    },
  }
}

const isLoopback = (ip: string): boolean => ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1"

const clientIp = (req: Request, peer?: string): string => {
  const cf = req.headers.get("cf-connecting-ip")?.trim()
  if (cf && (!peer || isLoopback(peer))) return cf
  return peer || "unknown"
}

const readCapped = async (req: Request, max: number): Promise<Uint8Array | "too_large"> => {
  const len = Number(req.headers.get("content-length") ?? "0")
  if (Number.isFinite(len) && len > max) return "too_large"
  if (!req.body) return new Uint8Array(0)
  const chunks: Array<Uint8Array> = []
  let total = 0
  const reader = req.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) { await reader.cancel().catch(() => {}); return "too_large" }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) { out.set(c, off); off += c.byteLength }
  return out
}

const bearerOf = (req: Request): string | undefined => /^Bearer +(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1]

const errorResponse = (e: GatewayError): Response => {
  const headers: Record<string, string> = {
    ...(e._tag === "Gateway.Unauthorized" ? { "www-authenticate": 'Bearer realm="agent-board"' } : {}),
    ...(e._tag === "Gateway.RateLimited" ? { "retry-after": String(e.retryAfterSeconds) } : {}),
  }
  return Response.json(e, { status: statusOf(e), headers })
}

export const makeGateway = Effect.fn("Gateway.make")(function*(
  options: GatewayOptions,
): Effect.fn.Return<{ readonly fetch: (request: Request, peer?: string) => Promise<Response>; readonly dispose: () => Promise<void> }, never, BotTokenStore> {
  const store = yield* BotTokenStore
  const now = options.now ?? Date.now
  const writeLog = options.log ?? ((line) => console.log(line))
  const routes: PlanRoutes = options.routes ?? { routes: {} }
  const callLimit = makeBuckets(options.rateBurst ?? 20, options.ratePerMinute ?? 60, now)
  const postLimit = makeBuckets(Math.max(1, options.postingPerMinute ?? 10), options.postingPerMinute ?? 10, now)
  const authFailLimit = makeBuckets(10, 10, now)

  const secrets = [Redacted.value(options.boardToken), ...(options.ownerBoardToken ? [Redacted.value(options.ownerBoardToken)] : [])]
  const scrub = (s: string): string => {
    let out = s
    for (const secret of secrets) if (secret.length >= 8) out = out.split(secret).join("[redacted]")
    return out.replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
  }

  const incident = (log: CallLog, defect: unknown): string => {
    const id = `inc_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`
    log.incident = id
    writeLog(JSON.stringify({ time: new Date(now()).toISOString(), incident: id, defect: scrub(String(defect)) }))
    return id
  }

  const boardCache = new Map<string, Layer.Layer<Board>>()
  const boardFor = (role: string): Layer.Layer<Board> => {
    let cached = boardCache.get(role)
    if (!cached) {
      const token = role === "owner" ? options.ownerBoardToken! : options.boardToken
      cached = Board.layer({ url: options.boardUrl, token: Redacted.value(token), from: role })
      boardCache.set(role, cached)
    }
    return cached
  }

  const signIn = Effect.fn("Gateway.signIn")(function*(
    bearer: Redacted.Redacted<string>,
    log: CallLog,
  ): Effect.fn.Return<SessionService, Unauthorized> {
    const bot = yield* resolveBotToken(bearer).pipe(
      Effect.provideService(BotTokenStore, store),
      Effect.mapError((e) => {
        if (e._tag === "Server.BotTokenRefused" && e.tokenId) log.token = e.tokenId
        return new Unauthorized({ message: e._tag === "Server.BotTokenRefused" ? e.message : "token lookup unavailable" })
      }),
    )
    log.token = bot.tokenId
    log.role = bot.caller.role
    if (bot.caller.phase) log.phase = bot.caller.phase
    if (bot.caller.agent) log.agent = bot.caller.agent
    return {
      tokenId: bot.tokenId,
      caller: bot.caller,
      routes,
      noteTask: (id: string) => { log.task = id },
      run: (effect, task) =>
        effect.pipe(
          Effect.provide(Layer.merge(boardFor(bot.caller.role), Caller.layer(task ? { ...bot.caller, task } : bot.caller))),
          Effect.mapError(mapProtocolError),
        ),
    } satisfies SessionService
  })

  const admit = (s: SessionService): Refused | undefined => {
    if (!isServedRole(s.caller.role)) {
      return new Refused({ reason: "NotAllowed", message: `role ${s.caller.role} is not served by the gateway` })
    }
    if (s.caller.role === "owner" && !options.ownerBoardToken) {
      return new Refused({ reason: "NotAllowed", message: "gateway has no ownerBoardToken configured" })
    }
    return undefined
  }

  const chargeCall = (s: SessionService): Effect.Effect<void, RateLimited> => {
    const wait = callLimit.take(s.tokenId)
    return wait > 0 ? Effect.fail(new RateLimited({ retryAfterSeconds: wait, message: `rate limited: retry in ${wait}s` })) : Effect.void
  }

  const runVerb = Effect.fn("Gateway.runVerb")(function*(name: VerbName, input: unknown): Effect.fn.Return<unknown, VerbError, Session> {
    const s = yield* Session
    const spec = verbs[name]
    if (spec.who === "owner" && s.caller.role !== "owner") {
      return yield* new Refused({ reason: "NotAllowed", message: `${name} requires an owner token` })
    }
    if (spec.who === "bots" && s.caller.role === "owner") {
      return yield* new Refused({ reason: "NotAllowed", message: `${name} is for bot tokens, not owner tokens` })
    }
    yield* chargeCall(s)
    if (spec.posts) {
      const wait = postLimit.take(s.tokenId)
      if (wait > 0) return yield* new RateLimited({ retryAfterSeconds: wait, message: `posting rate limited: retry in ${wait}s` })
    }
    return yield* spec.run(input as never)
  })

  const handleVerb = Effect.fn("Gateway.handleVerb")(function*(req: Request, name: string, log: CallLog): Effect.fn.Return<Response> {
    if (!isVerbName(name)) return Response.json({ _tag: "NotFound", message: `unknown verb ${name}` }, { status: 404 })
    log.verb = name
    const credential = bearerOf(req)
    if (!credential) return errorResponse(new Unauthorized({ message: "Authorization: Bearer <bot token> required" }))

    const execute = Effect.gen(function*() {
      const session = yield* signIn(Redacted.make(credential), log)
      const refused = admit(session)
      if (refused) return yield* refused
      const raw = yield* Effect.promise(() => readCapped(req, MAX_BODY_BYTES))
      if (raw === "too_large") return "too_large" as const
      let parsed: unknown = {}
      if (raw.byteLength > 0) {
        try { parsed = JSON.parse(new TextDecoder().decode(raw)) } catch {
          return yield* new BadInput({ message: `bad JSON body for ${name}` })
        }
      }
      const spec = verbs[name]
      const decoded = yield* Schema.decodeUnknownEffect(spec.payload as Schema.Codec<unknown>)(parsed).pipe(
        Effect.mapError((e) => new BadInput({ message: `bad input for ${name}: ${e.message.replace(/\n\s*/g, " ")}` })),
      )
      return yield* runVerb(name, decoded).pipe(
        Effect.provideService(Session, session),
        Effect.catchDefect((d) => Effect.fail(new Unavailable({ message: `internal error, logged as ${incident(log, d)}` }))),
      )
    })

    const result = yield* Effect.result(execute)
    if (result._tag === "Failure") {
      log.error = result.failure._tag
      return errorResponse(result.failure)
    }
    if (result.success === "too_large") {
      return Response.json({ _tag: "PayloadTooLarge", message: `body exceeds ${MAX_BODY_BYTES} bytes` }, { status: 413 })
    }
    return Response.json(result.success, { status: 200 })
  })

  const mcpLogs = new WeakMap<object, CallLog>()
  const mcpApp = HttpRouter.toWebHandler(
    mcpLayer({
      signIn,
      admit,
      runVerb,
      chargeCall,
      logOf: (r) => mcpLogs.get(r.source as object) ?? {},
      incident,
    }),
  )

  const fetchHandler = async (request: Request, peer?: string): Promise<Response> => {
    const t0 = now()
    const url = new URL(request.url)
    if (url.pathname === "/healthz" && request.method === "GET") return Response.json({ ok: true })

    const ip = clientIp(request, peer)
    const log: CallLog = { via: "http" }
    const blocked = authFailLimit.peek(ip)
    let res: Response
    if (blocked > 0 && (url.pathname === mcpPath || url.pathname.startsWith("/v1/"))) {
      log.error = "Gateway.RateLimited"
      res = errorResponse(new RateLimited({ retryAfterSeconds: blocked, message: `too many failed sign-ins: retry in ${blocked}s` }))
    } else if (url.pathname === mcpPath) {
      log.via = "mcp"
      const raw = await readCapped(request.clone(), MAX_BODY_BYTES)
      if (raw === "too_large") {
        res = Response.json({ _tag: "PayloadTooLarge", message: `body exceeds ${MAX_BODY_BYTES} bytes` }, { status: 413 })
      } else {
        mcpLogs.set(request, log)
        res = await mcpApp.handler(request)
      }
    } else if (url.pathname.startsWith("/v1/") && request.method === "POST") {
      res = await Effect.runPromise(handleVerb(request, url.pathname.slice(4), log))
    } else {
      res = Response.json({ _tag: "NotFound", message: "not found" }, { status: 404 })
    }

    if (res.status === 401) {
      const wait = authFailLimit.take(ip)
      if (wait > 0) res = errorResponse(new RateLimited({ retryAfterSeconds: wait, message: `too many failed sign-ins: retry in ${wait}s` }))
    }

    writeLog(
      JSON.stringify({
        time: new Date(now()).toISOString(),
        ...(log.token ? { token: log.token } : {}),
        ...(log.role ? { role: log.role } : {}),
        ...(log.phase ? { phase: log.phase } : {}),
        ...(log.agent ? { agent: log.agent } : {}),
        ...(log.via === "mcp" ? { via: "mcp" } : {}),
        ...(log.verb ? { verb: log.verb } : {}),
        ...(log.task ? { task: log.task } : {}),
        status: res.status,
        ms: Math.max(0, now() - t0),
        ...(log.error ? { error: log.error } : {}),
        ...(log.incident ? { incident: log.incident } : {}),
      }),
    )
    return res
  }

  return { fetch: fetchHandler, dispose: () => mcpApp.dispose() }
})

export const serveGateway = Effect.fn("Gateway.serve")(function*(
  options: ServeGatewayOptions,
): Effect.fn.Return<{ readonly listening: string }, never, BotTokenStore | Scope.Scope> {
  const gw = yield* Effect.acquireRelease(makeGateway(options), (g) => Effect.promise(() => g.dispose()).pipe(Effect.ignore))
  const hostname = options.hostname ?? "127.0.0.1"
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: options.port,
        hostname,
        idleTimeout: 0,
        fetch: (req, srv) => gw.fetch(req, srv.requestIP(req)?.address),
      }),
    ),
    (s) => Effect.promise(() => s.stop(true)),
  )
  return { listening: `${hostname}:${server.port}` }
})
