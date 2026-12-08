/**
 * End to end, through the agent-board command only: a local board, a machine set up with `init`,
 * the owner's request, and one runner (headless host) whose sessions run a
 * scripted stand-in for the agent (test/support/stand-in.ts). Every command is its own process with
 * a clean environment and a temp XDG_CONFIG_HOME, so nothing reads the repo's .env or ~/.config.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { Schema } from "effect"
import { Entry, Scope, Task, Thread } from "@agent-board/protocol"
import { builtInRoles } from "../packages/cli/src/assets.ts"
import { childOf, sessionOf, startLines, until, World } from "./support/cli-world.ts"

const decodeTask = Schema.decodeUnknownSync(Schema.toCodecJson(Task))
const decodeThread = Schema.decodeUnknownSync(Schema.toCodecJson(Thread))

const w = new World("e2e", { roles: "orchestrator,lead,implementer" })
const requests: Array<string> = []
const CUSTOM = "LEAD-DESCRIPTION-FROM-THE-BOARD: plan carefully."

beforeAll(async () => {
  await w.setup()
})
afterAll(() => w.close())

/** Request, run one runner until the request completes, stop it. */
const runRequest = async (text: string) => {
  const id = await w.request(text)
  requests.push(id)
  const r = w.startRunner()
  try {
    await w.waitState(id, "completed", 90_000)
  } finally {
    const logs = await w.stopRunner(r)
    return { id, logs }
  }
}

describe("agent-board end to end", () => {
  test("init refuses to replace the settings file", async () => {
    const r = await w.ab(["init", "--url", w.board.url, "--token", w.board.token])
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain("--force")
  })

  test("a request runs through orchestrator, lead and implementer to a completed result", async () => {
    await Bun.write(join(w.dir, "lead.md"), CUSTOM)
    await w.ok(["role", "edit", "lead", "--file", join(w.dir, "lead.md")])
    expect(await w.ok(["role", "show", "lead"])).toContain(CUSTOM)

    const id = await w.request("Add retry to the export job")
    requests.push(id)
    // Before the runner starts, the request waits in the orchestrator's inbox.
    const inbox = JSON.parse(await w.ok(["inbox", "--json"], sessionOf(w, "orchestrator"))) as Array<unknown>
    expect(inbox.map(decodeTask).map((t) => t.id)).toContain(id)

    const r = w.startRunner()
    try {
      await w.waitState(id, "completed", 90_000)
    } finally {
      const logs = await w.stopRunner(r)
      // One log line per event: one "started" per session (orchestrator 2, lead 2, implementer 1).
      expect(logs.stdout.split("\n").filter((l) => l.includes("message=started")).length).toBe(5)
    }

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
    const leadPrompts = w.prompts().filter((p) => p.file.startsWith("lead-"))
    expect(leadPrompts).toHaveLength(2)
    for (const p of leadPrompts) {
      expect(p.text).toContain(CUSTOM)
      expect(p.text).toContain("## Commands")
    }
  }, 120_000)

  test("a question goes up to the lead and the implementer's second session finishes; role reset restores the built-in lead", async () => {
    await w.ok(["role", "reset", "lead"])
    expect((await w.ok(["role", "show", "lead"])).trim()).toBe(builtInRoles.lead.trim())
    const seen = new Set(w.prompts().map((p) => p.file))

    const { id } = await runRequest("Add retry to the import job [ask]")
    const all = await w.flat("demo")
    const lead = childOf(all, id)[0]!
    const impl = childOf(all, lead.id)[0]!
    expect(impl.state).toBe("completed")
    expect(impl.result.value).toContain("answer: 3 times, 2 s apart")
    const question = all.find((t) => t.kind === "ask" && t.parent.value === impl.id)!
    expect(question.state).toBe("completed")
    expect(w.starts(impl.id)).toHaveLength(2)
    expect(startLines(await w.thread(impl.id))).toHaveLength(2)

    const leadPrompts = w.prompts().filter((p) => p.file.startsWith("lead-") && !seen.has(p.file))
    expect(leadPrompts.length).toBeGreaterThan(0)
    for (const p of leadPrompts) {
      expect(p.text).not.toContain(CUSTOM)
      expect(p.text).toContain(builtInRoles.lead.trim().split("\n")[0]!)
    }
  }, 120_000)

  test("a question passed up to the owner: the owner answers from the inbox and every level resumes from its own thread", async () => {
    const id = await w.request("Add retry to the sync job [ask-up]")
    requests.push(id)
    const r = w.startRunner()
    try {
      let ask = ""
      await until(async () => {
        const inbox = JSON.parse(await w.ok(["inbox", "--json"])) as Array<{ id: string; kind: string }>
        ask = inbox.find((t) => t.kind === "ask")?.id ?? ""
        return ask !== ""
      }, 60_000, "the question to reach the owner")
      // Sent twice under one response id (a retry), it posts once.
      expect(await w.ok(["answer", ask, "OWNER-SAYS: 5 times", "--response", "r-e2e-1"])).toContain("response r-e2e-1")
      await w.ok(["answer", ask, "OWNER-SAYS: 5 times", "--response", "r-e2e-1"])
      await w.waitState(id, "completed", 90_000)
    } finally {
      await w.stopRunner(r)
    }
    const all = await w.flat("demo")
    const impl = childOf(all, childOf(all, id)[0]!.id)[0]!
    expect(impl.result.value).toContain("OWNER-SAYS: 5 times")
    const owner = decodeThread(JSON.parse(await w.ok(["thread", id, "--json"])))
    expect(owner.messages.filter((m) => m.text === "OWNER-SAYS: 5 times")).toHaveLength(1)
    // Every send is logged under its response id: sending, then sent.
    const log = (await Bun.file(join(w.dir, "home", ".local", "state", "agent-board", "answers.jsonl")).text())
      .trim().split("\n").map((l) => JSON.parse(l) as { id: string; step: string })
    expect(log.filter((l) => l.id === "r-e2e-1").map((l) => l.step)).toEqual(["sending", "sent", "sending", "sent"])
    // No session ever had a verb refused (no one followed a reference it could not read).
    expect(w.events().filter((e) => e.what === "refused" || e.what === "no-answer-visible")).toEqual([])
  }, 150_000)

  test("no token appears in any output, log line, session log, prompt, file or thread", async () => {
    const ids = (await w.flat("demo")).map((t) => t.id)
    expect(await w.tokenLeaks([...requests, ...ids])).toEqual([])
  }, 60_000)
})
