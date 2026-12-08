/**
 * The board server's log: plain one-line text for a terminal pane (the Rex HQ `ab-board` pane runs
 * `agent-board board serve`). A line per request, a line per 5xx or thrown error, and a line when
 * Postgres drops the connection, a query fails, or the connection comes back. Every line goes
 * through `scrub` before it is written, so no database password or token prints.
 *
 *   2026-12-08 14:03:12 GET /api/board/threads?limit=20 200 4ms token:user:kevin
 *   2026-12-08 14:03:13 POST /api/board/messages 500 12ms token:agent:lead error: postgres: ...
 *   2026-12-08 14:03:14 postgres: connection lost: Connection terminated unexpectedly
 *   2026-12-08 14:03:20 postgres: connection back after 6s (3 connection errors)
 */
import { AsyncLocalStorage } from "node:async_hooks"
import type { Pool, PoolClient, QueryResult } from "pg"

export type Log = {
  /** One request that went fine; dropped when the log is quiet. */
  readonly request: (text: string) => void
  /** An error, or news about the database connection; always written. */
  readonly error: (text: string) => void
}

export type LogOptions = {
  /** Where a finished line goes. */
  readonly write: (line: string) => void
  /** Takes secrets out of a line. */
  readonly scrub: (text: string) => string
  /** Drop request lines; errors and connection news still print. */
  readonly quiet?: boolean
  readonly now?: () => Date
}

const pad = (n: number) => String(n).padStart(2, "0")

