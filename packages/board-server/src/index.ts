/**
 * The board, served from this machine: Vercel Board on Postgres (`postgres()`), its files in a
 * folder (`@board/blob-fs`), its callers by bearer token (`@board/auth-token`), in `Bun.serve`.
 * One database is one board. Timers (scheduled posts, lease expiry) run in this process, so a
 * restart drops what is pending; a claim past its `until` is still claimable.
 *
 * `agent-board board serve` runs it, with every setting from the config file: the token, its
 * owner, and any agent tokens come in `auth`, never from the environment.
 */
import { board } from "@vercel/board"
import { postgres } from "@vercel/board/backend-postgres"
import { configNames, makeTokenAuthFrom, type TokenAuthNames, type TokenAuthSettings } from "@board/auth-token"
import { fsBlob } from "@board/blob-fs"
import { Effect, Redacted, Schema, Scope } from "effect"
import pg from "pg"
import { connectionCodeOf, type Log, logRequests, makeLog, messageOf, noteCaller, watchPool } from "./log.ts"

export { connectionCodeOf, isConnectionError, logRequests, makeLog, messageOf, noteCaller, safePath, stamp, watchPool } from "./log.ts"
export type { Log, LogOptions, WatchedPool } from "./log.ts"

export type ServeOptions = {
  /** The board's public URL, `http://localhost:8788/api/board`; its path is the mount. */
  readonly url: string
  /** The port to listen on. */
  readonly port: number
  /** The address to listen on. Default: loopback (`defaultHostname`), whatever the URL; wider only when set. */
  readonly hostname?: string
  /** The Postgres connection string. Never printed: see `describeDatabase`. */
  readonly databaseUrl: Redacted.Redacted<string>
  /** The folder that keeps attachments. */
  readonly files: string
  /** No line per request; errors and database news still print. Default false. */
  readonly quiet?: boolean
  /** Where log lines go. Default: stdout. */
  readonly write?: (line: string) => void
  /** Who may call: the board's token, its owner, and any agent tokens. */
  readonly auth: TokenAuthSettings
  /** What messages call each `auth` setting. Default: the config file's keys. */
  readonly authNames?: TokenAuthNames
  /** Tokens to keep out of every line, besides the database password and every token in `auth`. */
  readonly secrets?: ReadonlyArray<string>
  /** How long to wait on Postgres before giving up on a connection or a query. Default: `poolTimeouts`. */
  readonly timeouts?: Partial<PoolTimeouts>
}

export type PoolTimeouts = {
  /** Milliseconds to get a connection, from the pool or a new one. */
  readonly connectMs: number
  /** Milliseconds for one query's answer; past it the query fails and its connection is dropped. */
  readonly queryMs: number
}

/**
 * Long enough for a slow query on a remote database, short enough that a connection the network
 * dropped (a DNS blip, a sleep, a Wi-Fi change: no reset, so it never answers) frees up within a
 * minute instead of holding a request, and then the whole pool, forever.
 */
export const poolTimeouts: PoolTimeouts = { connectMs: 10_000, queryMs: 30_000 }

/** What is serving, for the startup lines. */
export type Serving = {
  readonly url: string
  readonly listening: string
  readonly database: string
  readonly schema: { readonly applied: number | null; readonly current: number }
  readonly files: string
}

/** The server could not start; `message` is safe to print (no password, no token). */
export class ServeError extends Schema.TaggedError<ServeError>()("ServeError", { message: Schema.String }) {}

const loopback = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])

/**
 * Where to listen when nothing says: always this machine only. The URL's own address when it is a
 * loopback one (so `http://[::1]:8788` is served on ::1), else 127.0.0.1: a public URL (a tailnet
 * name, a domain) never widens the listener by itself.
 */
export const defaultHostname = (url: string): string => {
  const host = new URL(url).hostname
  return loopback.has(host) && host !== "localhost" ? host.replace(/^\[|\]$/g, "") : "127.0.0.1"
}

