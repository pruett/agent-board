import { expect, test } from "bun:test"
import { Effect, Layer, Option, Stream } from "effect"
import { HttpClient, HttpClientError, HttpClientResponse, HttpRouter, HttpServer } from "effect/http"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { board } from "@vercel/board"
import { a2, a2SqliteStore, memoryBlob, sqlTables } from "@board/internals"
import { nodeSqlDriver } from "@board/sql-node"
import { boardDb, registerDriver } from "@board/sql"

// Load the real module's definitions without launching a socket listener.
const path = new URL("../apps/web/serve.ts", import.meta.url).pathname
const original = await Bun.file(path).text()
const definitions = original.slice(0, original.lastIndexOf("Command.runWith("))
const source = definitions.replace(/from "([^"]+)"/g, (match, specifier: string) =>
  specifier.startsWith("node:") ? match : `from ${JSON.stringify(Bun.resolveSync(specifier, path))}`)
  .replaceAll("import.meta.url", JSON.stringify(new URL(`file://${path}`).href))
const staticDefinition = source.slice(source.indexOf("const statics = Layer.unwrap("), source.indexOf("const announce ="))
const code = new Bun.Transpiler({ loader: "ts" }).transformSync(source + `\nexport { proxyRoutes, refuseMethods, resolve, serve, upstreamClient }\nexport const staticRoutes = (out: string) => { ${staticDefinition}; return statics }`)
const web = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`)
const { BunServices, BunHttpPlatform } = await import(Bun.resolveSync("@effect/platform-bun", path))

test("proxy preserves a JSON POST's content type and body", async () => {
  let contentType: string | undefined
  const client = HttpClient.make((request) => {
    contentType = request.headers["content-type"]
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok")))
  })
  const app = HttpRouter.toWebHandler(web.proxyRoutes({ boardUrl: "https://board.example/api/board", token: "owner-token", machine: "web", projects: [] }).pipe(
    Layer.provideMerge(Layer.succeed(HttpClient.HttpClient)(client)),
    Layer.provideMerge(HttpServer.layerServices),
  ), { disableLogger: true })
  try {
    const response = await app.handler(new Request("http://localhost/board/messages", {
      method: "POST", headers: { "content-type": "application/json" }, body: '{"text":"hello"}',
    }))
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("ok")
    console.log("upstream content-type:", contentType)
    expect(contentType).toBe("application/json")
  } finally { await app.dispose() }
})

test("proxy preserves an uploaded file's media type in the real Board", async () => {
  const name = "web-proxy-" + crypto.randomUUID()
  const driver = nodeSqlDriver(":memory:")
  const unregister = registerDriver(name, driver)
  const store = { log: a2SqliteStore({ path: name }), tables: sqlTables(boardDb(driver)), close: async () => {} }
  const team = board({ url: "https://board.example/api/board", backend: a2({ store, blob: memoryBlob() }),
    authenticate: async () => ({ id: "token:user:checker", kind: "person", handle: "checker" }) })
  const client = HttpClient.make((request, url) => Effect.promise(async () => {
    const body = request.body._tag === "Stream" ? Stream.toReadableStream(request.body.stream) : null
    const response = await team.fetch(new Request(url, { method: request.method, headers: request.headers, body }))
    return HttpClientResponse.fromWeb(request, response)
  }))
  const app = HttpRouter.toWebHandler(web.proxyRoutes({ boardUrl: "https://board.example/api/board", token: "owner-token", machine: "web", projects: [] }).pipe(
    Layer.provideMerge(Layer.succeed(HttpClient.HttpClient)(client)),
    Layer.provideMerge(HttpServer.layerServices),
  ), { disableLogger: true })
  try {
    const response = await app.handler(new Request("http://localhost/board/attachments", {
      method: "POST", headers: { "content-type": "image/png", "x-board-filename": "example.png" }, body: new Uint8Array([137, 80, 78, 71]),
    }))
    const uploaded = await response.json()
    console.log("upload status:", response.status, "media type:", uploaded.attachment.type)
    expect(response.status).toBe(201)
    expect(uploaded.attachment.type).toBe("image/png")
  } finally { await app.dispose(); unregister(); driver.close() }
})

test("config file, environment and flag precedence stays unchanged", async () => {
  const home = mkdtempSync(join(tmpdir(), "web-proxy-config-"))
  const saved = { ...process.env }
  try {
    mkdirSync(join(home, "agent-board"))
    writeFileSync(join(home, "agent-board/config.json"), JSON.stringify({ url: "https://file.example/", token: "file-token", machine: "file-machine", projects: ["file-project"] }))
    process.env.XDG_CONFIG_HOME = home
    for (const key of ["BOARD_URL", "BOARD_TOKEN", "BOARD_MACHINE", "BOARD_PROJECTS"]) delete process.env[key]
    const resolve = (boardUrl = Option.none(), tokenFromEnv = false) => Effect.runPromise(web.resolve({ boardUrl, tokenFromEnv }).pipe(Effect.provide(BunServices.layer)))
    expect(await resolve()).toEqual({ boardUrl: "https://file.example", token: "file-token", machine: "file-machine", projects: ["file-project"] })
    process.env.BOARD_TOKEN = "env-token"
    expect((await resolve()).token).toBe("file-token")
    expect((await resolve(Option.some("https://flag.example/"), true)).token).toBe("env-token")
    process.env.BOARD_URL = "https://env.example/"
    process.env.BOARD_MACHINE = "env-machine"
    process.env.BOARD_PROJECTS = " a , ,b "
    expect(await resolve(Option.some("https://flag.example/"))).toEqual({ boardUrl: "https://flag.example", token: "env-token", machine: "env-machine", projects: ["a", "b"] })
    process.env.BOARD_PROJECTS = ""
    expect((await resolve()).projects).toEqual([])
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    rmSync(home, { recursive: true, force: true })
  }
})

test("static assets, HEAD and missing paths work in the assembled routes", async () => {
  const root = mkdtempSync(join(tmpdir(), "web-proxy-assets-"))
  const files = { "index.html": "<html>token proxy</html>", "main.js": "void 0", "styles.css": "body{}", "main.js.map": "{}" }
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text)
  const app = HttpRouter.toWebHandler(Layer.merge(web.staticRoutes(root), web.refuseMethods).pipe(
    Layer.provideMerge(Layer.mergeAll(BunServices.layer, BunHttpPlatform.layer)),
  ), { disableLogger: true })
  try {
    for (const [path, body] of [["/", files["index.html"]], ...Object.entries(files).map(([name, body]) => [`/${name}`, body])]) {
      const response = await app.handler(new Request(`http://localhost${path}`))
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(body)
      expect(response.headers.get("cache-control")).toBe("no-store")
      const head = await app.handler(new Request(`http://localhost${path}`, { method: "HEAD" }))
      expect(head.status).toBe(200)
      expect(await head.text()).toBe("")
    }
    for (const path of ["/missing", "/package.json", "/../package.json", "/%2e%2e/package.json"]) {
      const response = await app.handler(new Request(`http://localhost${path}`))
      expect(response.status).toBe(404)
      expect(await response.text()).toBe("not found")
    }
  } finally { await app.dispose(); rmSync(root, { recursive: true, force: true }) }
})

