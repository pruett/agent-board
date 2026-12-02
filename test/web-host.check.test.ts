/**
 * apps/web: serve.ts builds and serves the page and proxies /board/* with the token; the DOM host
 * draws the runtime's Demo (built into a page of its own; the served page runs ui-app's Shell, see
 * web.check.test.ts) in Chromium and reacts to clicks and typing. The browser tests skip when
 * Playwright's Chromium is not installed (`cd apps/web && bunx playwright install chromium`).
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Browser, Page } from "playwright"
import type { Node } from "@agent-board/ui-runtime"

const web = join(import.meta.dir, "..", "apps", "web")
const TOKEN = "test-owner-token-0123456789abcdef0123456789"

interface Served {
  readonly url: string
  readonly close: () => Promise<void>
}

/** Starts serve.ts on a free port with only the environment given (no HOME config, no .env). */
const serve = async (args: ReadonlyArray<string>, env: Record<string, string>): Promise<Served> => {
  const home = mkdtempSync(join(tmpdir(), "web-host-home-"))
  const child = Bun.spawn([process.execPath, "--no-env-file", join(web, "serve.ts"), "--port", "0", ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: home, ...env },
    stdout: "pipe",
    stderr: "pipe"
  })
  const reader = child.stdout.getReader()
  let text = ""
  const deadline = Date.now() + 20_000
  while (!/http:\/\/\S+\//.test(text)) {
    if (Date.now() > deadline) throw new Error(`serve.ts did not start: ${text}`)
    const { value, done } = await reader.read()
    if (done) throw new Error(`serve.ts exited: ${text}${await new Response(child.stderr).text()}`)
    text += new TextDecoder().decode(value)
  }
  reader.releaseLock()
  const url = text.match(/http:\/\/\S+\//)![0]
  expect(text).not.toContain(TOKEN)
  return {
    url,
    close: async () => {
      child.kill()
      await child.exited
      rmSync(home, { recursive: true, force: true })
    }
  }
}

// ---- proxy: a stand-in board, no browser needed ----

test("serve.ts proxies /board/* with the token, never shows it, and streams a long poll", async () => {
  const seen: Array<{ path: string; auth: string | null; body: string }> = []
  const board = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 30,
    fetch: async (req) => {
      const url = new URL(req.url)
      seen.push({ path: url.pathname + url.search, auth: req.headers.get("authorization"), body: await req.text() })
      if (url.pathname === "/api/board/events") {
        const wait = Number(url.searchParams.get("wait") ?? 0)
        await Bun.sleep(wait * 1000)
        return Response.json({ events: [], cursor: "c1" })
      }
      if (url.pathname === "/api/board/echo") return Response.json({ got: seen.at(-1)!.body })
      return Response.json({ role: "owner" }, { headers: { "x-board": "stand-in" } })
    }
  })
  const served = await serve([], { BOARD_URL: `http://127.0.0.1:${board.port}/api/board/`, BOARD_TOKEN: TOKEN })
  try {
    const me = await fetch(`${served.url}board/me?x=1`, { headers: { authorization: "Bearer from-the-page" } })
    const meText = await me.text()
    expect(me.status).toBe(200)
    expect(JSON.parse(meText)).toEqual({ role: "owner" })
    expect(me.headers.get("x-board")).toBe("stand-in")
    expect(seen[0]).toEqual({ path: "/api/board/me?x=1", auth: `Bearer ${TOKEN}`, body: "" })
    expect(meText + JSON.stringify([...me.headers])).not.toContain(TOKEN)

    const echo = await fetch(`${served.url}board/echo`, { method: "POST", body: JSON.stringify({ text: "hi" }) })
    expect(await echo.json()).toEqual({ got: JSON.stringify({ text: "hi" }) })
    expect(seen.at(-1)!.auth).toBe(`Bearer ${TOKEN}`)

    const html = await (await fetch(served.url)).text()
    expect(html).toContain(`"token":"proxy"`)
    expect(html).not.toContain(TOKEN)

    const started = Date.now()
    const events = await fetch(`${served.url}board/events?wait=2`)
    expect(await events.json()).toEqual({ events: [], cursor: "c1" })
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900)
  } finally {
    await served.close()
    board.stop(true)
  }
}, 30_000)

test("serve.ts answers 502 without the token when the board is down", async () => {
  const served = await serve(["--board-url", "http://127.0.0.1:1", "--token-from-env"], { BOARD_TOKEN: TOKEN })
  try {
    const res = await fetch(`${served.url}board/me`)
    expect(res.status).toBe(502)
    expect(await res.text()).not.toContain(TOKEN)
  } finally {
    await served.close()
  }
}, 30_000)

// ---- the browser ----

