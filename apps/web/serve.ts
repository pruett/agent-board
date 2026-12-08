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
 *   - otherwise $XDG_CONFIG_HOME/agent-board/config.toml (default ~/.config): url, machine,
 *     token (a literal, "$NAME" read from the environment, or "op://vault/item/field": AGENT_BOARD_TOKEN
 *     when set, else `op read`), projects; an older config.json there when the CLI has not moved it to config.toml yet.
 * --board-url overrides the URL either way. BOARD_PROJECTS (comma-separated) overrides projects,
 * BOARD_MACHINE the machine name. Only the listen URL and the board URL are ever logged.
 */
import { BunHttpServer, BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Data, Effect, FileSystem, Layer, Option, Path } from "effect"
import { Command, Flag } from "effect/cli"
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest, HttpMethod, HttpRouter, HttpServer, HttpServerRequest, HttpServerRespondable, HttpServerResponse, HttpStaticServer } from "effect/http"
import { homedir, hostname } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/** A refusal to start: its message goes on stderr after "serve: ", and the exit code is 1. */
class Refused extends Data.TaggedError("Refused")<{ readonly message: string }> {}

const refuse = (message: string) => Effect.fail(new Refused({ message }))

interface Resolved {
  readonly boardUrl: string
  readonly token: string
  readonly machine: string
  readonly projects: ReadonlyArray<string>
}

const env = process.env
const csv = (value: string) => value.split(",").map((s) => s.trim()).filter((s) => s !== "")
const isUrl = (u: string) => /^https?:\/\/\S+$/.test(u) && URL.canParse(u)

/** Reads the settings file's four fields this server needs; never echoes a value. */
const fromFile = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const dir = join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agent-board")
  const exists = (p: string) => fs.exists(p).pipe(Effect.orElseSucceed(() => false))
  const toml = join(dir, "config.toml")
  const path = (yield* exists(toml)) ? toml : join(dir, "config.json")
  if (!(yield* exists(path))) {
    return yield* refuse(`no ${toml}; set BOARD_URL and BOARD_TOKEN, or run agent-board init`)
  }
  const text = yield* fs.readFileString(path).pipe(Effect.catch(() => refuse(`${path} could not be read`)))
  const raw = yield* Effect.try({
    try: () => (path === toml ? Bun.TOML.parse(text) : Bun.JSONC.parse(text)) as unknown,
    catch: () => new Refused({ message: `${path} is not valid ${path === toml ? "TOML" : "JSON"}` }),
  })
  const s = (raw ?? {}) as { url?: unknown; machine?: unknown; token?: unknown; projects?: unknown }
  if (typeof s.url !== "string" || !isUrl(s.url)) return yield* refuse(`${path}: url must be an http or https URL`)
  // No machine in the file: this machine's host name, as the CLI names it.
  const machine = typeof s.machine === "string" && s.machine !== ""
    ? s.machine
    : hostname().split(".")[0]!.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+/, "").slice(0, 40) || "machine"
  if (typeof s.token !== "string" || s.token === "") return yield* refuse(`${path}: token is missing; run agent-board init --token <BOARD_TOKEN>`)
  // A token written as "$NAME" or "${NAME}" is read from this process's environment.
  const ref = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(s.token)
  const name = ref === null ? undefined : (ref[1] ?? ref[2])!
  // One written "op://vault/item/field" is AGENT_BOARD_TOKEN when set, else read with `op read`.
  if (/^op:\/\/[^/]+\/[^/]+\/[^/]/.test(s.token)) {
    const account = (raw as { opAccount?: unknown }).opAccount
    const fromOp = env.AGENT_BOARD_TOKEN || (yield* opRead(s.token, typeof account === "string" && account !== "" ? account : undefined))
    return { boardUrl: s.url, token: fromOp, machine, projects: projectsOf(s.projects) } satisfies Resolved
  }
  const token = name === undefined ? s.token : env[name]
  if (!token) return yield* refuse(`${path}: token is $${name}, which is not set in this environment`)
  return { boardUrl: s.url, token, machine, projects: projectsOf(s.projects) } satisfies Resolved
})