test("the assembled routes proxy board writes instead of refusing them", async () => {
  const seen: string[] = []
  const client = HttpClient.make((request) => {
    seen.push(request.method)
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ ok: true })))
  })
  const routes = Layer.merge(web.proxyRoutes({ boardUrl: "https://board.example/api/board", token: "owner-token", machine: "web", projects: [] }), web.refuseMethods)
  const app = HttpRouter.toWebHandler(routes.pipe(
    Layer.provideMerge(Layer.succeed(HttpClient.HttpClient)(client)),
    Layer.provideMerge(HttpServer.layerServices),
  ), { disableLogger: true })
  try {
    const responses = []
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]) {
      const response = await app.handler(new Request("http://localhost/board/messages", { method }))
      responses.push({ method, status: response.status, body: await response.text() })
    }
    expect(responses.every((r) => r.status === 200)).toBe(true)
    expect(seen).toEqual(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"])
  } finally { await app.dispose() }
})

test("proxy forwards body/query/owner auth and filters credential headers", async () => {
  let seen: unknown
  const client = HttpClient.make((request, url) => Effect.gen(function*() {
    const body = request.body._tag === "Stream"
      ? new TextDecoder().decode(yield* Stream.runFold(request.body.stream, () => new Uint8Array(), (all, next) => new Uint8Array([...all, ...next])))
      : ""
    seen = { path: url.pathname, query: [...url.searchParams], auth: request.headers.authorization, cookie: request.headers.cookie, origin: request.headers.origin, body }
    return HttpClientResponse.fromWeb(request, new Response("ok", { headers: { "set-cookie": "upstream-credential", "x-board": "local" } }))
  }))
  const app = HttpRouter.toWebHandler(web.proxyRoutes({ boardUrl: "https://board.example/api/board", token: "owner-token", machine: "web", projects: [] }).pipe(
    Layer.provideMerge(Layer.succeed(HttpClient.HttpClient)(client)),
    Layer.provideMerge(HttpServer.layerServices),
  ), { disableLogger: true })
  try {
    const response = await app.handler(new Request("http://localhost/board/echo?q=a%20b&same=1&same=2", {
      method: "POST", body: "unicode é", headers: { authorization: "Bearer browser", cookie: "browser-credential", origin: "https://browser.example" },
    }))
    expect(await response.text()).toBe("ok")
    expect(seen).toEqual({ path: "/api/board/echo", query: [["q", "a b"], ["same", "1"], ["same", "2"]], auth: "Bearer owner-token", cookie: undefined, origin: undefined, body: "unicode é" })
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(response.headers.get("x-board")).toBe("local")
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(JSON.stringify([...response.headers])).not.toContain("owner-token")
  } finally { await app.dispose() }
})