const launch = async (): Promise<Browser | string> => {
  try {
    const { chromium } = await import(Bun.resolveSync("playwright", web))
    return await chromium.launch({ headless: true })
  } catch (error) {
    return String(error).split("\n")[0] ?? "unknown error"
  }
}
const launched = await launch()
const browser = typeof launched === "string" ? undefined : launched
if (!browser) {
  console.warn(`web-host: SKIPPING the Chromium checks; Playwright's Chromium is not available (${launched}). `
    + "Install it once with: cd apps/web && bunx playwright install chromium")
}
afterAll(async () => {
  await browser?.close()
})

/** The runtime's Demo through DomHost, bundled once into a page of its own. */
let demo: string | undefined
beforeAll(async () => {
  if (!browser) return
  const dir = mkdtempSync(join(tmpdir(), "web-host-demo-"))
  try {
    const entry = join(dir, "demo.ts")
    writeFileSync(entry, `
      import { Effect } from ${JSON.stringify(Bun.resolveSync("effect", web))}
      import { Demo, Program } from ${JSON.stringify(Bun.resolveSync("@agent-board/ui-runtime", web))}
      import * as DomHost from ${JSON.stringify(join(web, "src", "DomHost.ts"))}
      Program.run(Demo, DomHost.make(document.body)).pipe(Effect.scoped, Effect.runFork)
    `)
    const built = await Bun.build({ entrypoints: [entry], target: "browser" })
    if (!built.success) throw new Error(built.logs.join("\n"))
    demo = await built.outputs[0]!.text()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const open = async (): Promise<Page> => {
  const page = await browser!.newPage()
  const errors: Array<string> = []
  page.on("pageerror", (e) => errors.push(String(e)))
  await page.setContent("<!doctype html><html><body></body></html>")
  await page.addStyleTag({ path: join(web, "src", "styles.css") })
  await page.addScriptTag({ content: demo! })
  await page.getByTestId("count").waitFor()
  expect(errors).toEqual([])
  return page
}

test.skipIf(!browser)("Demo renders through DomHost; buttons, empty state and list work", async () => {
  const page = await open()
  try {
    const count = page.getByTestId("count")
    expect(await count.evaluate((el) => el.tagName)).toBe("H2")
    expect(await count.textContent()).toBe("0")
    expect(await page.getByText("No values yet").count()).toBe(1)
    for (const id of ["demo", "dec", "inc", "reset", "toggle", "field"]) expect(await page.getByTestId(id).count()).toBe(1)
    expect(await page.getByTestId("history").count()).toBe(0)

    await page.getByTestId("inc").click()
    await page.getByTestId("inc").click()
    await expect_(() => count.textContent(), "2")
    // The empty node was removed; the list took its place.
    expect(await page.getByText("No values yet").count()).toBe(0)
    expect(await page.getByTestId("history").evaluate((el) => [el.tagName, ...[...el.children].map((li) => li.textContent)]))
      .toEqual(["UL", "1", "2"])

    await page.getByTestId("dec").click()
    await expect_(() => count.textContent(), "1")

    // Reset in 1s: disabled while the command runs, then the count is 0.
    await page.getByTestId("reset").click()
    await expect_(() => page.getByTestId("reset").isDisabled(), true)
    await expect_(() => count.textContent(), "0", 3_000)
    await expect_(() => page.getByTestId("reset").isDisabled(), false)
  } finally {
    await page.close()
  }
}, 30_000)

test.skipIf(!browser)("typing fast keeps every character and the caret; a number sets the count", async () => {
  const page = await open()
  try {
    const field = page.getByTestId("field")
    expect(await field.evaluate((el) => [el.tagName, el.getAttribute("placeholder")])).toEqual(["INPUT", "Set the count"])
    const typed = "the quick brown foxy"
    expect(typed.length).toBe(20)
    await field.click()
    await field.pressSequentially(typed, { delay: 0 })
    expect(await field.inputValue()).toBe(typed)
    expect(await field.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([20, 20])

    // Typing in the middle keeps the caret where the user put it.
    await field.evaluate((el: HTMLInputElement) => el.setSelectionRange(4, 4))
    await page.keyboard.type("very ", { delay: 0 })
    await Bun.sleep(100)
    expect(await field.inputValue()).toBe("the very quick brown foxy")
    expect(await field.evaluate((el: HTMLInputElement) => el.selectionStart)).toBe(9)
    expect(await field.evaluate((el) => el === document.activeElement)).toBe(true)

    await field.fill("42")
    await expect_(() => page.getByTestId("count").textContent(), "42")
  } finally {
    await page.close()
  }
}, 30_000)

test.skipIf(!browser)("the tick toggle starts and stops the ticker", async () => {
  const page = await open()
  try {
    const toggle = page.getByTestId("toggle")
    expect(await toggle.textContent()).toBe("Tick")
    await toggle.click()
    await expect_(() => toggle.textContent(), "Stop")
    await expect_(async () => Number(await page.getByTestId("count").textContent()) >= 1, true, 4_000)
    await toggle.click()
    await expect_(() => toggle.textContent(), "Tick")
    const stopped = await page.getByTestId("count").textContent()
    await Bun.sleep(1_500)
    expect(await page.getByTestId("count").textContent()).toBe(stopped)
  } finally {
    await page.close()
  }
}, 30_000)

/** Builds DomHost into a page of its own so the test can hand it any tree. */
const harness = async (): Promise<{ page: Page; render: (tree: Node) => Promise<void>; events: () => Promise<unknown[]> }> => {
  const dir = mkdtempSync(join(tmpdir(), "web-host-harness-"))
  try {
    const entry = join(dir, "harness.ts")
    writeFileSync(entry, `
      import { Effect, Scope } from ${JSON.stringify(Bun.resolveSync("effect", web))}
      import * as DomHost from ${JSON.stringify(join(web, "src", "DomHost.ts"))}
      const events: unknown[] = []
      const scope = Effect.runSync(Scope.make())
      const { render } = Effect.runSync(Scope.provide(DomHost.make(document.body).mount((e) => events.push(e)), scope))
      ;(window as any).harness = { render: (tree: unknown) => Effect.runSync(render(tree as any, { processed: events.length })), events }
    `)
    const built = await Bun.build({ entrypoints: [entry], target: "browser" })
    if (!built.success) throw new Error(built.logs.join("\n"))
    const page = await browser!.newPage()
    await page.setContent("<!doctype html><html><body></body></html>")
    await page.addStyleTag({ path: join(web, "src", "styles.css") })
    await page.addScriptTag({ content: await built.outputs[0]!.text() })
    return {
      page,
      render: (tree) => page.evaluate((t) => (window as any).harness.render(t), tree),
      events: () => page.evaluate(() => (window as any).harness.events)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const row = (key: string, selected = false): Node => ({
  kind: "row", key, testId: `row-${key}`, selected, onPress: `press-${key}` as any,
  children: [{ kind: "text", key: "t", role: "body", text: key.toUpperCase() }, { kind: "badge", key: "b", tone: "run", text: "run" }]
})
const list = (keys: ReadonlyArray<string>, selected?: string): Node =>
  ({ kind: "stack", key: "root", direction: "column", children: [{ kind: "list", key: "l", testId: "list", children: keys.map((k) => row(k, k === selected)) }] })

test.skipIf(!browser)("a keyed list reorders without recreating elements; removed nodes disappear", async () => {
  const { page, render, events } = await harness()
  try {
    await render(list(["a", "b", "c"]))
    await page.evaluate(() => {
      for (const li of document.querySelectorAll("[data-testid^=row-]")) (li as any).stamp = li.getAttribute("data-testid")
    })
    await render(list(["c", "a", "b"], "a"))
    const after = () => page.evaluate(() =>
      [...document.querySelectorAll("[data-testid=list] > li")].map((li) => [li.getAttribute("data-testid"), (li as any).stamp, li.getAttribute("aria-selected")])
    )
    expect(await after()).toEqual([["row-c", "row-c", "false"], ["row-a", "row-a", "true"], ["row-b", "row-b", "false"]])

    await render(list(["c", "b"]))
    expect(await after()).toEqual([["row-c", "row-c", "false"], ["row-b", "row-b", "false"]])
    expect(await page.getByTestId("row-a").count()).toBe(0)

    await page.getByTestId("row-b").click()
    expect(await events()).toEqual([{ handler: "press-b" }])
    expect(await page.getByTestId("row-c").evaluate((el) => el.querySelector(".badge.run")?.textContent)).toBe("run")

    // A split draws three regions as a grid.
    await render({ kind: "split", key: "s", sidebar: list(["x"]), main: { kind: "empty", key: "e", text: "Nothing" },
      detail: { kind: "text", key: "d", role: "mono", text: "detail" } })
    expect(await page.evaluate(() => {
      const split = document.querySelector(".split")!
      return [getComputedStyle(split).display, [...split.children].map((c) => c.className)]
    })).toEqual(["grid", ["slot sidebar", "slot main", "slot detail"]])
  } finally {
    await page.close()
  }
}, 30_000)

/** Polls until `read` gives `want`, or fails with the last value. */
const expect_ = async <A>(read: () => Promise<A>, want: A, within = 2_000) => {
  const deadline = Date.now() + within
  let last = await read()
  while (last !== want && Date.now() < deadline) {
    await Bun.sleep(25)
    last = await read()
  }
  expect(last).toBe(want)
}
