import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Brand } from "effect"
import type { HandlerId, HostEvent, Node } from "@agent-board/ui-runtime"
import type { Browser } from "playwright"

const web = join(import.meta.dir, "../apps/web")
const handler = Brand.nominal<HandlerId>()
const token = "checker-owner-71f52c8f-dummy-secret"
const launch = async (): Promise<Browser | undefined> => {
  try {
    const { chromium } = await import(Bun.resolveSync("playwright", web))
    return await chromium.launch({ headless: true })
  } catch (error) {
    const message = String(error)
    console.warn("web-host-check: Chromium checks SKIPPED: " +
      (message.includes("MachPortRendezvousServer") ? "sandbox denies Chromium MachPortRendezvousServer" : message.split("\n")[0]))
    return undefined
  }
}
const browser = await launch()
let bundle: string

declare global {
  interface Window {
    webChecker: {
      render: (tree: Node) => void
      events: HostEvent[]
      echo: boolean
    }
  }
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "web-checker-"))
  try {
    const entry = join(dir, "harness.ts")
    writeFileSync(entry, `
      import { Effect, Scope } from ${JSON.stringify(Bun.resolveSync("effect", web))}
      import type { Node, HostEvent } from ${JSON.stringify(join(web, "../../packages/ui-runtime/src/index.ts"))}
      import * as DomHost from ${JSON.stringify(join(web, "src/DomHost.ts"))}
      const scope = Effect.runSync(Scope.make())
      let tree: Node
      const events: HostEvent[] = []
      const mounted = Effect.runSync(Scope.provide(DomHost.make(document.body).mount((event) => {
        events.push(event)
        if (window.webChecker.echo && tree.kind === "field" && event.payload &&
            typeof event.payload === "object" && "value" in event.payload && typeof event.payload.value === "string") {
          window.webChecker.render({ ...tree, value: event.payload.value })
        }
      }), scope))
      window.webChecker = { events, echo: false, render: (next: Node) => {
        tree = next
        // Every event the harness got has been handled by the time it renders.
        Effect.runSync(mounted.render(next, { processed: events.length }))
      } }
    `)
    const built = await Bun.build({ entrypoints: [entry], target: "browser" })
    if (!built.success) throw new Error(built.logs.join("\n"))
    bundle = await built.outputs[0]!.text()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)
afterAll(async () => { await browser?.close() })

const harness = async () => {
  if (!browser) throw new Error("Chromium unavailable")
  const page = await browser.newPage()
  await page.setContent("<!doctype html><html><body></body></html>")
  await page.addStyleTag({ path: join(web, "src/styles.css") })
  await page.addScriptTag({ content: bundle })
  return {
    page,
    render: (tree: Node) => page.evaluate((t) => window.webChecker.render(t), tree),
    events: () => page.evaluate(() => window.webChecker.events)
  }
}
const text = (key: string): Node => ({ kind: "text", key, testId: key, role: "body", text: key })
const button = (disabled = false): Node => ({ kind: "button", key: "target", testId: "target", label: "press", onPress: handler("press"), disabled })
const field = (value = "", multiline = false): Node => ({ kind: "field", key: "field", testId: "field", value, multiline, onInput: handler("input"), onSubmit: handler("submit") })
const stack = (children: ReadonlyArray<Node>): Node => ({ kind: "stack", key: "root", direction: "column", children })

test.skipIf(!browser)("keyed reorder, middle insertion, head removal retain DOM identities", async () => {
  const { page, render } = await harness()
  const list = (keys: string[]): Node => ({ kind: "list", key: "list", testId: "list", children: keys.map(text) })
  try {
    await render(list(["a", "b", "c"]))
    await page.getByTestId("b").evaluate((el) => { el.setAttribute("data-stamp", "retained") })
    await render(list(["c", "a", "b"]))
    expect(await page.getByTestId("list").locator(":scope > li").allTextContents()).toEqual(["c", "a", "b"])
    await render(list(["c", "new", "a", "b"]))
    expect(await page.getByTestId("list").locator(":scope > li").allTextContents()).toEqual(["c", "new", "a", "b"])
    await render(list(["new", "a", "b"]))
    expect(await page.getByTestId("c").count()).toBe(0)
    expect(await page.getByTestId("b").getAttribute("data-stamp")).toBe("retained")
  } finally { await page.close() }
})

