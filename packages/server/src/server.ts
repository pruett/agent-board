/** Self-hosted Vercel Board server: Postgres backend, folder attachments, and bearer-token auth. */
import { board } from "@vercel/board"
import { postgres } from "@vercel/board/backend-postgres"
import { Effect, Redacted, Schema, type Scope } from "effect"
import pg, { type Pool } from "pg"
import { makeTokenAuth, type TokenAuthSettings } from "./auth.ts"
import { fsBlob } from "./blob.ts"

export const defaultHostname = "127.0.0.1"

export interface ServeOptions {
  readonly url: string
  readonly port: number
  readonly hostname?: string | undefined
  readonly databaseUrl: Redacted.Redacted<string>
  readonly files: string
  readonly quiet?: boolean | undefined
  readonly write?: ((line: string) => void) | undefined
  readonly auth: TokenAuthSettings
}

export interface Serving {
  readonly url: string
  readonly listening: string
  readonly database: string
  readonly schema: { readonly applied: number | null; readonly current: number }
  readonly files: string
}

export class ServeError extends Schema.TaggedError<ServeError>()("Server.ServeError", { message: Schema.String }) {}

export const describeDatabase = (connectionString: string): string => {
  try {
    const u = new URL(connectionString)
    if (u.password) u.password = ""
    for (const key of [...u.searchParams.keys()]) if (/pass|secret|key/i.test(key)) u.searchParams.set(key, "redacted")
    return u.toString().replace(/:@/, "@")
  } catch {
    return "(invalid database URL)"
  }
}

export const makeScrub = (databaseUrl: Redacted.Redacted<string>, secrets: ReadonlyArray<string> = []) => {
  const url = Redacted.value(databaseUrl)
  let password = ""
  try { password = decodeURIComponent(new URL(url).password) } catch {}
  const hidden = [...(password ? [password] : []), ...secrets.filter((s) => s.length >= 8)].sort((a, b) => b.length - a.length)
  return (text: string): string => {
    let out = url ? text.split(url).join(describeDatabase(url)) : text
    for (const s of hidden) out = out.split(s).join("[redacted]")
    return out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]+/gi, "$1 [redacted]")
  }
}

const safePath = (rawUrl: string): string => {
  try {
    const u = new URL(rawUrl)
    for (const k of [...u.searchParams.keys()]) if (/token|key|secret|pass|auth/i.test(k)) u.searchParams.set(k, "redacted")
    return u.pathname + u.search
  } catch {
    return "/"
  }
}

// pg-pool crashes Bun on unhandled client error events and reuses timed-out clients unless marked broken on release.
// Return a thin PgPool wrapper rather than Object.create(pool): Pool.prototype.query calls this.connect(cb) with a callback.
const guardPool = (pool: Pool, logError: (msg: string) => void) => {
  pool.on("error", (err: Error) => logError(`postgres pool error: ${err.message}`))
  return {
    query: (text: string, values?: unknown[]) => pool.query(text, values),
    end: () => pool.end(),
    connect: async () => {
      const client = await pool.connect()
      let broken = false
      let released = false
      const onError = (err: Error) => { broken = true; logError(`postgres client error: ${err.message}`) }
      client.on("error", onError)
      return {
        query: (text: string, values?: unknown[]) =>
          client.query(text, values).catch((err: unknown) => {
            if (err instanceof Error && /timeout|terminated|connection/i.test(err.message)) broken = true
            throw err
          }),
        release: (err?: Error | boolean) => {
          if (released) return
          released = true
          if (!broken) client.off("error", onError)
          client.release(err ?? broken)
        },
      }
    },
  }
}

export const serveBoard = Effect.fn("Server.serveBoard")(function*(
  options: ServeOptions,
): Effect.fn.Return<Serving, ServeError, Scope.Scope> {
  const authenticate = yield* makeTokenAuth(options.auth).pipe(
    Effect.mapError((e) => new ServeError({ message: `token settings: ${e.message}` })),
  )
  const secrets = [Redacted.value(options.auth.token), ...(options.auth.agents ? [Redacted.value(options.auth.agents)] : [])]
  const scrub = makeScrub(options.databaseUrl, secrets)
  const write = options.write ?? ((line) => console.log(line))
  const log = (line: string) => write(`${new Date().toISOString()} ${scrub(line)}`)
  const fail = (what: string) => (cause: unknown) =>
    new ServeError({ message: scrub(`${what}: ${cause instanceof Error ? cause.message : String(cause)}`) })

  const pool = yield* Effect.acquireRelease(
    Effect.sync(() =>
      new pg.Pool({
        connectionString: Redacted.value(options.databaseUrl),
        max: 10,
        connectionTimeoutMillis: 10_000,
        query_timeout: 30_000,
        keepAlive: true,
        keepAliveInitialDelayMillis: 10_000,
      }),
    ),
    (p) => Effect.promise(() => p.end()).pipe(Effect.ignore),
  )
  const backend = yield* Effect.acquireRelease(
    Effect.sync(() => postgres({ pool: guardPool(pool, log), blob: fsBlob(options.files), autoMigrate: true })),
    (b) => Effect.promise(() => b.close()).pipe(Effect.ignore),
  )
  yield* Effect.tryPromise({ try: () => backend.migrate(), catch: fail("could not migrate Postgres") })
  const schema = yield* Effect.tryPromise({ try: () => backend.tables(), catch: fail("could not read Postgres schema") })

  const basePath = new URL(options.url).pathname.replace(/\/+$/, "")
  const team = board({ url: options.url, basePath, backend, authenticate })
  const hostname = options.hostname ?? defaultHostname

  const server = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        Bun.serve({
          port: options.port,
          hostname,
          idleTimeout: 0,
          fetch: async (request) => {
            const t0 = performance.now()
            try {
              const res = await team.fetch(request)
              if (!options.quiet || res.status >= 500) {
                log(`${request.method} ${safePath(request.url)} ${res.status} ${Math.round(performance.now() - t0)}ms`)
              }
              return res
            } catch (err) {
              log(`${request.method} ${safePath(request.url)} 500 ${Math.round(performance.now() - t0)}ms ${err instanceof Error ? err.message : String(err)}`)
              throw err
            }
          },
        }),
      catch: fail(`could not listen on ${hostname}:${options.port}`),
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

export const describeServing = (s: Serving): ReadonlyArray<string> => [
  `backend: postgres (schema ${s.schema.applied ?? "none"}, current ${s.schema.current})`,
  `database: ${s.database}`,
  `files: ${s.files}`,
  `serving: ${s.url} (listening on ${s.listening})`,
]