/** Local time to the second: `2026-12-08 14:03:12`. */
export const stamp = (d: Date): string =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`

/** One line, no matter what the text holds: newlines become spaces, and it stops at 400 characters. */
const oneLine = (text: string) => {
  const flat = text.replace(/\s*[\r\n]+\s*/g, " ").trim()
  return flat.length > 400 ? `${flat.slice(0, 399)}…` : flat
}

export const makeLog = (options: LogOptions): Log => {
  const now = options.now ?? (() => new Date())
  const write = (text: string) => options.write(`${stamp(now())} ${options.scrub(oneLine(text))}`)
  return { request: options.quiet ? () => {} : write, error: write }
}

/** An error's message, or what was thrown. */
export const messageOf = (cause: unknown): string =>
  cause instanceof Error ? errorMessage(cause) : typeof cause === "string" ? cause : (() => {
    try {
      return JSON.stringify(cause) ?? String(cause)
    } catch {
      return String(cause)
    }
  })()

/**
 * An error's message, or, when it has none (a refused connection is an AggregateError with an empty
 * message, one inner error per address tried), its inner errors' messages, else its code.
 */
const errorMessage = (error: Error): string => {
  if (error.message !== "") return error.message
  const inner = error instanceof AggregateError
    ? [...new Set(error.errors.map((e) => (e instanceof Error ? errorMessage(e) : String(e))).filter((m) => m !== ""))]
    : []
  if (inner.length > 0) return inner.join("; ")
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : error.name
}

/** The errno code of a failed connection, from the error or any inner one: `ECONNREFUSED`. */
export const connectionCodeOf = (cause: unknown): string | undefined => {
  if (typeof cause !== "object" || cause === null) return undefined
  const code = (cause as { code?: unknown }).code
  if (typeof code === "string" && /^E[A-Z]+$/.test(code)) return code
  if (cause instanceof AggregateError) for (const e of cause.errors) {
    const inner = connectionCodeOf(e)
    if (inner !== undefined) return inner
  }
  return undefined
}

const SECRET_PARAM = /token|secret|pass|key|auth|sig|code|credential|session/i

/** The request's path and query, with the value of any query parameter that may be a secret replaced. */
export const safePath = (url: string): string => {
  const u = new URL(url)
  const params = u.search.slice(1).split("&").filter((p) => p.length > 0).map((p) => {
    const at = p.indexOf("=")
    const key = at < 0 ? p : p.slice(0, at)
    let name = key
    try {
      name = decodeURIComponent(key)
    } catch {}
    return SECRET_PARAM.test(name) ? `${key}=[redacted]` : p
  })
  return params.length > 0 ? `${u.pathname}?${params.join("&")}` : u.pathname
}

/** What a 5xx response says went wrong: Board's JSON `error.message` or `message`, else its text. */
const errorText = async (response: Response): Promise<string> => {
  let text = ""
  try {
    text = await response.clone().text()
  } catch {
    return "(no body)"
  }
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown }
    const error = body.error as { message?: unknown; code?: unknown } | string | undefined
    if (typeof error === "object" && error !== null && typeof error.message === "string") return error.message
    if (typeof body.message === "string") return body.message
    if (typeof error === "string") return error
  } catch {}
  return text.length > 0 ? text : "(no body)"
}

/** Who the current request's caller is, set by `noteCaller` while `logRequests` serves it. */
const current = new AsyncLocalStorage<{ principal?: string }>()

/** Record the authenticated caller of the request being served, for its log line. */
export const noteCaller = (principal: string | null | undefined): void => {
  const request = current.getStore()
  if (request && principal) request.principal = principal
}

type Fetch = (request: Request) => Response | Promise<Response>

/**
 * `fetch` with a log line per request: method, path (query secrets out), status, milliseconds to
 * the response's head, and the caller when `noteCaller` saw one. A 5xx says why; a throw is logged
 * and answered with a 500 instead of Bun's error page.
 */
export const logRequests = (fetch: Fetch, log: Log): ((request: Request) => Promise<Response>) => async (request) => {
  const started = performance.now()
  const context: { principal?: string } = {}
  const line = (status: number) => {
    let path = "(unparseable url)"
    try {
      path = safePath(request.url)
    } catch {}
    const who = context.principal ? ` ${context.principal}` : ""
    return `${request.method} ${path} ${status} ${Math.round(performance.now() - started)}ms${who}`
  }
  let response: Response
  try {
    response = await current.run(context, () => fetch(request))
  } catch (cause) {
    log.error(`${line(500)} threw: ${messageOf(cause)}`)
    return Response.json({ error: { code: "internal", message: "the board server failed; its log says why" } }, { status: 500 })
  }
  if (response.status >= 500) log.error(`${line(response.status)} error: ${await errorText(response)}`)
  else log.request(line(response.status))
  return response
}

/** Errors that mean the connection to Postgres is gone or can't be made, not that a query was wrong. */
const CONNECTION_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EHOSTUNREACH", "EAI_AGAIN", "57P01", "57P02", "57P03"])
export const isConnectionError = (cause: unknown): boolean => {
  const code = typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined
  if (typeof code === "string" && (CONNECTION_CODES.has(code) || code.startsWith("08"))) return true
  return /connection terminated|connection timeout|timeout exceeded when trying to connect|connection error|ECONNREFUSED|ECONNRESET/i
    .test(messageOf(cause))
}

const codeOf = (cause: unknown) => {
  const code = typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined
  return typeof code === "string" ? ` (${code})` : ""
}

/** What the board needs of a pg Pool (`PgPool` in `@vercel/board/backend-postgres`). */
export type WatchedPool = {
  query(text: string, values?: unknown[]): Promise<QueryResult>
  connect(): Promise<{ query(text: string, values?: unknown[]): Promise<QueryResult>; release(error?: unknown): void }>
  end(): Promise<void>
}

/**
 * The pool, logging what goes wrong: an idle client's lost connection (the Pool's "error" event),
 * a failed connect, a failed query, and the first success after the connection was lost. While it
 * is down, further connection failures are counted, not each printed.
 */
export const watchPool = (pool: Pick<Pool, "query" | "connect" | "end" | "on">, log: Log, now: () => number = Date.now): WatchedPool => {
  let down: { since: number; failures: number } | null = null
  const lost = (what: string, cause: unknown) => {
    if (down) {
      down.failures++
      return
    }
    down = { since: now(), failures: 1 }
    log.error(`postgres: ${what}: ${messageOf(cause)}`)
  }
  const failed = (cause: unknown): never => {
    if (isConnectionError(cause)) lost("connection lost", cause)
    else log.error(`postgres: query failed${codeOf(cause)}: ${messageOf(cause)}`)
    throw cause
  }
  const ok = <A>(value: A): A => {
    if (down) {
      const seconds = Math.round((now() - down.since) / 1000)
      log.error(`postgres: connection back after ${seconds}s (${down.failures} connection error${down.failures === 1 ? "" : "s"})`)
      down = null
    }
    return value
  }
  pool.on("error", (cause) => lost("connection lost", cause))
  const wrap = (client: PoolClient) => ({
    query: (text: string, values?: unknown[]) => client.query(text, values).then(ok, failed),
    release: (error?: unknown) => client.release(error),
  })
  return {
    query: (text, values) => pool.query(text, values).then(ok, failed),
    connect: () =>
      pool.connect().then(
        (client) => ok(wrap(client)),
        (cause): never => {
          lost("cannot connect", cause)
          throw cause
        },
      ),
    end: () => pool.end(),
  }
}
