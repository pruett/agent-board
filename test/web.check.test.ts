/**
 * The acceptance scenario end to end on the web: a real board in this process (World), seeded as the
 * real roles (ui-scenario.ts); serve.ts runs ui-app's Shell through DomHost as the owner; Chromium
 * checks the inbox, the project tree and the thread, answers the owner's ask from the page, and sees a
 * request made through the CLI appear without a reload. Skips when Playwright's Chromium is missing.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Browser, Locator, Page } from "playwright"
import type { TaskId } from "@agent-board/protocol"
import { World } from "./support/cli-world.ts"
import { type Scenario, type ScenarioBoard, seedScenario, taskAsOwner } from "./support/ui-scenario.ts"

const web = join(import.meta.dir, "..", "apps", "web")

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
  console.warn(`web-check: SKIPPING the acceptance check; Playwright's Chromium is not available (${launched}). `
    + "Install it once with: cd apps/web && bunx playwright install chromium")
}

interface Served {
  readonly url: string
  readonly close: () => Promise<void>
}

/** Starts serve.ts on a free port with only the environment given (no HOME config, no .env). */
const serve = async (env: Record<string, string>): Promise<Served> => {
  const home = mkdtempSync(join(tmpdir(), "web-check-home-"))
  const child = Bun.spawn([process.execPath, "--no-env-file", join(web, "serve.ts"), "--port", "0"], {
    env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: home, ...env },
    stdout: "pipe",
    stderr: "pipe",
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
  return {
    url: text.match(/http:\/\/\S+\//)![0],
    close: async () => {
      child.kill()
      await child.exited
      rmSync(home, { recursive: true, force: true })
    },
  }
}

/** Polls until `read` gives `want`, or fails with the last value. */
const eventually = async <A>(read: () => Promise<A>, want: A, within = 10_000) => {
  const deadline = Date.now() + within
  let last = await read()
  while (last !== want && Date.now() < deadline) {
    await Bun.sleep(50)
    last = await read()
  }
  expect(last).toBe(want)
}

let w: World | undefined
let board: ScenarioBoard
let s: Scenario
let served: Served | undefined
let page: Page
const errors: Array<string> = []

beforeAll(async () => {
  if (!browser) return
  w = await new World("web-check", { projects: ["p"] }).setup()
  board = { url: w.board.url, tokens: w.settings().tokens, project: "p", machine: w.settings().machine }
  s = await seedScenario(board)
  served = await serve({ BOARD_URL: w.board.url, BOARD_TOKEN: w.settings().tokens.owner!, BOARD_PROJECTS: "p" })
  page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.on("pageerror", (e) => errors.push(String(e)))
  await page.goto(served.url)
  await page.getByTestId("inbox").waitFor()
  // Survives only if the page is never reloaded or navigated.
  await page.evaluate(() => ((window as any).__noReload = "kept"))
}, 120_000)

afterAll(async () => {
  await page?.close()
  await browser?.close()
  await served?.close()
  await w?.close()
})

const task = (scope: Locator | Page, id: TaskId | string) => scope.getByTestId(`task-${id}`)
const count = (l: Locator) => () => l.count()

test.skipIf(!browser)("the inbox: the owner's ask under Needs me, R1 and R2 under Running, R3 under Finished", async () => {
  const needs = page.getByTestId("needs-me")
  const running = page.getByTestId("running")
  const finished = page.getByTestId("finished")
  await eventually(count(task(needs, s.r2.ownerAsk)), 1)
  expect(await task(needs, s.r2.ownerAsk).textContent()).toContain(s.r2.question)
  expect(await task(needs, s.r2.ownerAsk).textContent()).toContain("orchestrator asks")

  await eventually(count(task(running, s.r1.request)), 1)
  await eventually(count(task(running, s.r2.request)), 1)
  expect(await task(running, s.r1.request).textContent()).toContain(s.r1.brief)
  expect(await task(running, s.r2.request).textContent()).toContain(s.r2.brief)
  // R2 shows where it is: project p, the lead's task.
  const where = task(running, s.r2.request).getByTestId(`where-${s.r2.request}`)
  await eventually(count(where), 1)
  expect(await where.textContent()).toBe("→ p · lead blocked")

  await eventually(count(task(finished, s.r3.request)), 1)
  expect(await task(finished, s.r3.request).textContent()).toContain(s.r3.result)
  expect(await task(finished, s.r3.request).locator(".badge.done").textContent()).toBe("completed")

  // Each request is in one section only.
  expect(await task(finished, s.r1.request).count()).toBe(0)
  expect(await task(running, s.r3.request).count()).toBe(0)

  mkdirSync(join(web, "check"), { recursive: true })
  await page.screenshot({ path: join(web, "check", "inbox.png"), fullPage: true })
}, 30_000)

test.skipIf(!browser)("project p: R2's lead task, and R3's completed subtree with done badges", async () => {
  await page.getByTestId("project-p").click()
  const tree = page.getByTestId("tree-p")
  await eventually(count(task(tree, s.r2.lead)), 1)
  expect(await task(tree, s.r2.lead).textContent()).toContain(`lead: ${s.r2.brief}`)
  for (const id of [s.r3.lead, s.r3.implementer]) {
    await eventually(count(task(tree, id)), 1)
    expect(await task(tree, id).locator(".badge.done").textContent()).toBe("completed")
  }
  expect(await task(tree, s.r3.implementer).textContent()).toContain("implementer")
}, 30_000)

test.skipIf(!browser)("answering the ask from the page readies the asker's task and clears Needs me, without reload", async () => {
  await page.getByTestId("inbox-nav").click()
  const needs = page.getByTestId("needs-me")
  await task(needs, s.r2.ownerAsk).click()
  const thread = page.getByTestId(`thread-${s.r2.ownerAsk}`)
  await eventually(count(thread.getByTestId("thread-brief")), 1)
  expect(await thread.getByTestId("thread-brief").textContent()).toBe(s.r2.question)

  const field = thread.getByTestId("answer")
  await field.click()
  await field.pressSequentially("Three times, 2 s apart", { delay: 0 })
  await thread.getByTestId("send-answer").click()

  // The asker's task (the lead's question, parked on the owner's ask) is ready on the board.
  await eventually(async () => (await taskAsOwner(board, s.r2.leadAsk)).state, "ready")
  expect((await taskAsOwner(board, s.r2.ownerAsk)).state).toBe("completed")
  await eventually(count(task(needs, s.r2.ownerAsk)), 0)
  expect(await page.evaluate(() => (window as any).__noReload)).toBe("kept")
}, 30_000)

test.skipIf(!browser)("a request made through the CLI appears under Running with no reload", async () => {
  const id = await w!.request("Fourth request")
  const row = task(page.getByTestId("running"), id)
  await eventually(count(row), 1)
  expect(await row.textContent()).toContain("Fourth request")
  expect(await page.evaluate(() => (window as any).__noReload)).toBe("kept")
  expect(errors).toEqual([])
}, 30_000)