const projectsOf = (projects: unknown): ReadonlyArray<string> =>
  Array.isArray(projects) ? projects.filter((p): p is string => typeof p === "string") : []

/** A 1Password reference read with `op read`; the refusal names the reference, never a value. */
const opRead = (ref: string, account: string | undefined) =>
  Effect.gen(function*() {
    const op = Bun.which("op")
    if (op === null) return yield* refuse(`token is ${ref}, and op (the 1Password CLI) is not on the PATH`)
    const proc = Bun.spawnSync([op, "read", "--no-newline", ...(account === undefined ? [] : ["--account", account]), ref], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 })
    const value = proc.stdout.toString()
    if (proc.exitCode !== 0 || value === "") {
      return yield* refuse(`token is ${ref}, which op could not read (signed out, locked, or no such item or field)`)
    }
    return value
  })

/** The board, token, machine and projects, by the precedence in the header comment. */
const resolve = (flags: { readonly boardUrl: Option.Option<string>; readonly tokenFromEnv: boolean }) =>
  Effect.gen(function*() {
    const fromEnv = (env.BOARD_URL && env.BOARD_TOKEN) || flags.tokenFromEnv
    let base: Resolved
    if (fromEnv) {
      if (!env.BOARD_TOKEN) return yield* refuse("--token-from-env: BOARD_TOKEN is not set")
      const url = Option.getOrUndefined(flags.boardUrl) ?? env.BOARD_URL
      if (!url) return yield* refuse("--token-from-env needs --board-url or BOARD_URL")
      base = { boardUrl: url, token: env.BOARD_TOKEN, machine: env.BOARD_MACHINE || "web", projects: [] }
    } else base = yield* fromFile
    const boardUrl = (Option.getOrUndefined(flags.boardUrl) ?? base.boardUrl).replace(/\/+$/, "")
    if (!isUrl(boardUrl)) return yield* refuse("the board URL must be an http or https URL")
    return {
      ...base,
      boardUrl,
      machine: env.BOARD_MACHINE || base.machine,
      projects: env.BOARD_PROJECTS !== undefined ? csv(env.BOARD_PROJECTS) : base.projects
    } satisfies Resolved
  })

/** Request headers the proxy never forwards: hop-by-hop ones, and anything carrying credentials from the page. */
const dropRequest = new Set([
  "host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer",
  "authorization", "cookie", "accept-encoding", "content-length", "origin", "referer"
])
/** Response headers the proxy never passes back. */
const dropResponse = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "set-cookie"])

/** The /board/* routes: every request goes to the board with the owner's token added; the upstream body streams back as it arrives, long polls included. */
const proxyRoutes = (settings: Resolved) => {
  const handler = Effect.gen(function*() {
    const request = yield* HttpServerRequest.HttpServerRequest
    const client = yield* HttpClient.HttpClient
    const url = new URL(request.url, "http://127.0.0.1")
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(request.headers)) if (!dropRequest.has(name.toLowerCase())) headers[name] = value
    headers.authorization = `Bearer ${settings.token}`
    const hasBody = request.method !== "GET" && request.method !== "HEAD"
    const upstream = HttpClientRequest.make(request.method as HttpMethod.HttpMethod)(
      settings.boardUrl + url.pathname.slice("/board".length) + url.search
    ).pipe(
      // Streams the request body instead of buffering it, under the request's own Content-Type (none when it had none).
      hasBody ? HttpClientRequest.setBody(HttpBody.stream(request.stream, headers["content-type"])) : (self) => self,
      hasBody && headers["content-type"] === undefined ? HttpClientRequest.removeHeader("content-type") : (self) => self,
      HttpClientRequest.setHeaders(headers)
    )
    const response = yield* client.execute(upstream)
    const back: Record<string, string> = {}
    for (const [name, value] of Object.entries(response.headers)) if (!dropResponse.has(name.toLowerCase())) back[name] = value
    back["cache-control"] = "no-store"
    return HttpServerResponse.stream(response.stream, { status: response.status, headers: back })
  }).pipe(Effect.catch(() => Effect.succeed(HttpServerResponse.jsonUnsafe({ error: "board unreachable" }, { status: 502 }))))
  return Layer.mergeAll(HttpRouter.add("*", "/board", handler), HttpRouter.add("*", "/board/*", handler))
}

