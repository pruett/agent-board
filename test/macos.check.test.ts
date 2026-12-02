/**
 * The acceptance scenario on the Mac: a real board (World) seeded by the real roles, AgentBoard.app
 * launched with `--driver` and XDG_CONFIG_HOME at the world's config (the file `agent-board init` and
 * `tokens mint` wrote), its bundled core running Shell against the board. The driver checks the three
 * inbox places, the project tree, the ask's thread, answering from the app, a CLI request arriving live,
 * and the composer clearing after Send. Screenshots go to apps/macos/check/. Skips without `swift`.
 */
import { afterAll, expect, test } from "bun:test"
import { Effect } from "effect"
import { Claims, Talk } from "@agent-board/protocol"
import { readdirSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { World } from "./support/cli-world.ts"
import { asRole, seedScenario, stateOf } from "./support/ui-scenario-macos.ts"

const ROOT = resolve(import.meta.dir, "..")
const MAC = join(ROOT, "apps/macos")
const APP = join(MAC, ".build/AgentBoard.app/Contents/MacOS/AgentBoard")
const SHOTS = join(MAC, "check")
const swift = Bun.which("swift")
if (!swift) console.warn("macos check skipped: `swift` is not on PATH (needs Xcode's toolchain)")

const newest = (...paths: Array<string>): number =>
  Math.max(...paths.map((path) => {
    const stat = statSync(path, { throwIfNoEntry: false })
    if (!stat) return 0
    if (!stat.isDirectory()) return stat.mtimeMs
    return newest(...readdirSync(path).map((name) => join(path, name)))
  }))

/** The bundle bakes in the core, so any source it compiles from triggers a rebuild. */
const ensureBuilt = () => {
  const built = statSync(APP, { throwIfNoEntry: false })?.mtimeMs ?? 0
  const sources = newest(join(MAC, "Sources"), join(MAC, "core"), join(MAC, "Package.swift"), join(MAC, "build.sh"),
    ...["ui-runtime", "ui-app", "protocol"].map((p) => join(ROOT, "packages", p, "src")))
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

const connect = async (port: number, deadline: number) => {
  const waiting: Array<(line: string) => void> = []
  const decoder = new TextDecoder()
  let buffered = ""
  for (;;) {
    try {
      const socket = await Bun.connect({
        hostname: "127.0.0.1",
        port,
        socket: {
          data(_s, chunk) {
            buffered += decoder.decode(chunk, { stream: true })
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

type Node = {
  kind: string
  testId?: string
  text?: string
  label?: string
  value?: string
  children?: Array<Node>
  sidebar?: Node
  main?: Node
  detail?: Node
}
const kids = (n: Node): Array<Node> => [...(n.children ?? []), ...[n.sidebar, n.main, n.detail].filter((x): x is Node => !!x)]
const find = (node: Node | null | undefined, testId: string): Node | undefined => {
  if (!node) return undefined
  if (node.testId === testId) return node
  for (const child of kids(node)) {
    const found = find(child, testId)
    if (found) return found
  }
  return undefined
}
/** Every text under a node, in order. */
const texts = (node: Node | undefined): Array<string> =>
  node ? [...(node.text !== undefined ? [node.text] : []), ...kids(node).flatMap(texts)] : []

let world: World | undefined
let app: ReturnType<typeof Bun.spawn> | undefined
afterAll(async () => {
  app?.kill()
  await world?.close()
})

// On hold since 2026-12-02: the owner now works in main by thread (👀, a task in #orchestrator, questions
// and results as replies) and watches the board in VB's inspector. AgentBoard.app still shows the old
// flow (requests and questions as tasks in main); this check comes back when the app follows the new one.
test.skip("the owner's inbox, tree, thread, answer and live request in AgentBoard.app", async () => {
  if (!swift) return
  ensureBuilt()
  const w = world = await new World("macos-check", { projects: ["p"] }).setup()
  const s = await seedScenario(w)
  const token = w.settings().tokens.owner!
  expect(token.length).toBeGreaterThan(20)

  const port = freePort()
  app = Bun.spawn([APP, "--driver", String(port)], {
    cwd: ROOT,
    env: { HOME: w.env.HOME!, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, XDG_CONFIG_HOME: w.env.XDG_CONFIG_HOME! },
    stdout: "pipe",
    stderr: "pipe",
  })
  const logs = Promise.all([new Response(app.stdout as ReadableStream).text(), new Response(app.stderr as ReadableStream).text()])
  const driver = await connect(port, Date.now() + 15_000)
  const dump = async (): Promise<Node | null> => (await driver.send({ t: "dump" })).tree
  const until = async (what: string, ok: (tree: Node | null) => boolean, ms = 10_000) => {
    const deadline = Date.now() + ms
    let last: Node | null = null
    while (Date.now() < deadline) {
      last = await dump()
      if (ok(last)) return last
      await Bun.sleep(100)
    }
    throw new Error(`timed out waiting for ${what}; last tree: ${JSON.stringify(last)}`)
  }
  const shot = async (name: string) => {
    await Bun.sleep(400) // let SwiftUI draw the last tree
    expect(await driver.send({ t: "screenshot", path: join(SHOTS, name) })).toEqual({ ok: true })
    expect(statSync(join(SHOTS, name)).size).toBeGreaterThan(1_000)
  }
  const section = (t: Node | null, id: string) => find(t, id)
  const has = (t: Node | null, sectionId: string, task: string) => find(section(t, sectionId), `task-${task}`) !== undefined

  try {
    // The inbox: the ask under Needs me, R1 and R2 under Running (R2 naming p), R3 under Finished with its result.
    const inbox = await until("the seeded inbox", (t) =>
      has(t, "needs-me", s.ownerAsk) && has(t, "running", s.r1) && has(t, "running", s.r2) && has(t, "finished", s.r3)
      && find(t, `where-${s.r2}`) !== undefined)
    expect(has(inbox, "needs-me", s.r1) || has(inbox, "needs-me", s.r2)).toBe(false)
    expect(has(inbox, "running", s.r3) || has(inbox, "finished", s.r1)).toBe(false)
    expect(find(inbox, `where-${s.r2}`)?.text).toContain(`→ ${s.project} · lead`)
    expect(texts(find(inbox, `task-${s.r3}`))).toContain(s.result3)
    expect(texts(find(inbox, `task-${s.ownerAsk}`)).join(" ")).toContain("orchestrator asks")

    // The token reached the core over stdin only: neither process shows it in arguments or environment.
    const cores = Bun.spawnSync(["pgrep", "-P", String(app.pid)]).stdout.toString().trim().split("\n").filter(Boolean)
    expect(cores.length).toBeGreaterThan(0)
    for (const pid of [String(app.pid), ...cores]) {
      const shown = Bun.spawnSync(["ps", "-E", "-ww", "-o", "command=", "-p", pid]).stdout.toString()
      expect(shown.length).toBeGreaterThan(0)
      expect(shown).not.toContain(token)
    }
    await shot("inbox.png")

    // Project p: R2's lead task, and R3's completed subtree (lead and implementer under it).
    expect(await driver.send({ t: "tap", testId: `project-${s.project}` })).toEqual({ ok: true })
    const tree = await until("p's tree", (t) => find(t, `tree-${s.project}`) !== undefined && find(t, `task-${s.lead2}`) !== undefined)
    const projectTree = find(tree, `tree-${s.project}`)
    for (const id of [s.lead2, s.lead3, s.impl3]) expect(find(projectTree, `task-${id}`)).toBeDefined()
    expect(texts(find(projectTree, `task-${s.lead3}`))).toContain("completed")
    expect(texts(find(projectTree, `task-${s.impl3}`))).toContain("completed")
    expect(texts(find(projectTree, `task-${s.lead2}`))).toContain("lead")
    await shot("tree.png")

    // Back to the inbox; the ask's thread shows the question and the answer composer.
    expect(await driver.send({ t: "tap", testId: "inbox-nav" })).toEqual({ ok: true })
    await until("the inbox again", (t) => has(t, "needs-me", s.ownerAsk))
    expect(await driver.send({ t: "tap", testId: `task-${s.ownerAsk}` })).toEqual({ ok: true })
    const thread = await until("the ask's thread", (t) => find(t, "thread-brief") !== undefined && find(t, "answer") !== undefined)
    expect(find(thread, "thread-brief")?.text).toBe(s.question)
    expect(find(thread, "thread-title")?.text).toContain(`#${s.ownerAsk} ask`)
    await shot("thread.png")

    // Answer from the app: the ask closes, and the task that asked it (the lead's question, which the
    // orchestrator holds) is ready on the board within 10 s; the ask leaves Needs me.
    expect(await driver.send({ t: "type", testId: "answer", text: "Postgres" })).toEqual({ ok: true })
    expect(await driver.send({ t: "tap", testId: "send-answer" })).toEqual({ ok: true })
    const deadline = Date.now() + 10_000
    while ((await stateOf(w, s.leadAsk)) !== "ready") {
      if (Date.now() > deadline) throw new Error(`#${s.leadAsk} not ready 10 s after the answer`)
      await Bun.sleep(100)
    }
    expect(await stateOf(w, s.ownerAsk)).toBe("completed")
    const answered = await until("the ask gone from Needs me", (t) => find(t, "needs-me") !== undefined && !has(t, "needs-me", s.ownerAsk))
    expect(texts(find(answered, "messages")).join("\n")).toContain("Postgres")
    await shot("answered.png")

    // The orchestrator passes the answer down, as its runner's session would: the lead's task is ready.
    await asRole(w, "orchestrator", Claims.use((c) => c.next(["orchestrator"])))
    await asRole(w, "orchestrator", Talk.use((t) => t.answer(s.leadAsk, "Postgres")), { task: s.leadAsk })
    expect(await stateOf(w, s.lead2)).toBe("ready")

    // A request made through the CLI shows under Running with no reload.
    const fourth = await w.request("Fourth request")
    await until("the CLI request under Running", (t) => has(t, "running", fourth))

    // The composer clears after Send, even while focused: the render carries processed >= dispatched.
    expect(await driver.send({ t: "keys", testId: "request", text: "Fifth request" })).toMatchObject({ value: "Fifth request" })
    await until("the typed request in the core", (t) => find(t, "request")?.value === "Fifth request")
    expect(await driver.send({ t: "tap", testId: "send-request" })).toEqual({ ok: true })
    await until("the sent request under Running", (t) =>
      texts(section(t, "running")).includes("Fifth request") && find(t, "request")?.value === "")
    await Bun.sleep(200)
    expect(await driver.send({ t: "keys", testId: "request", text: "" })).toMatchObject({ value: "" })

    expect(await driver.send({ t: "quit" })).toEqual({ ok: true })
    driver.close()
    const exited = await Promise.race([app.exited, Bun.sleep(5_000).then(() => "timeout" as const)])
    expect(exited).not.toBe("timeout")
    for (const pid of cores) expect(Bun.spawnSync(["kill", "-0", pid]).exitCode).not.toBe(0)
    app = undefined
  } finally {
    driver.close()
    app?.kill()
    await app?.exited
    const [stdout, stderr] = await logs
    expect(stdout + stderr).not.toContain(token)
  }
  expect(await w.tokenLeaks()).toEqual([])
}, 120_000)
