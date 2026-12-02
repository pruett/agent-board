/**
 * The Mac app end to end: build AgentBoard.app, launch it with `--driver <port>` and a core that runs the
 * runtime's Demo through PipeHost (apps/macos/core/demo.ts, from source), then drive it through contract
 * E's driver lines. The real core (Shell against a board) is checked in macos.check.test.ts.
 * Needs Swift (full Xcode) and a windowed session; skips without `swift`.
 */
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const ROOT = resolve(import.meta.dir, "..")
const MAC = join(ROOT, "apps/macos")
const APP = join(MAC, ".build/AgentBoard.app/Contents/MacOS/AgentBoard")
const SHOT = join(MAC, "check/demo.png")
const swift = Bun.which("swift")
if (!swift) console.warn("macos-host check skipped: `swift` is not on PATH (needs Xcode's toolchain)")

/** Newest modification time under these paths. */
const newest = (...paths: Array<string>): number =>
  Math.max(...paths.map((path) => {
    const stat = statSync(path, { throwIfNoEntry: false })
    if (!stat) return 0
    if (!stat.isDirectory()) return stat.mtimeMs
    return newest(...readdirSync(path).map((name) => join(path, name)))
  }))

/** Rebuilds only when a source is newer than the bundle, so a repeat run takes seconds. */
const ensureBuilt = () => {
  const built = statSync(APP, { throwIfNoEntry: false })?.mtimeMs ?? 0
  const sources = newest(join(MAC, "Sources"), join(MAC, "core"), join(MAC, "Package.swift"), join(MAC, "build.sh"), join(ROOT, "packages/ui-runtime/src"), join(ROOT, "packages/ui-app/src"), join(ROOT, "packages/protocol/src"))
  if (built > sources) return
  const build = Bun.spawnSync(["sh", join(MAC, "build.sh")], { cwd: ROOT, stdout: "pipe", stderr: "pipe" })
  expect(build.exitCode, build.stderr.toString() + build.stdout.toString()).toBe(0)
}

const freePort = () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  const port = server.port!
  server.stop(true)
  return port
}

/** One TCP connection to the driver; each command waits for its one reply line. */
const connect = async (port: number, deadline: number) => {
  const waiting: Array<(line: string) => void> = []
  let buffered = ""
  for (;;) {
    try {
      const socket = await Bun.connect({
        hostname: "127.0.0.1",
        port,
        socket: {
          data(_s, chunk) {
            buffered += chunk.toString()
            let at: number
            while ((at = buffered.indexOf("\n")) >= 0) {
              const line = buffered.slice(0, at)
              buffered = buffered.slice(at + 1)
              waiting.shift()?.(line)
            }
          },
        },
      })
      return {
        send: (command: object): Promise<any> =>
          new Promise((done) => {
            waiting.push((line) => done(JSON.parse(line)))
            socket.write(`${JSON.stringify(command)}\n`)
          }),
        close: () => socket.end(),
      }
    } catch (error) {
      if (Date.now() > deadline) throw error
      await Bun.sleep(100)
    }
  }
}

type Node = { kind: string; testId?: string; text?: string; value?: string; children?: Array<Node> }
const find = (node: Node | null, testId: string): Node | undefined => {
  if (!node) return undefined
  if (node.testId === testId) return node
  for (const child of node.children ?? []) {
    const found = find(child, testId)
    if (found) return found
  }
  return undefined
}

let app: ReturnType<typeof Bun.spawn> | undefined
afterAll(() => app?.kill())