/** Where `serve` listens: the `hostname` asked for (a Tailscale address, 0.0.0.0), else `defaultHostname`. */
export const listenHostname = (options: Pick<ServeOptions, "url" | "hostname">): string =>
  options.hostname ?? defaultHostname(options.url)

/** A connection string without its password, for logs: `postgres://user@host:5432/db`. */
export const describeDatabase = (connectionString: string): string => {
  try {
    const u = new URL(connectionString)
    if (u.password) u.password = ""
    for (const key of [...u.searchParams.keys()]) if (/pass|secret|key/i.test(key)) u.searchParams.set(key, "redacted")
    return u.toString().replace(/:@/, "@")
  } catch {
    return "(a connection string that is not a URL)"
  }
}

/**
 * A scrubber for any text from pg, Board or a request: the connection string becomes
 * `describeDatabase`'s, and its password, each secret (8 characters or more) and any bearer
 * credential become `[redacted]`.
 */
export const makeScrub = (databaseUrl: Redacted.Redacted<string>, secrets: ReadonlyArray<string> = []) => {
  const url = Redacted.value(databaseUrl)
  let password = ""
  try {
    password = decodeURIComponent(new URL(url).password)
  } catch {}
  // Longest first, so a secret that contains another is replaced whole.
  const hidden = [...(password ? [password] : []), ...secrets.filter((s) => s.length >= 8)].sort((a, b) => b.length - a.length)
  return (text: string): string => {
    let out = url.length > 0 ? text.split(url).join(describeDatabase(url)) : text
    for (const secret of hidden) out = out.split(secret).join("[redacted]")
    return out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]+/gi, "$1 [redacted]")
  }
}

/**
 * Every token in the auth settings, to keep out of the log: the board's token, and each agent
 * token's entry (its sha256 key) and the agent tokens' setting as written.
 */
export const authSecrets = (auth: TokenAuthSettings): ReadonlyArray<string> => {
  const out = [Redacted.value(auth.token)]
  if (auth.agents === undefined) return out
  const json = Redacted.value(auth.agents)
  out.push(json.trim())
  try {
    const parsed: unknown = JSON.parse(json)
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) out.push(...Object.keys(parsed))
  } catch {}
  return out
}

const failure = (what: string, scrub: (text: string) => string) => (cause: unknown) =>
  new ServeError({ message: scrub(`${what}: ${messageOf(cause)}`) })

const unreachable: Record<string, string> = {
  ECONNREFUSED: "connection refused",
  ETIMEDOUT: "timed out",
  EHOSTUNREACH: "host unreachable",
  ENOTFOUND: "no such host",
  EAI_AGAIN: "no such host",
  ECONNRESET: "connection reset",
}

/**
 * Why the database could not be used: for a connection that could not be made, where and what
 * to do (`could not reach Postgres at postgres://…@localhost:5432/agent_board (connection
 * refused): is it running? agent-board up starts it ...`); for a missing database, how to make
 * it; else `failure`'s message.
 */
export const databaseFailure = (what: string, databaseUrl: Redacted.Redacted<string>, scrub: (text: string) => string) =>
(cause: unknown): ServeError => {
  const at = describeDatabase(Redacted.value(databaseUrl))
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(safeHost(Redacted.value(databaseUrl)))
  // Postgres answered, but the board's database is not there (SQLSTATE 3D000).
  if (pgCodeOf(cause) === "3D000") {
    return new ServeError({
      message: scrub(`Postgres at ${at} has no such database: ${local ? "agent-board up creates it, or createdb it" : "create it"}`),
    })
  }
  const code = connectionCodeOf(cause)
  const reason = code === undefined ? undefined : unreachable[code]
  if (reason === undefined) return failure(what, scrub)(cause)
  return new ServeError({
    message: scrub(
      `could not reach Postgres at ${at} (${reason}): is it running?${local ? " agent-board up starts it (brew services start postgresql@18)" : ""}`,
    ),
  })
}

