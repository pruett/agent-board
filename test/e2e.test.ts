/**
 * End to end, through the agent-board command only: one local board, a machine set up with `init`,
 * the owner's requests, and real runner processes (headless host) whose sessions run a scripted
 * stand-in for the agent (test/support/stand-in.ts). Every command is its own process with a clean
 * environment and a temp XDG_CONFIG_HOME, so nothing reads the repo's .env or ~/.config. The board
 * runs in this process, so moving this process's clock makes a lease lapse without waiting for it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { Schema } from "effect"
import { Entry, Scope, Task, Thread } from "@agent-board/protocol"
import { childOf, sessionOf, shiftClock, startLines, type TaskJson, until, World } from "./support/cli-world.ts"

const decodeTask = Schema.decodeUnknownSync(Schema.toCodecJson(Task))
const decodeThread = Schema.decodeUnknownSync(Schema.toCodecJson(Thread))

// One check a second, not five a second, to keep the load down. (A check that lands inside `wait`,
// while its task is blocked, finishes the wait itself: test/protocol.test.ts 'a session stopped inside wait'.)
const w = new World("e2e", {
  roles: "orchestrator,lead,implementer",
  projects: ["demo", "ask", "bad", "pa"],
  init: ["--lease", "60"],
  checkEvery: 1,
})
/** Every request's thread in main, to look for the token in. */
const requests: Array<string> = []
const CUSTOM = "LEAD-DESCRIPTION-FROM-THE-BOARD: plan carefully."

beforeAll(async () => {
  await w.setup()
})
afterAll(() => w.close())

/** The implementer task under a request, once the lead has assigned it. */
const implOf = async (request: string, project: string): Promise<TaskJson | undefined> => {
  const all = await w.flat(project)
  const lead = childOf(all, request)[0]
  return lead && childOf(all, lead.id).find((t) => t.for === "implementer")
}

test("init refuses to replace the settings file", async () => {
  const r = await w.ab(["init", "--url", w.board.url, "--token", w.board.token])
  expect(r.code).not.toBe(0)
  expect(r.stderr).toContain("--force")
})

