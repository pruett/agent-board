/**
 * Serves the web app and stands between the page and the board.
 *
 *   bun --no-env-file apps/web/serve.ts [--port 5173] [--board-url URL] [--token-from-env]
 *
 * Builds src/main.ts into a temp directory, serves index.html (with the page's config injected),
 * the bundle and the stylesheet, and proxies every /board/* request to the board with the owner's
 * token added. The page's config carries the literal token "proxy"; the real token stays here.
 *
 * Where the board and token come from:
 *   - BOARD_URL and BOARD_TOKEN in the environment, when both are set;
 *   - with --token-from-env, BOARD_TOKEN from the environment and --board-url (or BOARD_URL);
 *   - otherwise $XDG_CONFIG_HOME/agent-board/config.json (default ~/.config): url, machine,
 *     tokens.owner, projects.
 * --board-url overrides the URL either way. BOARD_PROJECTS (comma-separated) overrides projects,
 * BOARD_MACHINE the machine name. Only the listen URL and the board URL are ever logged.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"

interface Resolved {
  readonly boardUrl: string
  readonly token: string
  readonly machine: string
  readonly projects: ReadonlyArray<string>
}

const fail = (message: string): never => {
  console.error(`serve: ${message}`)
  process.exit(1)
}

const { values: flags } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    port: { type: "string", default: "5173" },
    "board-url": { type: "string" },
    "token-from-env": { type: "boolean", default: false }
  },
  strict: true
})

const env = process.env
const csv = (value: string) => value.split(",").map((s) => s.trim()).filter((s) => s !== "")
const isUrl = (u: string) => /^https?:\/\/\S+$/.test(u) && URL.canParse(u)

/** Reads the settings file's four fields this server needs; never echoes a value. */
const fromFile = (): Resolved => {
  const dir = join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agent-board")
  const path = join(dir, "config.json")
  if (!existsSync(path)) {
    return fail(`no ${path}; set BOARD_URL and BOARD_TOKEN, or run agent-board setup`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return fail(`${path} is not valid JSON`)
  }
  const s = (raw ?? {}) as { url?: unknown; machine?: unknown; tokens?: { owner?: unknown }; projects?: unknown }
  if (typeof s.url !== "string" || !isUrl(s.url)) fail(`${path}: url must be an http or https URL`)
  if (typeof s.machine !== "string" || s.machine === "") fail(`${path}: machine is missing`)
  if (typeof s.tokens?.owner !== "string" || s.tokens.owner === "") fail(`${path}: tokens.owner is missing; run agent-board tokens mint`)
  const projects = Array.isArray(s.projects) ? s.projects.filter((p): p is string => typeof p === "string") : []
  return { boardUrl: s.url as string, token: s.tokens!.owner as string, machine: s.machine as string, projects }
}

const resolve = (): Resolved => {
  const fromEnv = (env.BOARD_URL && env.BOARD_TOKEN) || flags["token-from-env"]
  let base: Resolved
  if (fromEnv) {
    if (!env.BOARD_TOKEN) fail("--token-from-env: BOARD_TOKEN is not set")
    const url = flags["board-url"] ?? env.BOARD_URL
    if (!url) fail("--token-from-env needs --board-url or BOARD_URL")
    base = { boardUrl: url!, token: env.BOARD_TOKEN!, machine: env.BOARD_MACHINE || "web", projects: [] }
  } else base = fromFile()
  const boardUrl = (flags["board-url"] ?? base.boardUrl).replace(/\/+$/, "")
  if (!isUrl(boardUrl)) fail("the board URL must be an http or https URL")
  return {
    ...base,
    boardUrl,
    machine: env.BOARD_MACHINE || base.machine,
    projects: env.BOARD_PROJECTS !== undefined ? csv(env.BOARD_PROJECTS) : base.projects
  }
}

const settings = resolve()
const port = Number(flags.port)
if (!Number.isInteger(port) || port < 0 || port > 65535) fail("--port must be a port number")

// Build the page once, into a temp directory removed on exit.
const src = join(import.meta.dir, "src")
const out = mkdtempSync(join(tmpdir(), "agent-board-web-"))
const cleanup = () => rmSync(out, { recursive: true, force: true })
process.on("exit", cleanup)
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0))

const built = await Bun.build({
  entrypoints: [join(src, "main.ts")],
  outdir: out,
  target: "browser",
  naming: "main.js",
  sourcemap: "linked",
  minify: false
})
if (!built.success) {
  for (const log of built.logs) console.error(log)
  fail("build failed")
}

// The page's config: never the token.
const pageConfig = { boardUrl: "/board", token: "proxy", machine: settings.machine, projects: settings.projects }
const configTag = `<script>window.__AGENT_BOARD__ = ${JSON.stringify(pageConfig).replace(/</g, "\\u003c")}</script>`
const indexHtml = readFileSync(join(src, "index.html"), "utf8").replace("<!--config-->", configTag)

const page = (body: BodyInit, type: string) =>
  new Response(body, { headers: { "content-type": type, "cache-control": "no-store" } })

/** Request headers the proxy never forwards: hop-by-hop ones, and anything carrying credentials from the page. */
const dropRequest = new Set([
  "host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer",
  "authorization", "cookie", "accept-encoding", "content-length", "origin", "referer"
])
/** Response headers the proxy never passes back. */
const dropResponse = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "set-cookie"])

const proxy = async (request: Request, url: URL): Promise<Response> => {
  const target = settings.boardUrl + url.pathname.slice("/board".length) + url.search
  const headers = new Headers()
  request.headers.forEach((value, name) => {
    if (!dropRequest.has(name.toLowerCase())) headers.set(name, value)
  })
  headers.set("authorization", `Bearer ${settings.token}`)
  const hasBody = request.method !== "GET" && request.method !== "HEAD"
  let upstream: Response
  try {
    upstream = await fetch(target, {
      method: request.method,
      headers,
      body: hasBody ? request.body : null,
      redirect: "manual",
      signal: request.signal,
      // Streams the request body instead of buffering it.
      ...(hasBody ? { duplex: "half" } : {})
    } as RequestInit)
  } catch {
    if (request.signal.aborted) return new Response(null, { status: 499 })
    return Response.json({ error: "board unreachable" }, { status: 502 })
  }
  const back = new Headers()
  upstream.headers.forEach((value, name) => {
    if (!dropResponse.has(name.toLowerCase())) back.set(name, value)
  })
  back.set("cache-control", "no-store")
  // The upstream body streams through as it arrives, long polls included.
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: back })
}

const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  // Seconds a connection may sit idle; above the board's longest long poll (25 s).
  idleTimeout: 120,
  fetch: async (request) => {
    const url = new URL(request.url)
    if (url.pathname === "/board" || url.pathname.startsWith("/board/")) return proxy(request, url)
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405 })
    switch (url.pathname) {
      case "/":
      case "/index.html":
        return page(indexHtml, "text/html; charset=utf-8")
      case "/styles.css":
        return page(Bun.file(join(src, "styles.css")), "text/css; charset=utf-8")
      case "/main.js":
        return page(Bun.file(join(out, "main.js")), "text/javascript; charset=utf-8")
      case "/main.js.map":
        return page(Bun.file(join(out, "main.js.map")), "application/json")
      default:
        return new Response("not found", { status: 404 })
    }
  }
})

console.log(`agent-board web: http://127.0.0.1:${server.port}/ (board ${settings.boardUrl})`)