test.skipIf(!browser)("same-key kind changes, split detail removal, multiline replacement", async () => {
  const { page, render, events } = await harness()
  try {
    await render(stack([text("target")]))
    await render(stack([button()]))
    expect(await page.getByTestId("target").evaluate((el) => el.tagName)).toBe("BUTTON")
    await page.getByTestId("target").click()
    expect(await events()).toEqual([{ handler: "press" }])
    const split = { kind: "split", key: "split", sidebar: text("side"), main: text("main") } satisfies Node
    await render(split)
    await render({ ...split, detail: text("detail") })
    expect(await page.getByTestId("detail").count()).toBe(1)
    await render(split)
    expect(await page.getByTestId("detail").count()).toBe(0)
    expect(await page.locator(".slot.detail").evaluate((el) => el.hidden)).toBe(true)
    for (const multiline of [false, true, false]) {
      await render(field("kept", multiline))
      expect(await page.getByTestId("field").evaluate((el) => el.tagName)).toBe(multiline ? "TEXTAREA" : "INPUT")
      expect(await page.getByTestId("field").inputValue()).toBe("kept")
    }
  } finally { await page.close() }
})

test.skipIf(!browser)("disabled and selected toggle off; handlerless row has no action", async () => {
  const { page, render, events } = await harness()
  const row = (selected?: boolean, onPress?: HandlerId): Node => ({ kind: "row", key: "row", testId: "row", selected, onPress, children: [text("row label")] })
  try {
    await render(stack([button(true), row(true, handler("row"))]))
    expect(await page.getByTestId("target").isDisabled()).toBe(true)
    expect(await page.getByTestId("row").getAttribute("aria-selected")).toBe("true")
    await render(stack([button(), row()]))
    expect(await page.getByTestId("target").getAttribute("disabled")).toBeNull()
    expect(await page.getByTestId("row").getAttribute("aria-selected")).not.toBe("true")
    expect(await page.getByTestId("row").getAttribute("tabindex")).toBeNull()
    expect(await page.getByTestId("row").getAttribute("class")).toBe("row")
    await page.getByTestId("row").click()
    expect(await events()).toEqual([])
    await page.getByTestId("target").click()
    expect(await events()).toEqual([{ handler: "press" }])
  } finally { await page.close() }
})

test.skipIf(!browser)("focused field accepts core changes and preserves caret for unchanged values", async () => {
  const { page, render } = await harness()
  try {
    await render(field("abcdef"))
    const input = page.getByTestId("field")
    await input.focus()
    await input.evaluate((el: HTMLInputElement) => el.setSelectionRange(2, 2))
    await render(field("abcdef"))
    expect(await input.evaluate((el: HTMLInputElement) => el.selectionStart)).toBe(2)
    await render(field("core replaced this"))
    expect(await input.inputValue()).toBe("core replaced this")
    expect(await input.evaluate((el) => el === document.activeElement)).toBe(true)
  } finally { await page.close() }
})

test.skipIf(!browser)("core rollback to a previously typed value updates a focused field", async () => {
  const { page, render, events } = await harness()
  try {
    await render(field())
    const input = page.getByTestId("field")
    await input.focus()
    await input.pressSequentially("ab", { delay: 0 })
    expect(await events()).toEqual([
      { handler: "input", payload: { value: "a" } },
      { handler: "input", payload: { value: "ab" } }
    ])
    await render(field("a"))
    expect(await input.inputValue()).toBe("a")
  } finally { await page.close() }
})

