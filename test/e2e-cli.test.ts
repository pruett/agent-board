/**
 * End to end, through the agent-board command only: a local board, a machine set up with `init`
 * and `tokens mint`, the owner's request, and one runner (headless host) whose sessions run a
 * scripted stand-in for the agent. Every command is its own process with a clean environment and
 * a temp XDG_CONFIG_HOME, so nothing reads the repo's .env or the real ~/.config.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { Schema } from "effect"
import { Entry, Scope, Task, Thread } from "@agent-board/protocol"
import { builtInRoles } from "../packages/cli/src/assets.ts"
import { cleanEnv, MAIN, runCli, type ServedBoard, serveBoard, tempDir, until } from "./support/cli-board.ts"

const STAND_IN = resolve(import.meta.dir, "support/stand-in.ts")
const decodeTask = Schema.decodeUnknownSync(Schema.toCodecJson(Task))
const decodeThread = Schema.decodeUnknownSync(Schema.toCodecJson(Thread))

let board: ServedBoard
let dir: string
let env: Record<string, string>
const outputs: Array<string> = []

const ab = async (args: ReadonlyArray<string>, extra: Record<string, string> = {}) => {
  const r = await runCli(args, { env: { ...env, ...extra }, cwd: dir })
  outputs.push(r.stdout, r.stderr)
  return r
}

/** `agent-board` that must succeed. */
const ok = async (args: ReadonlyArray<string>, extra: Record<string, string> = {}) => {
  const r = await ab(args, extra)
  if (r.code !== 0) throw new Error(`agent-board ${args.join(" ")} exited ${r.code}: ${r.stderr}`)
  return r.stdout
}

const settings = () =>
  JSON.parse(readFileSync(join(dir, "cfg", "agent-board", "config.json"), "utf8")) as {
    tokens: Record<string, string>
    machine: string
    url: string
  }

/** The environment a session of this role on `task` would get. */
const sessionEnv = (role: string, task?: string): Record<string, string> => ({
  BOARD_URL: board.url,
  BOARD_TOKEN: settings().tokens[role]!,
  BOARD_ROLE: role,
  BOARD_MACHINE: settings().machine,
  BOARD_PROJECT: "demo",
  ...(task ? { BOARD_TASK: task } : {}),
})