/** Postgres's SQLSTATE on a pg error, if any. */
const pgCodeOf = (cause: unknown): string | undefined => {
  const code = typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined
}

const safeHost = (url: string): string => {
  try {
    return new URL(url).hostname
  } catch {
    return ""
  }
}

/**
 * Serve the board until the scope closes: migrate the database (`autoMigrate`, and once up front so
 * a bad database fails here, not on the first request), then listen. Closing stops the server and
 * the backend's timers and pool.
 */
export const serve = (options: ServeOptions): Effect.Effect<Serving, ServeError, Scope.Scope> =>
  Effect.gen(function*() {
    const authenticate = yield* makeTokenAuthFrom(options.auth, options.authNames ?? configNames).pipe(
      Effect.mapError((e) => new ServeError({ message: `the board's token settings: ${e.message}` })),
    )
    const secrets = [...authSecrets(options.auth), ...(options.secrets ?? [])]
    const scrub = makeScrub(options.databaseUrl, secrets)
    const log: Log = makeLog({
      write: options.write ?? ((line) => console.log(line)),
      scrub,
      quiet: options.quiet ?? false,
    })
    const blob = fsBlob(options.files)
    // Our own pool, so its errors (a dropped connection, a failed query) reach the log; the
    // backend leaves a pool it was given open, so closing ends it after the backend. Timeouts and
    // TCP keepalive so a connection the network dropped fails and is replaced (see poolTimeouts).
    const timeouts = { ...poolTimeouts, ...options.timeouts }
    const pool = yield* Effect.acquireRelease(
      Effect.sync(() =>
        new pg.Pool({
          connectionString: Redacted.value(options.databaseUrl),
          max: 10,
          connectionTimeoutMillis: timeouts.connectMs,
          query_timeout: timeouts.queryMs,
          keepAlive: true,
          keepAliveInitialDelayMillis: 10_000,
        })
      ),
      (p) => Effect.promise(() => p.end()).pipe(Effect.ignore),
    )
    const backend = yield* Effect.acquireRelease(
      Effect.sync(() => postgres({ pool: watchPool(pool, log), blob, autoMigrate: true })),
      (b) => Effect.promise(() => b.close()).pipe(Effect.ignore),
    )
    yield* Effect.tryPromise({ try: () => backend.migrate(), catch: databaseFailure("could not migrate the database", options.databaseUrl, scrub) })
    const schema = yield* Effect.tryPromise({ try: () => backend.tables(), catch: databaseFailure("could not read the schema version", options.databaseUrl, scrub) })

    const basePath = new URL(options.url).pathname.replace(/\/+$/, "")
    const team = board({
      url: options.url,
      basePath,
      backend,
      // Who called, for the request's log line.
      authenticate: (request) =>
        authenticate(request).then((principal) => {
          noteCaller(principal?.id)
          return principal
        }),
    })
    const fetch = logRequests((request) => team.fetch(request), log)
    const hostname = listenHostname(options)
    const server = yield* Effect.acquireRelease(
      Effect.try({
        // idleTimeout 0: long polls and the event stream stay open as long as the client wants.
        try: () => Bun.serve({ port: options.port, hostname, idleTimeout: 0, fetch }),
        catch: failure(`could not listen on ${hostname}:${options.port}`, scrub),
      }),
      (s) => Effect.promise(() => s.stop(true)),
    )
    return {
      url: options.url,
      listening: `${hostname}:${server.port}`,
      database: describeDatabase(Redacted.value(options.databaseUrl)),
      schema,
      files: options.files,
    }
  })

/** The startup lines `board serve` prints. */
export const describeServing = (s: Serving): ReadonlyArray<string> => [
  `backend: postgres (schema ${s.schema.applied ?? "none"}, this release's ${s.schema.current})`,
  `database: ${s.database}`,
  `files: ${s.files}`,
  `serving: ${s.url} (listening on ${s.listening})`,
]
