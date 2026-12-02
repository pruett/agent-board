import { expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import * as PipeHost from "../apps/macos/core/PipeHost.ts"
import type { HostEvent, Node } from "@agent-board/ui-runtime"

const ROOT = resolve(import.meta.dir, "..")
const APP = join(ROOT, "apps/macos/.build/AgentBoard.app/Contents/MacOS/AgentBoard")
const scratch = mkdtempSync(join(tmpdir(), "macos-host-check-"))
const token = `macos-check-${crypto.randomUUID()}`
const config = { t: "config", boardUrl: "http://127.0.0.1:9/unused", token, machine: "check", projects: ["check"] }
const line = (value: unknown) => JSON.stringify(value) + "\n"
const pause = (ms: number) => Bun.sleep(ms)
const textNode = (text: string): Node => ({ kind: "text", key: "text", role: "body", text, testId: "text" })
const within = async <T>(promise: Promise<T>, ms = 2000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`deadline exceeded (${ms} ms)`)), ms)
    })])
  } finally { clearTimeout(timer) }
}
const waitFor = async (predicate: () => boolean | Promise<boolean>, ms = 5000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) { if (await predicate()) return; await pause(30) }
  throw new Error("condition did not become true before deadline")
}

function inbox<T>() {
  let controller: ReadableStreamDefaultController<T> | undefined
  const stream = new ReadableStream<T>({ start(c) { controller = c } })
  return { stream, push: (value: T) => controller?.enqueue(value), end: () => controller?.close() }
}

const core = () => {
  const child = Bun.spawn([process.execPath, "--no-env-file", "apps/macos/core/main.ts"], {
    cwd: ROOT, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  })
  let stdout = "", stderr = ""
  const drain = async (stream: ReadableStream<Uint8Array>, add: (s: string) => void) => {
    const decoder = new TextDecoder()
    for await (const bytes of stream) add(decoder.decode(bytes, { stream: true }))
    add(decoder.decode())
  }
  const drained = Promise.all([drain(child.stdout, (s) => { stdout += s }), drain(child.stderr, (s) => { stderr += s })])
  return {
    child, stdout: () => stdout, stderr: () => stderr,
    send: async (s: string) => { child.stdin.write(s); await child.stdin.flush() },
    done: async () => { const code = await within(child.exited); await drained; return code },
    close: async () => { child.kill(); await child.exited; await drained },
  }
}

test("PipeHost renders a UTF-8 line larger than 64 KB and emits title", async () => {
  const input = inbox<string>()
  const written: string[] = []
  const tree = textNode("🐈漢字".repeat(30000))
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const pipe = yield* PipeHost.make(input.stream, (s) => written.push(s))
    const mounted = yield* pipe.host.mount(() => {})
    yield* mounted.render(tree, { processed: 3 })
    yield* pipe.title("Title ✓")
    input.end()
    yield* pipe.stopped
  })))
  expect(Buffer.byteLength(written[0] ?? "")).toBeGreaterThan(65536)
  expect(written.map((s) => JSON.parse(s))).toEqual([{ t: "render", tree, processed: 3 }, { t: "title", text: "Title ✓" }])
})

test("PipeHost dispatches two events in one chunk and a UTF-8 event split across chunks", async () => {
  const input = inbox<Uint8Array>()
  const events: HostEvent[] = []
  const bytes = new TextEncoder().encode(line({ t: "event", handler: "split", payload: { value: "🐈" } }))
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const pipe = yield* PipeHost.make(PipeHost.lines(input.stream), () => {})
    yield* pipe.host.mount((event) => events.push(event))
    input.push(new TextEncoder().encode(line({ t: "event", handler: "one" }) + line({ t: "event", handler: "two" })))
    const at = bytes.indexOf(0xf0) + 2
    input.push(bytes.slice(0, at))
    yield* Effect.sleep(20)
    input.push(bytes.slice(at))
    input.end()
    yield* pipe.stopped
  })))
  expect(events).toEqual([{ handler: "one" }, { handler: "two" }, { handler: "split", payload: { value: "🐈" } }])
})