test.skipIf(!swift)("Demo renders in AgentBoard.app and reacts to driver taps and typing", async () => {
  ensureBuilt()
  const token = `check-token-${crypto.randomUUID()}`
  const config = mkdtempSync(join(tmpdir(), "ab-macos-"))
  mkdirSync(join(config, "agent-board"))
  writeFileSync(join(config, "agent-board/config.json"), JSON.stringify({
    url: "http://127.0.0.1:9/api/board", machine: "check", tokens: { owner: token }, projects: ["check"],
  }))

  const core = join(config, "demo-core")
  writeFileSync(core, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${join(MAC, "core/demo.ts")}'\n`, { mode: 0o755 })

  const port = freePort()
  app = Bun.spawn([APP, "--driver", String(port)], {
    cwd: ROOT,
    env: {
      HOME: process.env.HOME ?? "",
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      XDG_CONFIG_HOME: config,
      AGENT_BOARD_CORE: core,
    },
    stdout: "inherit",
    stderr: "inherit",
  })
  const driver = await connect(port, Date.now() + 15_000)

  const tree = async (): Promise<Node | null> => (await driver.send({ t: "dump" })).tree
  const until = async (what: string, ok: (tree: Node | null) => boolean) => {
    const deadline = Date.now() + 5_000
    let last: Node | null = null
    while (Date.now() < deadline) {
      last = await tree()
      if (ok(last)) return last
      await Bun.sleep(50)
    }
    throw new Error(`timed out waiting for ${what}; last tree: ${JSON.stringify(last)}`)
  }
  const count = (t: Node | null) => find(t, "count")?.text

  const first = await until("the Demo tree", (t) => find(t, "demo") !== undefined)
  expect(count(first)).toBe("0")
  for (const id of ["dec", "inc", "reset", "toggle", "field"]) expect(find(first, id)).toBeDefined()

  // The token reached the core over stdin only: neither process shows it in arguments or environment.
  const cores = Bun.spawnSync(["pgrep", "-P", String(app.pid)]).stdout.toString().trim().split("\n").filter(Boolean)
  expect(cores.length).toBeGreaterThan(0)
  for (const pid of [String(app.pid), ...cores]) {
    const shown = Bun.spawnSync(["ps", "-E", "-ww", "-o", "command=", "-p", pid]).stdout.toString()
    expect(shown.length).toBeGreaterThan(0)
    expect(shown).not.toContain(token)
  }

  expect(await driver.send({ t: "tap", testId: "inc" })).toEqual({ ok: true })
  await until("count 1", (t) => count(t) === "1")
  expect(await driver.send({ t: "tap", testId: "inc" })).toEqual({ ok: true })
  await until("count 2", (t) => count(t) === "2")

  expect(await driver.send({ t: "type", testId: "field", text: "7" })).toEqual({ ok: true })
  const typed = await until("count 7", (t) => count(t) === "7")
  expect(find(typed, "field")?.value).toBe("7")

  expect((await driver.send({ t: "tap", testId: "nope" })).ok).toBe(false)

  await Bun.sleep(300) // let SwiftUI draw the last tree before the picture
  expect(await driver.send({ t: "screenshot", path: SHOT })).toEqual({ ok: true })
  expect(statSync(SHOT).size).toBeGreaterThan(1_000)

  // Real key events: they reach the core as onInput, and re-renders while focused keep the text and caret.
  await driver.send({ t: "tap", testId: "toggle" }) // the ticker re-renders every second
  await until("ticking", (t) => find(t, "toggle") !== undefined && JSON.stringify(t).includes('"Stop"'))
  expect(await driver.send({ t: "keys", testId: "field", text: "12" })).toMatchObject({ value: "12", caret: 2 })
  await until("count 12 from keystrokes", (t) => find(t, "field")?.value === "12")
  expect(await driver.send({ t: "keys", testId: "field", text: "←" })).toMatchObject({ value: "12", caret: 1 })
  await Bun.sleep(1_300) // at least one tick renders while the field is focused
  // Re-renders while the field is focused leave the user's text and caret alone.
  expect(await driver.send({ t: "keys", testId: "field", text: "" })).toMatchObject({ value: "12", caret: 1 })
  expect(await driver.send({ t: "keys", testId: "field", text: "3" })).toMatchObject({ value: "132", caret: 2 })
  await until("the core saw the typed value", (t) => find(t, "field")?.value === "132")
  // A tree that reflects every event sent (processed caught up) carries the core's value into the
  // focused field: here the core's 99 from a driver event the field itself never typed.
  expect(await driver.send({ t: "type", testId: "field", text: "99" })).toEqual({ ok: true })
  await until("the core's value 99", (t) => find(t, "field")?.value === "99")
  await Bun.sleep(200)
  expect(await driver.send({ t: "keys", testId: "field", text: "" })).toMatchObject({ value: "99" })
  await driver.send({ t: "tap", testId: "toggle" })

  expect(await driver.send({ t: "quit" })).toEqual({ ok: true })
  driver.close()
  const exited = await Promise.race([app.exited, Bun.sleep(5_000).then(() => "timeout" as const)])
  expect(exited).not.toBe("timeout")
  // The core went with it.
  for (const pid of cores) expect(Bun.spawnSync(["kill", "-0", pid]).exitCode).not.toBe(0)
  app = undefined
}, 60_000)