test.skipIf(!browser)("fast typing with a render on every input preserves text and caret", async () => {
  const { page, render, events } = await harness()
  try {
    await render(field())
    await page.evaluate(() => { window.webChecker.echo = true })
    const input = page.getByTestId("field")
    await input.focus()
    const typed = "abcdefghijklmnopqrst"
    await input.pressSequentially(typed, { delay: 0 })
    expect(await input.inputValue()).toBe(typed)
    expect((await events()).length).toBe(20)
    await input.evaluate((el: HTMLInputElement) => el.setSelectionRange(5, 5))
    await page.keyboard.type("XYZ", { delay: 0 })
    expect(await input.inputValue()).toBe("abcdeXYZfghijklmnopqrst")
    expect(await input.evaluate((el: HTMLInputElement) => el.selectionStart)).toBe(8)
  } finally { await page.close() }
})

test.skipIf(!browser)("removing a button between mousedown and mouseup dispatches no click", async () => {
  const { page, render, events } = await harness()
  try {
    await render(stack([button()]))
    const box = await page.getByTestId("target").boundingBox()
    if (!box) throw new Error("button not laid out")
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await render(stack([]))
    await page.mouse.up()
    expect(await events()).toEqual([])
  } finally { await page.close() }
})

test.skipIf(!browser)("Enter submits once; multiline Enter inserts newline and modified Enter submits", async () => {
  const { page, render, events } = await harness()
  try {
    await render(field("hello"))
    await page.getByTestId("field").press("Enter")
    expect(await events()).toEqual([{ handler: "submit" }])
    await render(field("hello", true))
    const input = page.getByTestId("field")
    await input.focus()
    await input.press("End")
    await input.press("Enter")
    expect(await input.inputValue()).toBe("hello\n")
    expect((await events()).filter((e) => e.handler === "submit").length).toBe(1)
    await input.press("Control+Enter")
    await input.press("Meta+Enter")
    expect((await events()).filter((e) => e.handler === "submit").length).toBe(3)
  } finally { await page.close() }
})

const serve = async (boardUrl: string) => {
  const home = mkdtempSync(join(tmpdir(), "web-checker-home-"))
  const child = Bun.spawn([process.execPath, "--no-env-file", join(web, "serve.ts"), "--port", "0"], {
    env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: home, BOARD_URL: boardUrl, BOARD_TOKEN: token },
    stdout: "pipe", stderr: "pipe"
  })
  let stdout = ""
  let stderr = ""
  const consume = async (stream: ReadableStream<Uint8Array>, add: (part: string) => void) => {
    const decoder = new TextDecoder()
    for await (const part of stream) add(decoder.decode(part))
  }
  const output = Promise.all([
    consume(child.stdout, (part) => { stdout += part }),
    consume(child.stderr, (part) => { stderr += part })
  ])
  try {
    const deadline = Date.now() + 15_000
    while (!stdout.match(/http:\/\/127\.0\.0\.1:\d+\//)) {
      if (Date.now() > deadline || child.exitCode !== null) throw new Error(`serve startup failed: ${stdout}${stderr}`)
      await Bun.sleep(20)
    }
    const url = stdout.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0]
    if (!url) throw new Error("listen URL missing")
    return {
      url,
      close: async () => {
        child.kill()
        await child.exited
        await output
        rmSync(home, { recursive: true, force: true })
        expect(stdout + stderr).not.toContain(token)
      }
    }
  } catch (error) {
    child.kill()
    await child.exited
    await output
    rmSync(home, { recursive: true, force: true })
    throw error
  }
}

const rawGet = (base: string, path: string): Promise<{ status: number; body: string }> => new Promise((resolve, reject) => {
  const url = new URL(base)
  const req = request({ hostname: url.hostname, port: url.port, path, method: "GET" }, (res) => {
    let body = ""
    res.setEncoding("utf8")
    res.on("data", (chunk) => { body += chunk })
    res.on("end", () => resolve({ status: res.statusCode ?? 0, body }))
  })
  req.on("error", reject)
  req.end()
})