for (const end of ["stop", "EOF"] as const) test(`core ${end} exits 0 within 2 seconds`, async () => {
  const c = core()
  try {
    await c.send(line(config))
    await waitFor(() => c.stdout().includes('"render"'))
    if (end === "stop") await c.send(line({ t: "stop" }))
    else c.child.stdin.end()
    expect(await c.done()).toBe(0)
  } finally { await c.close() }
})

test("core skips malformed JSON, ignores a second config, and keeps stdout on protocol", async () => {
  const c = core()
  try {
    await c.send(line(config))
    await waitFor(() => c.stdout().includes('"render"'))
    await c.send("bad-json\n" + line({ ...config, token: "replacement", machine: "replacement" }))
    await waitFor(() => c.stderr().includes("not JSON"))
    expect(c.child.exitCode).toBeNull()
    // Shell keeps rendering on its own (its queries fail against this unused URL), so stdout may grow;
    // what must hold is that every line is protocol (below) and the second config changed nothing.
    expect(c.stdout() + c.stderr()).not.toContain("replacement")
    await c.send(line({ t: "stop" }))
    expect(await c.done()).toBe(0)
    for (const s of c.stdout().trim().split("\n")) expect(["render", "title"]).toContain(JSON.parse(s).t)
    expect(c.stdout() + c.stderr()).not.toContain(token)
  } finally { await c.close() }
})

test("core rejects a non-config first line", async () => {
  const c = core()
  try {
    await c.send(line({ t: "event", handler: "early" }))
    expect(await c.done()).not.toBe(0)
    expect(c.stderr()).toContain("expected a config line")
  } finally { await c.close() }
})

test("malformed config input must not log the configured token", async () => {
  const c = core()
  try {
    await c.send(line(config))
    await waitFor(() => c.stdout().includes('"render"'))
    await c.send(JSON.stringify(config).slice(0, -1) + "\n")
    await waitFor(() => c.stderr().includes("not JSON"))
    await c.send(line({ t: "stop" }))
    expect(await c.done()).toBe(0)
    expect(c.stdout()).not.toContain(token)
    expect(c.stderr(), "token leaked in the malformed-config diagnostic").not.toContain(token)
  } finally { await c.close() }
})

test("a malformed first config line ends the core without logging the line or its token", async () => {
  for (const bad of [JSON.stringify(config).slice(0, -1), `{"t":"config","token":"${token}",}`, `${token} not json`]) {
    const c = core()
    try {
      await c.send(bad + "\n")
      expect(await c.done()).toBe(1)
      expect(c.stderr()).toContain(`the config line is not JSON (${bad.length} characters)`)
      expect(c.stdout() + c.stderr(), "token leaked in the malformed-config diagnostic").not.toContain(token)
      expect(c.stderr()).not.toContain(token.slice(-12))
    } finally { await c.close() }
  }
})

const freePort = () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  const port = server.port!
  server.stop(true)
  return port
}
let nativeAvailable = Boolean(Bun.which("swift")) && existsSync(APP)
try { freePort() } catch (error) { nativeAvailable = false; console.warn(`native driver checks unavailable: ${error}`) }

// Same JSON-lines driver connection as the existing check, with a deadline on every reply.
const connect = async (port: number) => {
  const waiting: Array<(s: string) => void> = []
  let buffered = ""
  // One decoder for the connection: a reply over 64 KB arrives in chunks that may split a UTF-8 character.
  const decoder = new TextDecoder()
  const deadline = Date.now() + 10000
  for (;;) {
    try {
      const socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: {
        data(_socket, bytes) {
          buffered += decoder.decode(bytes, { stream: true })
          let at: number
          while ((at = buffered.indexOf("\n")) >= 0) {
            const s = buffered.slice(0, at); buffered = buffered.slice(at + 1); waiting.shift()?.(s)
          }
        }, error() {},
      } })
      return {
        send: (command: object): Promise<unknown> => within(new Promise<string>((done) => {
          waiting.push(done); socket.write(line(command))
        })).then((s) => JSON.parse(s)),
        close: () => socket.end(),
      }
    } catch (error) { if (Date.now() > deadline) throw error; await pause(100) }
  }
}