/** The proxy's HTTP client. Redirects are the board's to answer, never followed here. */
const upstreamClient = FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ redirect: "manual" })))

/** Anything but GET or HEAD outside /board is refused. */
const refuseMethods = HttpRouter.addAll(
  (["POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const).map((method) =>
    HttpRouter.route(method, "/*", HttpServerResponse.text("method not allowed", { status: 405 }))
  )
)

const serve = (flags: { readonly port: string; readonly boardUrl: Option.Option<string>; readonly tokenFromEnv: boolean }) =>
  Effect.gen(function*() {
    const settings = yield* resolve(flags)
    const port = Number(flags.port)
    if (!Number.isInteger(port) || port < 0 || port > 65535) return yield* refuse("--port must be a port number")

    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    // Build the page once, into a temp directory removed when the server stops.
    const src = path.join(dirname(fileURLToPath(import.meta.url)), "src")
    const out = yield* fs.makeTempDirectoryScoped({ prefix: "agent-board-web-" })
    const built = yield* Effect.promise(() =>
      Bun.build({ entrypoints: [join(src, "main.ts")], outdir: out, target: "browser", naming: "main.js", sourcemap: "linked", minify: false })
    )
    if (!built.success) {
      for (const log of built.logs) yield* Console.error(log)
      return yield* refuse("build failed")
    }
    // The page's config: never the token. The directory served is the built one, so index.html and the stylesheet are put beside the bundle.
    const pageConfig = { boardUrl: "/board", token: "proxy", machine: settings.machine, projects: settings.projects }
    const configTag = `<script>window.__AGENT_BOARD__ = ${JSON.stringify(pageConfig).replace(/</g, "\\u003c")}</script>`
    const indexHtml = (yield* fs.readFileString(path.join(src, "index.html"))).replace("<!--config-->", configTag)
    yield* fs.writeFileString(path.join(out, "index.html"), indexHtml)
    yield* fs.copyFile(path.join(src, "styles.css"), path.join(out, "styles.css"))

    // GET and HEAD from the built directory; a path that is not a file there is a plain-text 404.
    const statics = Layer.unwrap(
      HttpStaticServer.make({ root: out, cacheControl: "no-store", mimeTypes: { map: "application/json" } }).pipe(
        Effect.map((files) =>
          HttpRouter.add(
            "GET",
            "/*",
            files.pipe(
              Effect.catch((error) =>
                error.reason._tag === "RouteNotFound"
                  ? Effect.succeed(HttpServerResponse.text("not found", { status: 404 }))
                  : HttpServerRespondable.toResponse(error)
              )
            )
          )
        )
      )
    )
    const announce = Layer.effectDiscard(Effect.gen(function*() {
      const address = (yield* HttpServer.HttpServer).address
      yield* Console.log(`agent-board web: http://127.0.0.1:${"port" in address ? address.port : port}/ (board ${settings.boardUrl})`)
    }))
    // Seconds a connection may sit idle; above the board's longest long poll (25 s).
    const server = BunHttpServer.layer({ port, hostname: "127.0.0.1", idleTimeout: 120 })
    const app = Layer.mergeAll(proxyRoutes(settings), statics, refuseMethods).pipe(
      (routes) => HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }),
      (served) => Layer.merge(served, announce),
      Layer.provide(server)
    )
    return yield* Layer.launch(app)
  }).pipe(Effect.scoped)

const flags = {
  port: Flag.String("port").pipe(Flag.withDefault("5173")),
  boardUrl: Flag.String("board-url").pipe(Flag.optional),
  tokenFromEnv: Flag.Boolean("token-from-env").pipe(Flag.withDefault(false))
}

const command = Command.make("serve", flags, serve)

Command.runWith(command, { version: "0.0.0" })(Bun.argv.slice(2)).pipe(
  Effect.catchTag("Refused", (e) => Console.error(`serve: ${e.message}`).pipe(Effect.andThen(Effect.sync(() => { process.exitCode = 1 })))),
  Effect.provide(Layer.merge(BunServices.layer, upstreamClient)),
  BunRuntime.runMain({ disableErrorReporting: true })
)
