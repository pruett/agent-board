/**
 * The runner end to end, with real runner processes, the headless host and the stand-in agent:
 * a session that cannot start, a session that hangs, and runners that stop while their sessions
 * run on (restarted, killed, with a lease that lapses meanwhile). The board runs in this process,
 * so moving this process's clock makes a lease lapse without waiting for it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { childOf, sessionOf, shiftClock, type TaskJson, until, World } from "./support/cli-world.ts"

const w = new World("runner", { projects: ["demo", "bad", "ph", "pa", "pb"], init: ["--lease", "60"] })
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

/** Wait until the lead in `project` has heard of a failed task and handled it. */
const leadHeard = (project: string) =>
  until(async () => (await w.flat(project)).some((t) => t.kind === "failed" && t.for === "lead" && t.state === "completed"),
    60_000, `the lead in ${project} to hear of the failure`)

/** Wait until the implementer under `request` has started a session; returns its task id. */
const implStarted = async (request: string, project: string) => {
  let id = ""
  await until(async () => {
    const t = await implOf(request, project)
    if (t && w.starts(t.id).length > 0) id = t.id
    return id !== ""
  }, 30_000, "the implementer's session to start")
  return id
}

describe("runner: sessions that cannot start or never finish", () => {
  test("a working directory that does not exist fails the task with the reason; other work goes on", async () => {
    const bad = await w.request("add retry [badwd] [projects:bad]")
    const good = await w.request("add retry [projects:demo]")
    const r = w.startRunner()
    try {
      await w.waitState(good, "completed", 90_000)
      // Every session in project bad starts in the missing directory, the lead's too: the failure
      // climbs to the owner, with the reason, instead of looping.
      await until(async () => (JSON.parse(await w.ok(["inbox", "--json"])) as Array<{ kind: string; brief: string }>)
        .some((t) => t.kind === "failed" && t.brief.includes("does not exist")), 90_000, "the failure to reach the owner")
    } finally {
      await w.stopRunner(r)
    }
    const impl = (await implOf(bad, "bad"))!
    expect(impl.state).toBe("failed")
    const thread = await w.thread(impl.id)
    const failed = thread.messages.find((m) => m.text.startsWith("failed: "))!
    expect(failed.text).toContain("could not start a session")
    expect(failed.text).toContain("does not exist")
    // It was tried once, not over and over.
    expect(w.starts(impl.id)).toHaveLength(0)
    expect(thread.messages.filter((m) => m.text.startsWith("failed: "))).toHaveLength(1)
  }, 150_000)

  test("a session that hangs past the time limit is stopped and its task failed, saying how long it ran", async () => {
    const id = await w.request("hang [hang] [projects:ph]")
    const r = w.startRunner(["--session-limit", "0.05"])
    try {
      await leadHeard("ph")
    } finally {
      await w.stopRunner(r)
    }
    const impl = (await implOf(id, "ph"))!
    expect(impl.state).toBe("failed")
    const text = (await w.thread(impl.id)).messages.map((m) => m.text).join("\n")
    expect(text).toMatch(/failed: session stopped after running \d+ seconds, past the limit of 3 seconds/)
    // The lead heard of it (a failed task for it), and the hung process is gone.
    expect((await w.flat("ph")).some((t) => t.kind === "failed" && t.for === "lead")).toBe(true)
    const hung = w.events().find((e) => e.task === impl.id && e.what === "hanging")!
    await until(() => {
      try {
        process.kill(hung.pid, 0)
        return false
      } catch {
        return true
      }
    }, 15_000, "the hung session to be stopped")
  }, 120_000)
})

describe("runner: restarts", () => {
  test("a session that outlives a runner restart and a lapsed lease runs exactly once", async () => {
    const id = await w.request("long [slow:8] [projects:pa]")
    const r1 = w.startRunner(["--projects", "pa"])
    const impl = await implStarted(id, "pa")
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

  test("a session that died while no runner was up is failed at the new runner's first check", async () => {
    const id = await w.request("orphan [slow1:2] [projects:pb]")
    const r1 = w.startRunner(["--projects", "pb"])
    const impl = await implStarted(id, "pb")
    await w.stopRunner(r1, "SIGKILL")
    await until(() => w.events().some((e) => e.task === impl && e.what === "exit-without-verb"), 20_000, "the session to die")
    expect((await w.thread(impl)).task.state).toBe("claimed")
    const r2 = w.startRunner(["--projects", "pb"])
    try {
      const t0 = Date.now()
      await until(async () => (await w.thread(impl)).messages.some((m) => m.text.startsWith("failed: session exited with code 1")),
        10_000, "the dead session's task to be failed")
      expect(Date.now() - t0).toBeLessThan(10_000)
      // The lead answers "try again"; a new session finishes the work.
      await w.waitState(id, "completed", 90_000)
    } finally {
      await w.stopRunner(r2)
    }
    expect(w.starts(impl)).toHaveLength(2)
    const lead = await w.ok(["inbox"], sessionOf(w, "lead", "pb"))
    expect(lead).toContain("nothing waits for you")
  }, 150_000)
})

describe("runner: no token anywhere", () => {
  test("no token in outputs, logs, prompts, files or threads", async () => {
    const ids = (await Promise.all(["demo", "bad", "ph", "pa", "pb"].map((p) => w.flat(p)))).flat().map((t) => t.id)
    expect(await w.tokenLeaks(ids)).toEqual([])
  }, 60_000)
})