const fixtureSource = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const dir = import.meta.dir;
writeFileSync(dir + "/pid", String(process.pid));
let previous = "";
function render() {
  const next = readFileSync(dir + "/tree.json", "utf8");
  if (next !== previous) { previous = next; process.stdout.write(JSON.stringify({t:"render",tree:JSON.parse(next)}) + "\\n"); }
}
let first = true;
let timer;
let buffered = "";
for await (const chunk of Bun.stdin.stream()) {
  buffered += new TextDecoder().decode(chunk);
  let at;
  while ((at = buffered.indexOf("\\n")) >= 0) {
    const s = buffered.slice(0, at); buffered = buffered.slice(at + 1);
    appendFileSync(dir + "/received.jsonl", s + "\\n");
    const message = JSON.parse(s);
    if (first) { first = false; process.stdout.write(JSON.stringify({t:"title",text:"Adversarial wire title ✓"}) + "\\n"); render(); timer = setInterval(render, 30); }
    if (message.t === "stop") process.exit(0);
  }
}
clearInterval(timer);
`

async function native(initial: object, run: (h: {
  send: (command: object) => Promise<unknown>
  render: (tree: object) => Promise<void>
  received: () => string[]
  app: ReturnType<typeof Bun.spawn>
  dir: string
}) => Promise<void>) {
  const dir = mkdtempSync(join(scratch, "native-"))
  mkdirSync(join(dir, "agent-board"))
  writeFileSync(join(dir, "agent-board/config.json"), JSON.stringify({ url: config.boardUrl, machine: config.machine, tokens: { owner: token }, projects: config.projects }))
  writeFileSync(join(dir, "tree.json"), JSON.stringify(initial))
  writeFileSync(join(dir, "fixture.ts"), fixtureSource)
  writeFileSync(join(dir, "core"), `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${join(dir, "fixture.ts")}'\n`, { mode: 0o755 })
  const port = freePort()
  const app = Bun.spawn([APP, "--driver", String(port)], {
    cwd: ROOT, env: { HOME: process.env.HOME ?? "", PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, XDG_CONFIG_HOME: dir, AGENT_BOARD_CORE: join(dir, "core") },
    stdout: "pipe", stderr: "pipe",
  })
  const stdout = new Response(app.stdout).text(), stderr = new Response(app.stderr).text()
  let driver: Awaited<ReturnType<typeof connect>> | undefined
  try {
    driver = await connect(port)
    const send = driver.send
    // Object key order is immaterial to the wire.
    await waitFor(async () => { const d = await send({ t: "dump" }); return typeof d === "object" && d !== null && "tree" in d && d.tree !== null })
    await run({ send, render: async (tree) => {
      writeFileSync(join(dir, "tree.json"), JSON.stringify(tree))
      await waitFor(async () => {
        const reply = await send({ t: "dump" })
        try { expect(reply).toEqual({ tree }); return true } catch { return false }
      })
      await pause(200)
    }, received: () => existsSync(join(dir, "received.jsonl")) ? readFileSync(join(dir, "received.jsonl"), "utf8").trim().split("\n") : [], app, dir })
    expect(await send({ t: "quit" })).toEqual({ ok: true })
    expect(await within(app.exited, 3000)).toBe(0)
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"))
    const remaining = Bun.spawnSync(["pgrep", "-f", join(dir, "fixture.ts")])
    if (remaining.exitCode === 2 || remaining.exitCode === 3) console.warn("pgrep unavailable: " + remaining.stderr.toString())
    else expect(remaining.stdout.toString().trim().split("\n")).not.toContain(String(pid))
  } finally {
    driver?.close()
    app.kill(); await app.exited
    const pidFile = join(dir, "pid")
    if (existsSync(pidFile)) { try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL") } catch {} }
    const logs = (await stdout) + (await stderr)
    writeFileSync(join(dir, "app.log"), logs)
    expect(logs).not.toContain(token)
  }
}

const field = { kind: "field", key: "field", testId: "field", value: "12", onInput: "input" }
const root = { kind: "stack", key: "root", direction: "column", children: [field, { kind: "text", key: "sibling", role: "body", text: "before" }] }