describe("one runner, three requests at once: plain, a question up to the owner, a working directory that is gone", () => {
  const ids = { plain: "", askUp: "", bad: "" }
  let inbox: ReadonlyArray<string> = []
  let runnerLog = ""

  beforeAll(async () => {
    await Bun.write(join(w.dir, "lead.md"), CUSTOM)
    await w.ok(["role", "edit", "lead", "--file", join(w.dir, "lead.md")])
    expect(await w.ok(["role", "show", "lead"])).toContain(CUSTOM)

    ids.plain = await w.request("Add retry to the export job")
    // Before the runner starts, the request waits in the orchestrator's inbox.
    inbox = (JSON.parse(await w.ok(["inbox", "--json"], sessionOf(w, "orchestrator"))) as Array<unknown>).map((t) => decodeTask(t).id)
    ids.askUp = await w.request("Add retry to the sync job [ask-up] [projects:ask]")
    ids.bad = await w.request("add retry [badwd] [projects:bad]")

    const r = w.startRunner(["--max", "8"])
    try {
      let ask = ""
      await until(async () => {
        const owner = JSON.parse(await w.ok(["inbox", "--json"])) as Array<{ id: string; kind: string }>
        ask = owner.find((t) => t.kind === "ask")?.id ?? ""
        return ask !== ""
      }, 60_000, "the question to reach the owner")
      // Sent twice under one response id (a retry), it posts once.
      expect(await w.ok(["answer", ask, "OWNER-SAYS: 5 times", "--response", "r-e2e-1"])).toContain("response r-e2e-1")
      await w.ok(["answer", ask, "OWNER-SAYS: 5 times", "--response", "r-e2e-1"])
      for (const id of Object.values(ids)) await w.waitState(id, "completed", 90_000)
    } finally {
      runnerLog = (await w.stopRunner(r)).stdout
    }
    requests.push(...Object.values(ids))
  }, 150_000)

  test("a request runs through orchestrator, lead and implementer to a completed result", async () => {
    const id = ids.plain
    expect(inbox).toContain(id)
    const thread = decodeThread(JSON.parse(await w.ok(["thread", id, "--json"])))
    expect(thread.task.state).toBe("completed")
    expect(thread.task.result._tag === "Some" && thread.task.result.value).toContain("orchestrator: lead: implementer: ok")
    const lines = startLines(thread)
    expect(lines).toHaveLength(2)
    // The machine is named once: `started · m1 · headless · process …`.
    for (const l of lines) expect(l.text).toMatch(/^started · m1 · headless · process \d+, log /)

    const all = await w.flat("demo")
    const lead = childOf(all, id)[0]!
    const impl = childOf(all, lead.id)[0]!
    expect([lead.for, lead.state, impl.for, impl.state]).toEqual(["lead", "completed", "implementer", "completed"])
    expect(impl.result.value).toContain(`cwd ${join(w.dir, "checkout")}`)
    expect(startLines(await w.thread(lead.id))).toHaveLength(2)
    expect(startLines(await w.thread(impl.id))).toHaveLength(1)
    // One log line per event: one "started" per session (orchestrator 2, lead 2, implementer 1).
    const mine = new Set([id, lead.id, impl.id])
    const started = runnerLog.split("\n").filter((l) => l.includes("message=started"))
    expect(started.filter((l) => mine.has(/ task=(\d+)/.exec(l)?.[1] ?? "")).length).toBe(5)
    // The tree decodes with the protocol's schemas.
    for (const node of JSON.parse(await w.ok(["tree", "demo", "--json"])) as Array<{ task: unknown }>) decodeTask(node.task)

    // The lead saved its working directory; context show decodes with the protocol's schemas.
    const entries = JSON.parse(await w.ok(["context", "show", "--project", "demo", "--json"])) as Array<{ from: unknown }>
    for (const e of entries) Schema.decodeUnknownSync(Scope)(e.from)
    expect(entries.map((e) => Schema.decodeUnknownSync(Entry)(e))).toContainEqual({
      kind: "setting",
      key: "working_directory.m1",
      value: join(w.dir, "checkout"),
    })

    // Every lead session got the board's description, not the built-in one.
    const leadPrompts = w.prompts().filter((p) => p.file.startsWith(`lead-${lead.id}-`))
    expect(leadPrompts).toHaveLength(2)
    for (const p of leadPrompts) {
      expect(p.text).toContain(CUSTOM)
      expect(p.text).toContain("## Commands")
    }
  })

  test("a question passed up to the owner: the owner answers from the inbox and every level resumes from its own thread", async () => {
    const id = ids.askUp
    const all = await w.flat("ask")
    const impl = childOf(all, childOf(all, id)[0]!.id)[0]!
    expect(impl.result.value).toContain("OWNER-SAYS: 5 times")
    // The implementer asked in one session and finished in a second.
    expect(w.starts(impl.id)).toHaveLength(2)
    const owner = decodeThread(JSON.parse(await w.ok(["thread", id, "--json"])))
    expect(owner.messages.filter((m) => m.text === "OWNER-SAYS: 5 times")).toHaveLength(1)
    // Every send is logged under its response id: sending, then sent.
    const log = (await Bun.file(join(w.dir, "home", ".local", "state", "agent-board", "answers.jsonl")).text())
      .trim().split("\n").map((l) => JSON.parse(l) as { id: string; step: string })
    expect(log.filter((l) => l.id === "r-e2e-1").map((l) => l.step)).toEqual(["sending", "sent", "sending", "sent"])
    // No session ever had a verb refused (no one followed a reference it could not read).
    expect(w.events().filter((e) => e.what === "refused" || e.what === "no-answer-visible")).toEqual([])
  })

  test("a saved working directory that is gone (a deleted worktree) falls back to the default one; the work goes on", async () => {
    const impl = (await implOf(ids.bad, "bad"))!
    expect(impl.state).toBe("completed")
    const starts = w.starts(impl.id)
    expect(starts.length).toBeGreaterThan(0)
    expect(starts.every((e) => e.cwd.endsWith("/bad"))).toBe(true)
  })
})

test("a session that outlives a runner restart and a lapsed lease is adopted and runs exactly once", async () => {
  const id = await w.request("long [slow:5] [projects:pa]")
  requests.push(id)
  const r1 = w.startRunner(["--projects", "pa"])
  let impl = ""
  await until(async () => {
    const t = await implOf(id, "pa")
    if (t && w.starts(t.id).length > 0) impl = t.id
    return impl !== ""
  }, 30_000, "the implementer's session to start")
  await w.stopRunner(r1, "SIGINT")
  // The lease lapses while no runner is up; runner 2 adopts the session and claims it again.
  const undo = shiftClock(20 * 60_000)
  const r2 = w.startRunner(["--projects", "pa"])
  try {
    await w.waitState(id, "completed", 90_000)
  } finally {
    undo()
    const logs = await w.stopRunner(r2)
    expect(logs.stdout).toContain("message=adopted")
  }
  expect(w.starts(impl)).toHaveLength(1)
  expect((await w.thread(impl)).task.state).toBe("completed")
}, 150_000)

test("no token appears in any output, log line, session log, prompt, file or thread", async () => {
  const ids = (await Promise.all(["demo", "ask", "bad", "pa"].map((p) => w.flat(p)))).flat().map((t) => t.id)
  expect(await w.tokenLeaks([...requests, ...ids])).toEqual([])
}, 60_000)
