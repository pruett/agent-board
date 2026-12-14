/** Loopback VB Inspector UI server, with the inspector JS bundle embedded for standalone binaries. */
import { inspector } from "@vercel/board/inspect"
import { Effect, Redacted, type Scope } from "effect"
import inspectorAppJs from "../../../node_modules/@vercel/board/dist/inspect/app.js" with { type: "text" }
import { defaultHostname, ServeError } from "./server.ts"

export interface InspectorOptions {
  readonly boardUrl: string
  readonly token: Redacted.Redacted<string>
  readonly port?: number | undefined
  readonly hostname?: string | undefined
}

export interface InspectorServing {
  readonly listening: string
  readonly url: string
  readonly boardUrl: string
}

const formatProfileHeader = (as: string | { readonly name: string; readonly avatar?: string }): string => {
  if (typeof as === "string") return as
  if (!as.avatar) return as.name
  const escaped = as.avatar.replace(/[\\"]/g, (c) => `\\${c}`)
  return `${as.name};avatar="${escaped}"`
}

const APP_JS_HEADERS = {
  "content-type": "text/javascript; charset=utf-8",
  "cache-control": "private, max-age=31536000, immutable",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
}

/**
 * Serve the Vercel Board Inspector UI on loopback, proxying authenticated calls to `boardUrl`.
 * Intercepts `/app.js` with the build-time embedded script so compiled `agent-board` binaries
 * serve the UI without needing `node_modules/@vercel/board` on disk.
 */
export const serveInspector = Effect.fn("Server.serveInspector")(function*(
  options: InspectorOptions,
): Effect.fn.Return<InspectorServing, ServeError, Scope.Scope> {
  const baseUrl = options.boardUrl.replace(/\/+$/, "")
  const authHeader = `Bearer ${Redacted.value(options.token)}`

  const boardClient = {
    request: async (
      path: string,
      init?: {
        readonly as?: string | { readonly name: string; readonly avatar?: string } | null
        readonly method?: string
        readonly headers?: Record<string, string>
        readonly body?: BodyInit
        readonly signal?: AbortSignal
      },
    ): Promise<Response> => {
      const headers: Record<string, string> = {
        authorization: authHeader,
        ...init?.headers,
      }
      if (init?.as) headers["x-board-profile"] = formatProfileHeader(init.as)
      return fetch(`${baseUrl}${path}`, {
        method: init?.method ?? "GET",
        headers,
        ...(init?.body !== undefined ? { body: init.body } : {}),
        ...(init?.signal !== undefined ? { signal: init.signal } : {}),
      })
    },
    me: async () => {
      const res = await fetch(`${baseUrl}/me`, { headers: { authorization: authHeader } })
      if (!res.ok) throw new Error(`board /me returned ${res.status}`)
      return (await res.json()) as { profile: string | null; avatar?: string | null }
    },
  }

  const handle = inspector({
    board: boardClient as unknown as Parameters<typeof inspector>[0]["board"],
    basePath: "",
  })

  const hostname = options.hostname ?? defaultHostname
  const port = options.port ?? 8789

  const server = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        Bun.serve({
          port,
          hostname,
          idleTimeout: 0,
          fetch: async (request) => {
            const pathname = new URL(request.url).pathname
            if ((request.method === "GET" || request.method === "HEAD") && pathname === "/app.js") {
              return new Response(request.method === "HEAD" ? null : inspectorAppJs, { headers: APP_JS_HEADERS })
            }
            return handle(request)
          },
        }),
      catch: (e) => new ServeError({ message: `could not start inspector on ${hostname}:${port}: ${e instanceof Error ? e.message : String(e)}` }),
    }),
    (s) => Effect.promise(() => s.stop(true)),
  )

  const listening = `${hostname}:${server.port}`
  return { listening, url: `http://${listening}`, boardUrl: baseUrl }
})