// Exercise the real private Driver.handle in its own file, without opening a window or TCP listener.
// Only the Observation annotation is removed from the scratch copy of Sidecar.swift: the sandbox
// cannot run Swift's macro plugin. Driver, Sidecar and AppModel method bodies are unchanged.
let swiftHarness: Promise<string> | undefined
const compileHarness = () => swiftHarness ??= (async () => {
  const source = join(ROOT, "apps/macos/Sources/AgentBoard")
  const driverSource = readFileSync(join(source, "Driver.swift"), "utf8")
  writeFileSync(join(scratch, "Driver.swift"), driverSource + `
extension Driver {
    func checkCommand(_ command: [String: Any]) -> [String: Any] {
        handle(try! JSONSerialization.data(withJSONObject: command))
    }
}
@main struct DriverHarness {
    @MainActor static func main() async throws {
        let dir = ProcessInfo.processInfo.environment["CHECK_DIR"]!
        let model = AppModel()
        model.start()
        defer { model.sidecar.stop() }
        for _ in 0..<100 {
            if model.tree != nil && model.title == "Adversarial wire title ✓" { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        let driver = Driver(model: model)
        let commands = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: dir + "/commands.json"))) as! [[String: Any]]
        var replies: [[String: Any]] = []
        for command in commands {
            if let tree = command["_replaceTree"] {
                try JSONSerialization.data(withJSONObject: tree).write(to: URL(fileURLWithPath: dir + "/tree.json"), options: .atomic)
                try await Task.sleep(for: .milliseconds(200))
            } else {
                replies.append(driver.checkCommand(command))
            }
        }
        try await Task.sleep(for: .milliseconds(100))
        let reply: [String: Any] = ["title": model.title, "replies": replies, "pid": model.sidecar.pid ?? -1]
        print(String(data: try JSONSerialization.data(withJSONObject: reply), encoding: .utf8)!)
    }
}
`)
  writeFileSync(join(scratch, "Sidecar.swift"), readFileSync(join(source, "Sidecar.swift"), "utf8").replace("@MainActor @Observable", "@MainActor"))
  const binary = join(scratch, "driver-harness")
  const compile = Bun.spawn(["/usr/bin/swiftc", "-parse-as-library", "-o", binary, join(scratch, "Driver.swift"), join(scratch, "Sidecar.swift"), join(source, "Tree.swift"), join(source, "Config.swift")], {
    env: { ...process.env, CLANG_MODULE_CACHE_PATH: join(scratch, "clang-cache") }, stdout: "pipe", stderr: "pipe",
  })
  const out = new Response(compile.stdout).text(), err = new Response(compile.stderr).text()
  try { expect(await within(compile.exited, 60000), (await out) + (await err)).toBe(0) }
  finally { compile.kill(); await compile.exited }
  return binary
})()

async function swiftWire(tree: object, commands: object[]) {
  const binary = await compileHarness()
  const dir = mkdtempSync(join(scratch, "swift-wire-"))
  mkdirSync(join(dir, "agent-board"))
  writeFileSync(join(dir, "agent-board/config.json"), JSON.stringify({ url: config.boardUrl, machine: config.machine, tokens: { owner: token }, projects: config.projects }))
  writeFileSync(join(dir, "tree.json"), JSON.stringify(tree))
  writeFileSync(join(dir, "commands.json"), JSON.stringify(commands))
  writeFileSync(join(dir, "fixture.ts"), fixtureSource)
  writeFileSync(join(dir, "core"), `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${join(dir, "fixture.ts")}'\n`, { mode: 0o755 })
  const child = Bun.spawn([binary], { env: { ...process.env, AGENT_BOARD_CORE: join(dir, "core"), XDG_CONFIG_HOME: dir, CHECK_DIR: dir }, stdout: "pipe", stderr: "pipe" })
  const out = new Response(child.stdout).text(), err = new Response(child.stderr).text()
  try {
    expect(await within(child.exited, 5000)).toBe(0)
    const stdout = await out, stderr = await err
    expect(stdout + stderr).not.toContain(token)
    expect(stderr).toBe("")
    const result: unknown = JSON.parse(stdout)
    const received: unknown[] = readFileSync(join(dir, "received.jsonl"), "utf8").trim().split("\n").map((s) => JSON.parse(s))
    expect(received[0]).toEqual(config)
    expect(received.filter((m) => typeof m === "object" && m !== null && "t" in m && m.t === "config")).toHaveLength(1)
    expect(received.at(-1)).toEqual({ t: "stop" })
    const sidecarPid = Number(readFileSync(join(dir, "pid"), "utf8"))
    let alive = false
    try { process.kill(sidecarPid, 0); alive = true } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error
    }
    expect(alive, "sidecar remained after the harness called stop").toBe(false)
    return { result, received }
  } finally {
    child.kill(); await child.exited
    const pidFile = join(dir, "pid")
    if (existsSync(pidFile)) { try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL") } catch {} }
  }
}