test("proxy forwards query/body/auth, confines paths, and keeps credentials out of assets and logs", async () => {
  const seen: Array<{ path: string; auth: string | null; body: string }> = []
  const board = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
    const url = new URL(req.url)
    seen.push({ path: url.pathname + url.search, auth: req.headers.get("authorization"), body: await req.text() })
    return Response.json({ ok: true }, { headers: { "x-board": "local" } })
  } })
  const served = await serve(`http://127.0.0.1:${board.port}/api/board`)
  try {
    const body = JSON.stringify({ text: "unicode é", nested: [1, 2] })
    const res = await fetch(`${served.url}board/echo?q=a%20b&same=1&same=2`, { method: "POST", body, headers: { authorization: "Bearer browser" } })
    expect(seen).toEqual([{ path: "/api/board/echo?q=a%20b&same=1&same=2", auth: `Bearer ${token}`, body }])
    expect(await res.text() + JSON.stringify([...res.headers])).not.toContain(token)
    for (const path of ["", "main.js", "main.js.map", "styles.css", "missing"]) {
      const asset = await fetch(served.url + path)
      expect(await asset.text() + JSON.stringify([...asset.headers])).not.toContain(token)
    }
    for (const path of ["/board/../x", "/board/%2e%2e", "/board/a/../../x"]) {
      const response = await rawGet(served.url, path)
      expect([200, 404]).toContain(response.status)
      if (response.status === 200) expect(response.body).toContain("window.__AGENT_BOARD__")
      expect(response.body).not.toContain(token)
    }
    for (const path of ["/../package.json", "/%2e%2e/package.json", "/../../apps/web/serve.ts"]) {
      const response = await rawGet(served.url, path)
      expect(response.status).toBe(404)
      expect(response.body).toBe("not found")
    }
    expect(seen.length).toBe(1)
  } finally { await served.close(); board.stop(true) }
}, 30_000)

test("502 response, headers, stdout and stderr contain no token", async () => {
  const served = await serve("http://127.0.0.1:1")
  try {
    const res = await fetch(served.url + "board/me")
    expect(res.status).toBe(502)
    expect(await res.text() + JSON.stringify([...res.headers])).not.toContain(token)
  } finally { await served.close() }
}, 30_000)

test("concurrent 20-second polls stay open while ordinary requests and streaming proceed", async () => {
  let entered = 0
  const board = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 30, fetch: async (req) => {
    const url = new URL(req.url)
    if (url.pathname.endsWith("/events")) {
      entered++
      await Bun.sleep(Number(url.searchParams.get("wait")) * 1000)
      return Response.json({ events: [] })
    }
    if (url.pathname.endsWith("/stream")) return new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode("first"))
        await Bun.sleep(400)
        controller.enqueue(new TextEncoder().encode("second"))
        controller.close()
      }
    }))
    return Response.json({ ok: true })
  } })
  const served = await serve(`http://127.0.0.1:${board.port}/api/board`)
  const started = Date.now()
  const poll = async () => {
    const res = await fetch(served.url + "board/events?wait=20")
    expect(await res.json()).toEqual({ events: [] })
    expect(Date.now() - started).toBeGreaterThanOrEqual(20_000)
  }
  const polls = Promise.all([poll(), poll(), poll()])
  try {
    const deadline = Date.now() + 2000
    while (entered !== 3 && Date.now() < deadline) await Bun.sleep(10)
    expect(entered).toBe(3)
    const res = await fetch(served.url + "board/me", { signal: AbortSignal.timeout(2000) })
    expect(await res.json()).toEqual({ ok: true })
    const streaming = await fetch(served.url + "board/stream")
    const reader = streaming.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first")
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("second")
    await polls
  } finally { await served.close(); board.stop(true); await polls.catch(() => {}) }
}, 30_000)