test("unreachable board has a sanitized 502 response", async () => {
  const client = HttpClient.make((request) => Effect.fail(new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause: "owner-token" }) })))
  const app = HttpRouter.toWebHandler(web.proxyRoutes({ boardUrl: "https://board.example/api/board", token: "owner-token", machine: "web", projects: [] }).pipe(
    Layer.provideMerge(Layer.succeed(HttpClient.HttpClient)(client)),
    Layer.provideMerge(HttpServer.layerServices),
  ), { disableLogger: true })
  try {
    const response = await app.handler(new Request("http://localhost/board/me"))
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: "board unreachable" })
  } finally { await app.dispose() }
})

test("pending polls and a partial response stream leave ordinary requests usable", async () => {
  const pollGate = Promise.withResolvers<void>()
  const pollsEntered = Promise.withResolvers<void>()
  let entered = 0
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  const client = HttpClient.make((request, url) => Effect.promise(async () => {
    if (url.pathname.endsWith("/events")) {
      if (++entered === 3) pollsEntered.resolve()
      await pollGate.promise
      return HttpClientResponse.fromWeb(request, Response.json({ events: [] }))
    }
    if (url.pathname.endsWith("/stream")) return HttpClientResponse.fromWeb(request, new Response(new ReadableStream({ start(controller) {
      stream = controller
      controller.enqueue(new TextEncoder().encode("first"))
    } })))
    return HttpClientResponse.fromWeb(request, Response.json({ ok: true }))
  }))
  const app = HttpRouter.toWebHandler(web.proxyRoutes({ boardUrl: "https://board.example/api/board", token: "owner-token", machine: "web", projects: [] }).pipe(
    Layer.provideMerge(Layer.succeed(HttpClient.HttpClient)(client)),
    Layer.provideMerge(HttpServer.layerServices),
  ), { disableLogger: true })
  const polls = Array.from({ length: 3 }, () => app.handler(new Request("http://localhost/board/events?wait=20")))
  try {
    await pollsEntered.promise
    const response = await app.handler(new Request("http://localhost/board/me"))
    expect(await response.json()).toEqual({ ok: true })
    const streaming = await app.handler(new Request("http://localhost/board/stream"))
    const reader = streaming.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first")
    stream!.enqueue(new TextEncoder().encode("second"))
    stream!.close()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("second")
    pollGate.resolve()
    for (const response of await Promise.all(polls)) expect(await response.json()).toEqual({ events: [] })
  } finally { pollGate.resolve(); await app.dispose() }
})