test.skipIf(!Bun.which("swift"))("Swift wire preserves every kind, large render, keyed reorder, title, and first-only config", async () => {
  const list = { kind: "list", key: "list", children: ["a", "b", "c"].map((key) => ({ kind: "row", key, onPress: key, selected: key === "a", children: [{ kind: "text", key: key + "text", role: "mono", text: key }] })) }
  const tree = { kind: "split", key: "split", sidebar: list, main: { kind: "stack", key: "main", direction: "column", gap: 4, children: [field, { kind: "button", key: "button", label: "press", onPress: "press", disabled: false }, ...["wait", "run", "done", "fail", "ask"].map((tone) => ({ kind: "badge", key: tone, tone, text: tone })), { kind: "empty", key: "empty", text: "empty" }, textNode("漢".repeat(70000))] } }
  const reordered = { ...tree, sidebar: { ...list, children: [...list.children].reverse() } }
  const { result } = await swiftWire(tree, [{ t: "dump" }, { _replaceTree: reordered }, { t: "dump" }, { t: "tap", testId: "unknown" }])
  expect(result).toMatchObject({ title: "Adversarial wire title ✓", replies: [{ tree }, { tree: reordered }, { ok: false, error: expect.any(String) }] })
}, 70000)

test.skipIf(!Bun.which("swift"))("Swift driver must not dispatch a disabled button", async () => {
  const tree = { kind: "button", key: "disabled", testId: "disabled", label: "Disabled", disabled: true, onPress: "disabled-handler" }
  const { received } = await swiftWire(tree, [{ t: "tap", testId: "disabled" }])
  expect(received.filter((m) => typeof m === "object" && m !== null && "t" in m && m.t === "event"), "disabled button dispatched an event").toEqual([])
}, 70000)

test.skipIf(!nativeAvailable)("Swift preserves all kinds, badge tones, split without detail, >64 KB render and keyed list order", async () => {
  const tones = ["wait", "run", "done", "fail", "ask"]
  const list = { kind: "list", key: "list", children: ["a", "b", "c"].map((key) => ({ kind: "row", key, onPress: key, selected: key === "a", children: [{ kind: "text", key: key + "text", role: "mono", text: key }] })) }
  const all = { kind: "split", key: "split", sidebar: list, main: { kind: "stack", key: "main", direction: "column", gap: 4, children: [field, { kind: "button", key: "button", label: "press", onPress: "press", disabled: true }, ...tones.map((tone) => ({ kind: "badge", key: tone, tone, text: tone })), { kind: "empty", key: "empty", text: "empty" }, textNode("漢".repeat(70000))] } }
  await native(all, async (h) => {
    expect(await h.send({ t: "dump" })).toEqual({ tree: all })
    await h.render({ ...all, sidebar: { ...list, children: [...list.children].reverse() } })
    expect(await h.send({ t: "screenshot", path: join(h.dir, "title-and-tree.png") })).toEqual({ ok: true })
    console.info("title screenshot: " + join(h.dir, "title-and-tree.png"))
    const inputs = h.received().map((s) => JSON.parse(s))
    expect(inputs[0]).toEqual(config)
    expect(inputs.filter((m) => m.t === "config")).toHaveLength(1)
    const pid = Number(readFileSync(join(h.dir, "pid"), "utf8"))
    for (const processId of [h.app.pid, pid]) {
      const ps = Bun.spawnSync(["ps", "-E", "-ww", "-o", "command=", "-p", String(processId)])
      expect(ps.exitCode, ps.stderr.toString()).toBe(0)
      expect(ps.stdout.toString()).not.toContain(token)
    }
  })
}, 20000)

test.skipIf(!nativeAvailable)("disabled button ignores driver tap", async () => {
  await native({ kind: "button", key: "disabled", testId: "disabled", label: "disabled", onPress: "disabled-handler", disabled: true }, async (h) => {
    await h.send({ t: "tap", testId: "disabled" })
    await pause(200)
    expect(h.received().map((s) => JSON.parse(s)).filter((m) => m.t === "event"), "disabled button dispatched an event").toEqual([])
  })
}, 20000)