/** Start the runner, wait until the request completes, stop it. Returns its output. */
const runUntilCompleted = async (request: string, scenario: string) => {
  const out = join(dir, `out-${scenario}`)
  mkdirSync(out, { recursive: true })
  const proc = Bun.spawn([process.execPath, "--no-env-file", MAIN, "runner"], {
    cwd: dir,
    env: {
      ...env,
      STANDIN_OUT: out,
      STANDIN_WORKDIR: join(dir, "checkout"),
      STANDIN_PROJECT: "demo",
      STANDIN_SCENARIO: scenario,
      STANDIN_MAIN: MAIN,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const logs = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  try {
    await until(async () => {
      const r = await runCli(["thread", request, "--json"], { env, cwd: dir })
      return r.code === 0 && decodeThread(JSON.parse(r.stdout)).task.state === "completed"
    }, 90_000, `request #${request} to complete`)
  } finally {
    proc.kill("SIGINT")
    await proc.exited
  }
  const [stdout, stderr] = await logs
  outputs.push(stdout, stderr)
  const prompts = readdirSync(out).map((f) => ({ file: f, text: readFileSync(join(out, f), "utf8") }))
  return { stdout, stderr, prompts }
}

const startLines = (thread: Thread) => thread.messages.filter((m) => m.text.startsWith("started · ")).length

beforeAll(async () => {
  board = serveBoard()
  dir = realpathSync(tempDir("ab-e2e"))
  mkdirSync(join(dir, "checkout"))
  env = cleanEnv({ XDG_CONFIG_HOME: join(dir, "cfg") })
  await ok([
    "init",
    "--url", board.url,
    "--machine", "m1",
    "--host", "headless",
    "--roles", "orchestrator,lead,implementer",
    "--agent", `${process.execPath} --no-env-file ${STAND_IN}`,
    "--log-dir", join(dir, "logs"),
    "--root", join(dir, "root"),
    "--check-every", "0.2",
  ])
  board.setTokens(await ok(["tokens", "mint"]))
  await ok(["project", "new", "demo"])
  // The project changes every role's grants: mint again (same tokens) and put the new JSON on the board.
  const before = settings().tokens
  board.setTokens(await ok(["tokens", "mint"]))
  expect(settings().tokens).toEqual(before)
})

afterAll(() => board?.close())

describe("agent-board end to end", () => {
  let request = ""

  test("init refuses to replace the settings file without --force", async () => {
    const r = await ab(["init", "--url", board.url])
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain("--force")
  })

  test("a request runs through orchestrator, lead and implementer to a completed result", async () => {
    const custom = "LEAD-DESCRIPTION-FROM-THE-BOARD: plan carefully."
    writeFileSync(join(dir, "lead.md"), custom)
    await ok(["role", "edit", "lead", "--file", join(dir, "lead.md")])
    expect(await ok(["role", "show", "lead"])).toContain(custom)

    request = JSON.parse(await ok(["request", "Add retry to the export job", "--json"])).id
    // Before the runner starts, the request waits in the orchestrator's inbox.
    const inbox = JSON.parse(await ok(["inbox", "--json"], { ...sessionEnv("orchestrator"), BOARD_PROJECT: "" })) as Array<unknown>
    expect(inbox.map(decodeTask).map((t) => t.id)).toContain(request)

    const run = await runUntilCompleted(request, "plain")

    const thread = decodeThread(JSON.parse(await ok(["thread", request, "--json"])))
    expect(thread.task.state).toBe("completed")
    expect(thread.task.result._tag).toBe("Some")
    expect(thread.task.result.pipe((r) => r._tag === "Some" ? r.value : "")).toContain("orchestrator: lead: implementer: retry added")
    // Two orchestrator sessions: the first assigned and waited, the second finished.
    expect(startLines(thread)).toBe(2)

    const tree = JSON.parse(await ok(["tree", "demo", "--json"])) as Array<{ task: unknown; children: Array<{ task: unknown }> }>
    const lead = decodeTask(tree[0]!.task)
    expect(lead.for).toBe("lead")
    expect(lead.state).toBe("completed")
    const impl = decodeTask(tree[0]!.children[0]!.task)
    expect(impl.for).toBe("implementer")
    expect(impl.result._tag === "Some" && impl.result.value).toContain(`cwd ${join(dir, "checkout")}`)
    expect(startLines(decodeThread(JSON.parse(await ok(["thread", lead.id, "--json"]))))).toBe(2)
    expect(startLines(decodeThread(JSON.parse(await ok(["thread", impl.id, "--json"]))))).toBe(1)

    // The lead saved its working directory; context show decodes with the protocol's schemas.
    const entries = (JSON.parse(await ok(["context", "show", "--project", "demo", "--json"])) as Array<{ from: unknown }>)
    for (const e of entries) {
      Schema.decodeUnknownSync(Entry)(e)
      Schema.decodeUnknownSync(Scope)(e.from)
    }
    expect(entries.map((e) => Schema.decodeUnknownSync(Entry)(e))).toContainEqual({
      kind: "setting",
      key: "working_directory.m1",
      value: join(dir, "checkout"),
    })

    // Every lead session got the board's description, not the built-in one.
    const leadPrompts = run.prompts.filter((p) => p.file.startsWith("lead-"))
    expect(leadPrompts.length).toBe(2)
    for (const p of leadPrompts) {
      expect(p.text).toContain(custom)
      expect(p.text).toContain("## Manual")
    }
    // One log line per event: the runner logged each start.
    expect(run.stdout.split("\n").filter((l) => l.includes("message=started")).length).toBe(5)
  }, 120_000)

  test("a question goes up to the lead and the implementer's second session finishes", async () => {
    await ok(["role", "reset", "lead"])
    expect((await ok(["role", "show", "lead"])).trim()).toBe(builtInRoles.lead.trim())

    request = JSON.parse(await ok(["request", "Add retry to the import job", "--json"])).id
    const run = await runUntilCompleted(request, "ask")

    const tree = JSON.parse(await ok(["tree", "demo", "--json"])) as Array<{ task: unknown; children: Array<{ task: unknown; children: Array<{ task: unknown }> }> }>
    const node = tree.find((n) => {
      const t = decodeTask(n.task)
      return t.parent._tag === "Some" && t.parent.value === request
    })!
    const impl = decodeTask(node.children[0]!.task)
    expect(impl.state).toBe("completed")
    expect(impl.result._tag === "Some" && impl.result.value).toContain("answer: 3 times, 2 s apart")
    const question = decodeTask(node.children[0]!.children[0]!.task)
    expect(question.kind).toBe("ask")
    expect(question.state).toBe("completed")
    // The implementer ran twice: once to ask, once to finish.
    expect(startLines(decodeThread(JSON.parse(await ok(["thread", impl.id, "--json"]))))).toBe(2)
    expect(run.prompts.filter((p) => p.file.startsWith("implementer-")).length).toBe(2)

    // After role reset, a new lead session gets the built-in description back.
    const leadPrompts = run.prompts.filter((p) => p.file.startsWith("lead-"))
    expect(leadPrompts.length).toBeGreaterThan(0)
    for (const p of leadPrompts) {
      expect(p.text).not.toContain("LEAD-DESCRIPTION-FROM-THE-BOARD")
      expect(p.text).toContain(builtInRoles.lead.trim().split("\n")[0]!)
    }
  }, 120_000)

  test("no token appears in any output, log line or session log", () => {
    const tokens = Object.values(settings().tokens)
    expect(tokens.length).toBe(6)
    const logs = readdirSync(join(dir, "logs")).map((f) => readFileSync(join(dir, "logs", f), "utf8"))
    for (const text of [...outputs, ...logs]) {
      for (const token of tokens) expect(text.includes(token)).toBe(false)
    }
  })
})
