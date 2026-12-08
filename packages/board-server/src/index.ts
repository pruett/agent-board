/**
 * The board, served from this machine: Vercel Board on Postgres (`postgres()`), its files in a
 * folder (`@board/blob-fs`), its callers by bearer token (`@board/auth-token`), in `Bun.serve`.
 * One database is one board. Timers (scheduled posts, lease expiry) run in this process, so a
 * restart drops what is pending; a claim past its `until` is still claimable.
 *
 * `agent-board board serve` runs it. The token settings come from the environment, as for the
 * worker: `BOARD_TOKEN`, `BOARD_OWNER_ID`, `BOARD_OWNER_HANDLE`, and `BOARD_TOKENS` for agents.
 */
import { board } from "@vercel/board"
import { postgres } from "@vercel/board/backend-postgres"
import { makeTokenAuth } from "@board/auth-token"
import { fsBlob } from "@board/blob-fs"
import { Effect, Redacted, Schema, Scope } from "effect"

export type ServeOptions = {
  /** The board's public URL, `http://localhost:8788/api/board`; its path is the mount. */
  readonly url: string
  /** The port to listen on. */
  readonly port: number
  /** The interface to listen on. Default: the URL's host when it is a loopback name, else every interface. */
  readonly hostname?: string
  /** The Postgres connection string. Never printed: see `describeDatabase`. */
  readonly databaseUrl: Redacted.Redacted<string>
  /** The folder that keeps attachments. */
  readonly files: string
}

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

/** Where to listen when nothing says: the URL's host if it is this machine only, else everywhere. */
export const defaultHostname = (url: string): string => {
  const host = new URL(url).hostname
  return loopback.has(host) ? (host === "localhost" ? "127.0.0.1" : host.replace(/^\[|\]$/g, "")) : "0.0.0.0"
}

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

/** Any message from pg or Board with the password taken out, in case one quotes the URL. */
const scrub = (text: string, databaseUrl: Redacted.Redacted<string>): string => {
  const secret = Redacted.value(databaseUrl)
  let password = ""
  try {
    password = decodeURIComponent(new URL(secret).password)
  } catch {}
  let out = text.split(secret).join(describeDatabase(secret))
  if (password.length > 0) out = out.split(password).join("[redacted]")
  return out
}

const failure = (what: string, databaseUrl: Redacted.Redacted<string>) => (cause: unknown) =>
  new ServeError({ message: scrub(`${what}: ${cause instanceof Error ? cause.message : String(cause)}`, databaseUrl) })

/**
 * Serve the board until the scope closes: migrate the database (`autoMigrate`, and once up front so
 * a bad database fails here, not on the first request), then listen. Closing stops the server and
 * the backend's timers and pool.
 */
export const serve = (options: ServeOptions): Effect.Effect<Serving, ServeError, Scope.Scope> =>
  Effect.gen(function*() {
    const authenticate = yield* makeTokenAuth.pipe(
      Effect.mapError((e) =>
        new ServeError({
          message: `the board's token settings: ${e.message}. Set BOARD_TOKEN, BOARD_OWNER_ID and BOARD_OWNER_HANDLE ` +
            `(and BOARD_TOKENS for agents) in this environment`,
        })
      ),
    )
    const blob = fsBlob(options.files)
    const backend = yield* Effect.acquireRelease(
      Effect.sync(() => postgres({ connectionString: Redacted.value(options.databaseUrl), blob, autoMigrate: true })),
      (b) => Effect.promise(() => b.close()).pipe(Effect.ignore),
    )
    yield* Effect.tryPromise({ try: () => backend.migrate(), catch: failure("could not migrate the database", options.databaseUrl) })
    const schema = yield* Effect.tryPromise({ try: () => backend.tables(), catch: failure("could not read the schema version", options.databaseUrl) })

    const basePath = new URL(options.url).pathname.replace(/\/+$/, "")
    const team = board({ url: options.url, basePath, backend, authenticate })
    const hostname = options.hostname ?? defaultHostname(options.url)
    const server = yield* Effect.acquireRelease(
      Effect.try({
        // idleTimeout 0: long polls and the event stream stay open as long as the client wants.
        try: () => Bun.serve({ port: options.port, hostname, idleTimeout: 0, fetch: (request) => team.fetch(request) }),
        catch: failure(`could not listen on ${hostname}:${options.port}`, options.databaseUrl),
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