test.skipIf(!nativeAvailable)("unknown tap returns an error; screenshot makes its directory", async () => {
  await native(root, async (h) => {
    expect(await h.send({ t: "tap", testId: "unknown" })).toMatchObject({ ok: false, error: expect.any(String) })
    // The driver creates the screenshot's directory (the checks write into apps/macos/check/).
    expect(await h.send({ t: "screenshot", path: join(h.dir, "missing", "image.png") })).toEqual({ ok: true })
    expect(existsSync(join(h.dir, "missing", "image.png"))).toBe(true)
  })
}, 20000)

test.skipIf(!nativeAvailable)("focused field survives changed value and sibling kind under the same keys", async () => {
  await native(root, async (h) => {
    // Focusing selects the whole text, so ← puts the caret at the start.
    expect(await h.send({ t: "keys", testId: "field", text: "←" })).toMatchObject({ value: "12", caret: 0 })
    expect(await h.send({ t: "type", testId: "field", text: "99" })).toEqual({ ok: true })
    // This core sends no `processed`, so the app never knows it caught up: the focused field keeps its text.
    await h.render({ ...root, children: [{ ...field, value: "99" }, { kind: "badge", key: "sibling", tone: "done", text: "after" }] })
    expect(await h.send({ t: "keys", testId: "field", text: "" })).toMatchObject({ value: "12", caret: 0 })
    expect(await h.send({ t: "keys", testId: "field", text: "3" })).toMatchObject({ value: "312", caret: 1 })
    await pause(100)
    expect(h.received().map((s) => JSON.parse(s))).toContainEqual({ t: "event", handler: "input", payload: { value: "312" } })
  })
}, 20000)

test("source boundaries contain no protocol import or DOM dependency", () => {
  for (const [pattern, path] of [["@agent-board/protocol", "apps/macos"], ["document\\|window\\.", "apps/macos/core"]]) {
    // -I: the built core under .build (gitignored) bundles ui-app, which uses the protocol; only source counts.
    const result = Bun.spawnSync(["grep", "-rnI", pattern!, path!], { cwd: ROOT })
    expect(result.stdout.toString()).toBe("")
    expect(result.exitCode).toBe(1)
  }
})

test("new app/core crash reports do not contain the token", () => {
  const dir = join(process.env.HOME ?? "", "Library/Logs/DiagnosticReports")
  if (!existsSync(dir)) return
  const started = statSync(scratch).birthtimeMs
  for (const name of readdirSync(dir)) {
    if (!/AgentBoard|agent-board-core/.test(name)) continue
    const path = join(dir, name)
    if (statSync(path).mtimeMs >= started && statSync(path).isFile()) expect(readFileSync(path, "utf8")).not.toContain(token)
  }
})

const branch = Bun.spawnSync(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd: ROOT }).stdout.toString().trim()

test("pristine local clone builds with Bun and Swift plus system tools on PATH", async () => {
  const clone = join(scratch, "clone")
  const cloned = Bun.spawnSync(["git", "clone", "--local", "--shared", "--branch", branch, ROOT, clone], { stdout: "pipe", stderr: "pipe" })
  expect(cloned.exitCode, cloned.stderr.toString()).toBe(0)
  // The wrapper enforces the task's --no-env-file rule for build.sh's nested Bun commands.
  const bin = join(scratch, "bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "bun"), `#!/bin/sh\nexec '${process.execPath}' --no-env-file "$@"\n`, { mode: 0o755 })
  const build = Bun.spawn(["/bin/sh", "apps/macos/build.sh"], { cwd: clone, env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe" })
  const out = new Response(build.stdout).text(), err = new Response(build.stderr).text()
  try {
    const code = await within(build.exited, 110000)
    const output = (await out) + (await err)
    writeFileSync(join(scratch, "pristine-build.log"), output)
    expect(code, output).toBe(0)
    expect(existsSync(join(clone, "apps/macos/.build/AgentBoard.app/Contents/MacOS/AgentBoard"))).toBe(true)
  } finally { build.kill(); await build.exited }
}, 120000)
