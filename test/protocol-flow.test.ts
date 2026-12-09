/**
 * The protocol against a real VB board: every role shares one token and signs its writes with
 * its role (`ab.from`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect, Exit, Option } from "effect"
import {
  Board,
  BoardError,
  type Claim,
  Claims,
  Entries,
  NotAllowed,
  Read,
  RecordedSession,
  type Role,
  Talk,
  TaskId,
  type TaskState,
} from "@agent-board/protocol"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"

const P = "suppco"
let tb: TestBoard
beforeAll(async () => { tb = await startBoard([P, "other"]) })
afterAll(() => tb.close())

const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
  Effect.runPromise(effect.pipe(Effect.provide(tb.as(role, { project: role === "owner" || role === "orchestrator" ? undefined : P, ...opts }))) as Effect.Effect<A, E>)
const exitAs = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
  as(role, Effect.exit(effect), opts)

/** A runner for `role` claims the next task, or none. */
const next = (role: Role, projects?: ReadonlyArray<string>) =>
  as(role, Claims.use((c) => c.next([role], projects ? { projects } : undefined)))
const claimed = async (role: Role) => {
  const got = await next(role)
  if (Option.isNone(got)) throw new Error(`nothing ready for ${role}`)
  return got.value
}
const stateOf = (id: TaskId): Promise<TaskState> => as("owner", Board.use((b) => b.task(id)).pipe(Effect.map((t) => t.state)))
const talk = <A, E>(role: Role, task: TaskId, f: (t: Talk["Service"]) => Effect.Effect<A, E>) =>
  as(role, Talk.use(f), { task })

/** Owner requests; orchestrator assigns a lead and waits; returns the request and the lead's task. */
async function toLead(text: string) {
  const request = await tb.request(text)
  const orch = await claimed("orchestrator")
  expect(orch.task.id).toBe(request.id)
  await talk("orchestrator", request.id, (t) => t.triage({ intent: "work", summary: "test work", projects: [P] }))
  const lead = await talk("orchestrator", request.id, (t) => t.assign({ to: "lead", brief: `lead: ${text}`, project: P }))
  await talk("orchestrator", request.id, (t) => t.wait())
  expect(await stateOf(request.id)).toBe("waiting")
  const leadClaim = await claimed("lead")
  expect(leadClaim.task.id).toBe(lead.id)
  return { request, lead }
}

describe("request to result", () => {
  test("a parent woken after wait reads what it assigned and what came back, so it does not assign it again", async () => {
    const { request, lead } = await toLead("fix the README")
    await talk("lead", lead.id, (t) => t.done("fixed in c2ddb53"))
    expect(await stateOf(request.id)).toBe("ready")
    const woken = await as("orchestrator", Read.use((r) => r.thread(request.id)))
    expect(woken.assigned?.map((t) => [t.id, t.for, t.state, Option.getOrNull(t.result)])).toEqual([
      [lead.id, "lead", "completed", "fixed in c2ddb53"],
    ])
    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.done("README fixed"))
  })

  test("owner → orchestrator → lead → implementer, reviewer after it → back up to the owner", async () => {
    const { request, lead } = await toLead("add retry to the export job")
    const impl = await talk("lead", lead.id, (t) => t.assign({ to: "implementer", brief: "add retry" }))
    const review = await talk("lead", lead.id, (t) => t.assign({ to: "reviewer", brief: "review retry", after: [impl.id] }))
    expect(impl.channel).toBe(`p/${P}/work`)
    await talk("lead", lead.id, (t) => t.wait())
    expect(await stateOf(lead.id)).toBe("waiting")

    // The reviewer's task waits on the implementer's.
    expect(Option.isNone(await next("reviewer"))).toBe(true)
    const i = await claimed("implementer")
    expect(i.task.id).toBe(impl.id)
    expect(i.task).toMatchObject({ for: "implementer", from: "lead", kind: "assign" })
    await talk("implementer", impl.id, (t) => t.done("PR 88, tests pass"))
    expect(await stateOf(lead.id)).toBe("waiting")

    const r = await claimed("reviewer")
    expect(r.task.id).toBe(review.id)
    await talk("reviewer", review.id, (t) => t.done("looks good"))

    // Both children done: the lead's task is ready, claimed again, and done.
    expect(await stateOf(lead.id)).toBe("ready")
    expect((await claimed("lead")).task.id).toBe(lead.id)
    await talk("lead", lead.id, (t) => t.done("retry shipped in PR 88"))

    expect(await stateOf(request.id)).toBe("ready")
    expect((await claimed("orchestrator")).task.id).toBe(request.id)
    await talk("orchestrator", request.id, (t) => t.done("retry is live"))

    const thread = await as("owner", Read.use((r) => r.thread(request.id)))
    expect(thread.task.state).toBe("completed")
    expect(thread.task.result).toEqual(Option.some("retry is live"))
    expect(thread.messages.map((m) => m.text)).toContain("done: retry is live")

    const tree = await as("owner", Read.use((r) => r.tree(P)))
    const mine = tree.find((n) => n.task.id === lead.id)
    expect(mine?.children.map((c) => c.task.id).sort()).toEqual([impl.id, review.id].sort())
  })
})

describe("ask and answer", () => {
  test("an implementer asks; the lead sees it in its inbox and answers; the implementer's task is ready with the answer", async () => {
    const { lead } = await toLead("ask flow")
    const impl = await talk("lead", lead.id, (t) => t.assign({ to: "implementer", brief: "retry how?" }))
    await talk("lead", lead.id, (t) => t.wait())
    await claimed("implementer")

    const ask = await talk("implementer", impl.id, (t) => t.ask("retry 3 times, or until the 60 s timeout?"))
    expect(await stateOf(impl.id)).toBe("blocked")
    const inbox = await as("lead", Read.use((r) => r.inbox()))
    expect(inbox.map((t) => t.id)).toContain(ask.id)
    expect(inbox.find((t) => t.id === ask.id)).toMatchObject({ kind: "ask", for: "lead", from: "implementer" })

    // The lead's runner claims the ask; its session answers.
    const a = await claimed("lead")
    expect(a.task.id).toBe(ask.id)
    await talk("lead", ask.id, (t) => t.answer(ask.id, "3 times, 2 s apart"))
    expect(await stateOf(ask.id)).toBe("completed")
    expect(await stateOf(impl.id)).toBe("ready")
    const thread = await as("implementer", Read.use((r) => r.thread(impl.id)))
    expect(thread.messages.map((m) => m.text)).toContain("answer: 3 times, 2 s apart")

    // Clean up: the implementer finishes, so the lead's task is ready.
    await claimed("implementer")
    await talk("implementer", impl.id, (t) => t.done("done"))
    expect(await stateOf(lead.id)).toBe("ready")
    await claimed("lead")
    await talk("lead", lead.id, (t) => t.done("ok"))
    await claimed("orchestrator")
  })

  test("an ask from the orchestrator reaches the owner's inbox, and the owner answers without a runner", async () => {
    const request = await tb.request("which bucket?")
    const orch = await claimed("orchestrator")
    expect(orch.task.id).toBe(request.id)
    const ask = await talk("orchestrator", request.id, (t) => t.ask("staging or prod bucket?"))
    expect(ask).toMatchObject({ id: request.thread, channel: "main" })
    expect(await stateOf(request.id)).toBe("blocked")
    const inbox = await as("owner", Read.use((r) => r.inbox()))
    expect(inbox.map((t) => t.id)).toEqual([request.id])
    await as("owner", Talk.use((t) => t.answer(ask.id, "staging")))
    await tb.intake(request.thread)
    expect(await stateOf(request.id)).toBe("ready")
    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.done("used staging"))
  })
})

describe("the owner's thread in main", () => {
  const mainThread = (id: TaskId) => as("owner", Board.use((b) => b.thread(id)))

  test("a new thread gets 👀 and becomes the orchestrator's task itself; the result comes back as a reply", async () => {
    const request = await tb.request("rename the repo in the README")
    expect(request).toMatchObject({ id: request.thread, channel: "main" })
    const task = await as("owner", Board.use((b) => b.task(request.id)))
    expect(task).toMatchObject({ channel: "main", text: "rename the repo in the README", state: "ready" })
    expect(task.labels).toMatchObject({ "ab.for": "orchestrator", "ab.from": "owner", "ab.kind": "request" })
    const thread = await mainThread(request.thread)
    expect(Object.keys(thread.root.reactions ?? {})).toEqual(["eyes"])
    expect(thread.replies).toEqual([])

    // Taking it in again changes nothing.
    await tb.intake(request.thread)
    expect((await mainThread(request.thread)).replies).toEqual([])

    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.done("README fixed in c2ddb53"))
    const after = await mainThread(request.thread)
    expect(after.replies.at(-1)!.text).toBe("done: README fixed in c2ddb53")
    expect(after.replies.at(-1)!.labels["ab.from"]).toBe("orchestrator")
  })

  test("a question is a ❓ reply in the same thread; the owner's reply lets the task go and is in its thread", async () => {
    const request = await tb.request("which region?")
    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.ask("us-east or eu-west?"))
    expect(await stateOf(request.id)).toBe("blocked")
    expect((await mainThread(request.thread)).replies.at(-1)!.text).toBe("❓ us-east or eu-west?")

    // A reply posted straight in the thread, as from VB's inspector: no labels of ours.
    await as("owner", Board.use((b) => b.reply(request.thread, "eu-west")))
    await tb.intake(request.thread)
    expect(await stateOf(request.id)).toBe("ready")
    const read = await as("orchestrator", Read.use((r) => r.thread(request.id)))
    expect(read.messages.map((m) => m.text)).toContain("eu-west")
    // Acted on once: taking the thread in again leaves the task as it is.
    await claimed("orchestrator")
    await tb.intake(request.thread)
    expect(await stateOf(request.id)).toBe("claimed")
    await talk("orchestrator", request.id, (t) => t.done("eu-west it is"))
  })

  test("two leads' questions wait in one thread; a named answer lets go its own, a plain reply the oldest", async () => {
    const request = await tb.request("two projects, two questions")
    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.triage({ intent: "work", summary: "test work", projects: [P, "other"] }))
    const leadA = await talk("orchestrator", request.id, (t) => t.assign({ to: "lead", brief: "lead A", project: P }))
    const leadB = await talk("orchestrator", request.id, (t) => t.assign({ to: "lead", brief: "lead B", project: "other" }))
    await talk("orchestrator", request.id, (t) => t.wait())
    // Each lead asks the orchestrator, which passes both up to the owner.
    const asks: Array<TaskId> = []
    for (const [lead, project, q] of [[leadA, P, "A: which db?"], [leadB, "other", "B: which queue?"]] as const) {
      const got = await as("lead", Claims.use((c) => c.next(["lead"], { projects: [project] })), { project })
      expect(Option.getOrThrow(got).task.id).toBe(lead.id)
      const ask = await as("lead", Talk.use((t) => t.ask(q)), { task: lead.id, project })
      const held = await claimed("orchestrator")
      expect(held.task.id).toBe(ask.id)
      await talk("orchestrator", ask.id, (t) => t.ask(`passed up ${q}`))
      asks.push(ask.id)
    }
    const [askA, askB] = asks as [TaskId, TaskId]
    expect((await as("owner", Read.use((r) => r.inbox()))).map((t) => t.id)).toEqual(expect.arrayContaining([askA, askB]))
    const questions = (await as("owner", Read.use((r) => r.questions()))).filter((q) => q.thread === request.thread)
    expect(questions.map((q) => [q.task.id, q.question])).toEqual([[askA, "passed up A: which db?"], [askB, "passed up B: which queue?"]])

    // The owner answers B by name: B goes, A still waits.
    await as("owner", Talk.use((t) => t.answer(askB, "use SQS")))
    await tb.intake(request.thread)
    expect(await stateOf(askB)).toBe("ready")
    expect(await stateOf(askA)).toBe("blocked")
    expect((await as("owner", Read.use((r) => r.questions()))).filter((q) => q.thread === request.thread).map((q) => q.task.id)).toEqual([askA])

    // A plain reply answers the oldest still waiting: A.
    await as("owner", Board.use((b) => b.reply(request.thread, "use postgres")))
    await tb.intake(request.thread)
    expect(await stateOf(askA)).toBe("ready")
    expect((await as("owner", Read.use((r) => r.questions()))).filter((q) => q.thread === request.thread)).toEqual([])
    const threadA = await as("orchestrator", Read.use((r) => r.thread(askA)))
    expect(threadA.messages.map((m) => m.text)).toContainEqual(expect.stringMatching(/^answer: use postgres \(owner's reply \d+\)$/))

    // Clean up: the orchestrator answers each lead, the leads finish, then the request.
    for (let i = 0; i < 2; i++) {
      const held = await claimed("orchestrator")
      await talk("orchestrator", held.task.id, (t) => t.answer(held.task.id, "as the owner said"))
    }
    for (const [lead, project] of [[leadA, P], [leadB, "other"]] as const) {
      const got = await as("lead", Claims.use((c) => c.next(["lead"], { projects: [project] })), { project })
      expect(Option.getOrThrow(got).task.id).toBe(lead.id)
      await as("lead", Talk.use((t) => t.done("ok")), { task: lead.id, project })
    }
    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.done("both answered"))
  })

  test("the owner answers in the orchestrator's session; relay posts it as their reply and the task goes on", async () => {
    const request = await tb.request("relay me")
    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.ask("blue or green?"))
    // The standing orchestrator, between tasks, records what the owner typed to it.
    await as("orchestrator", Talk.use((t) => t.relay(request.id, "green")))
    const reply = (await mainThread(request.thread)).replies.at(-1)!
    expect(reply.text).toBe("green")
    expect(reply.labels).toMatchObject({ "ab.from": "owner", "ab.answers": request.id, "ab.via": "orchestrator" })
    await tb.intake(request.thread)
    expect(await stateOf(request.id)).toBe("ready")
    expect((await as("owner", Read.use((r) => r.questions()))).filter((q) => q.thread === request.thread)).toEqual([])
    // Nothing waits now, so a second relay is refused.
    const reason = (exit: Exit.Exit<unknown, unknown>) => (Option.getOrThrow(Exit.findErrorOption(exit)) as NotAllowed).reason
    expect(reason(await exitAs("orchestrator", Talk.use((t) => t.relay(request.id, "green"))))).toContain("not waiting on the owner")
    expect(reason(await exitAs("lead", Talk.use((t) => t.relay(request.id, "x"))))).toContain("only the orchestrator relays")
    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.done("green it is"))
  })

  test("a question whose task closed another way leaves the inbox at once, and the intake drops it", async () => {
    const request = await tb.request("stale question")
    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.ask("still there?"))
    expect((await as("owner", Read.use((r) => r.inbox()))).map((t) => t.id)).toContain(request.id)
    // Let go some other way (here, straight on the board), not by the owner's reply.
    await as("owner", Board.use((b) => b.unblock(request.id)))
    expect((await as("owner", Read.use((r) => r.inbox()))).map((t) => t.id)).not.toContain(request.id)
    expect((await as("owner", Read.use((r) => r.questions()))).filter((q) => q.thread === request.thread)).toEqual([])
    await tb.intake(request.thread)
    expect((await mainThread(request.thread)).root.labels["ab.asking"]).toBeUndefined()
    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.done("ok"))
  })

  test("the orchestrator may make main before anyone posts, as its runner does at start", async () => {
    await as("orchestrator", Board.use((b) => Effect.all([b.createChannel("main"), b.createChannel("main")])))
  })

  test("a failed orchestrator task says so in the thread; the owner's reply opens it again", async () => {
    const request = await tb.request("doomed")
    expect((await claimed("orchestrator")).task.id).toBe(request.id)
    await talk("orchestrator", request.id, (t) => t.fail("no project fits"))
    expect((await mainThread(request.thread)).replies.at(-1)!.text).toBe("failed: no project fits")
    expect(await stateOf(request.id)).toBe("failed")
    await as("owner", Talk.use((t) => t.answer(request.thread, "use suppco")))
    await tb.intake(request.thread)
    expect(await stateOf(request.id)).toBe("ready")
    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.done("used suppco"))
  })
})

describe("failure", () => {
  test("an implementer fails; the lead gets a failed ask; answering reopens the child; its completion readies the lead", async () => {
    const { request, lead } = await toLead("failure flow")
    const impl = await talk("lead", lead.id, (t) => t.assign({ to: "implementer", brief: "flaky thing" }))
    await talk("lead", lead.id, (t) => t.wait())
    await claimed("implementer")
    await talk("implementer", impl.id, (t) => t.fail("the test server is down"))
    expect(await stateOf(impl.id)).toBe("failed")
    expect(await stateOf(lead.id)).toBe("waiting")

    const f = await claimed("lead")
    expect(f.task).toMatchObject({ kind: "failed", for: "lead", from: "implementer" })
    await talk("lead", f.task.id, (t) => t.answer(f.task.id, "it is back up; try again"))
    expect(await stateOf(impl.id)).toBe("ready")
    await claimed("implementer")
    await talk("implementer", impl.id, (t) => t.done("passed"))
    expect(await stateOf(lead.id)).toBe("ready")
    await claimed("lead")
    await talk("lead", lead.id, (t) => t.done("ok"))
    expect(await stateOf(request.id)).toBe("ready")
    await claimed("orchestrator")
  })
})

describe("cancel", () => {
  test("a lead cancels one of two children; its task is ready when the other completes", async () => {
    const { lead } = await toLead("cancel flow")
    const keep = await talk("lead", lead.id, (t) => t.assign({ to: "implementer", brief: "keep" }))
    const drop = await talk("lead", lead.id, (t) => t.assign({ to: "researcher", brief: "drop" }))
    await talk("lead", lead.id, (t) => t.wait())
    // The lead's session has ended; a later one (here, with no current task) cancels.
    await as("lead", Talk.use((t) => t.cancel(drop.id, "not needed")))
    expect(await stateOf(drop.id)).toBe("canceled")
    expect(await stateOf(lead.id)).toBe("waiting")
    await claimed("implementer")
    await talk("implementer", keep.id, (t) => t.done("kept"))
    expect(await stateOf(lead.id)).toBe("ready")
    await claimed("lead")
    await talk("lead", lead.id, (t) => t.done("ok"))
    await claimed("orchestrator")
  })
})

describe("closing a project", () => {
  test("cancels its open tasks, frees the orchestrator's task that waited on its lead, and drops it from the projects", async () => {
    const C = "closing"
    expect(await as("owner", Entries.use((e) => e.makeProject(C)))).toBe(true)
    expect(await as("owner", Entries.use((e) => e.makeProject(C)))).toBe(false)
    expect(await as("owner", Entries.use((e) => e.projects()))).toContain(C)
    const request = await tb.request("close test")
    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.triage({ intent: "work", summary: "test work", projects: [C] }))
    const lead = await talk("orchestrator", request.id, (t) => t.assign({ to: "lead", brief: "lead it", project: C }))
    await talk("orchestrator", request.id, (t) => t.wait())
    const leadClaim = await as("lead", Claims.use((c) => c.next(["lead"], { projects: [C] })), { project: C })
    expect(Option.isSome(leadClaim)).toBe(true)
    const impl = await as("lead", Talk.use((t) => t.assign({ to: "implementer", brief: "do it" })), { project: C, task: lead.id })
    await as("lead", Talk.use((t) => t.wait()), { project: C, task: lead.id })

    const refused = await exitAs("lead", Entries.use((e) => e.closeProject(C, "done")), { project: C })
    expect(Exit.isFailure(refused)).toBe(true)

    const canceled = await as("owner", Entries.use((e) => e.closeProject(C, "demo over")))
    expect([...canceled].sort()).toEqual([lead.id, impl.id].sort())
    expect(await stateOf(lead.id)).toBe("canceled")
    expect(await stateOf(impl.id)).toBe("canceled")
    expect(await stateOf(request.id)).toBe("ready")
    expect(await as("owner", Entries.use((e) => e.projects()))).not.toContain(C)
    expect(await as("owner", Entries.use((e) => e.closedProjects()))).toEqual([C])
    // Made again, it is back.
    expect(await as("owner", Entries.use((e) => e.makeProject(C)))).toBe(true)
    expect(await as("owner", Entries.use((e) => e.closedProjects()))).toEqual([])
    // The orchestrator wakes to it, as its runner would, and reports.
    expect((await claimed("orchestrator")).task.id).toBe(request.id)
    await talk("orchestrator", request.id, (t) => t.done("closed"))
  })
})

describe("refusals", () => {
  test("an implementer's assign and the owner's ask are NotAllowed before VB is called", async () => {
    const assign = await exitAs("implementer", Talk.use((t) => t.assign({ to: "reviewer", brief: "x" })), { task: "1" as TaskId })
    expect(Exit.isFailure(assign) && Exit.findErrorOption(assign)).toEqual(Option.some(expect.any(NotAllowed)))
    const ask = await exitAs("owner", Talk.use((t) => t.ask("why?")))
    const error = Option.getOrThrow(Exit.findErrorOption(ask))
    expect(error).toBeInstanceOf(NotAllowed)
    expect(error).toMatchObject({ role: "owner", verb: "ask", reason: "the owner has no role above it" })
  })

  test("wait with nothing assigned is refused with a reason", async () => {
    const request = await tb.request("nothing to wait on")
    await claimed("orchestrator")
    const exit = await exitAs("orchestrator", Talk.use((t) => t.wait()), { task: request.id })
    expect(Option.getOrThrow(Exit.findErrorOption(exit))).toMatchObject({ _tag: "NotAllowed", verb: "wait" })
    await talk("orchestrator", request.id, (t) => t.done("nothing to do"))
  })
})

describe("claims", () => {
  test("none when nothing is ready", async () => {
    expect(Option.isNone(await next("researcher"))).toBe(true)
  })

  test("of two concurrent next calls on one task, exactly one wins", async () => {
    const request = await tb.request("race")
    const [a, b] = await Promise.all([next("orchestrator"), next("orchestrator")])
    const won = [a, b].filter(Option.isSome)
    expect(won.length).toBe(1)
    expect((won[0] as Option.Some<Claim>).value.task.id).toBe(request.id)
    await talk("orchestrator", request.id, (t) => t.done("won"))
  })

  test("state, renew, release; started adds one line; fail raises the failed ask", async () => {
    const { lead } = await toLead("claims flow")
    const impl = await talk("lead", lead.id, (t) => t.assign({ to: "implementer", brief: "claims" }))
    await talk("lead", lead.id, (t) => t.wait())
    const c = await claimed("implementer")
    const st = await as("implementer", Claims.use((x) => x.state(c)))
    expect(st).toMatchObject({ state: "claimed", held: true })
    await as("implementer", Claims.use((x) => x.renew(c)))
    await as("implementer", Claims.use((x) => x.release(c)))
    expect(await as("implementer", Claims.use((x) => x.state(c)))).toMatchObject({ state: "ready", held: false })

    const c2 = await claimed("implementer")
    const before = (await as("implementer", Read.use((r) => r.thread(impl.id)))).messages.length
    const session = new RecordedSession({ machine: "mac-1", host: "herdr", id: "t7", where: "tab", startedAt: 1 })
    await as("implementer", Claims.use((x) => x.started(c2, `Herdr tab "suppco-${impl.id}-implementer"`, session)))
    const after = await as("implementer", Read.use((r) => r.thread(impl.id)))
    expect(after.messages.length).toBe(before + 1)
    expect(after.messages.at(-1)?.text).toBe(`started · mac-1 · Herdr tab "suppco-${impl.id}-implementer"`)

    await as("implementer", Claims.use((x) => x.fail(c2, "session died")))
    expect(await stateOf(impl.id)).toBe("failed")
    const inbox = await as("lead", Read.use((r) => r.inbox()))
    const failed = inbox.find((t) => t.kind === "failed" && t.brief.includes(impl.id))
    expect(failed).toMatchObject({ for: "lead", from: "implementer" })
    // Leave the board tidy for the tests after this one.
    const f = await claimed("lead")
    await talk("lead", f.task.id, (t) => t.answer(f.task.id, "retry"))
    await claimed("implementer")
    await talk("implementer", impl.id, (t) => t.done("ok"))
    await claimed("lead")
    await talk("lead", lead.id, (t) => t.done("ok"))
    await claimed("orchestrator")
  })

  test("next with projects claims only those projects' tasks; main is never narrowed", async () => {
    const request = await tb.request("two projects")
    // The orchestrator, narrowed to "other", still claims the owner's request in main.
    const orch = await as("orchestrator", Claims.use((c) => c.next(["orchestrator"], { projects: ["other"] })))
    expect(Option.getOrThrow(orch).task.id).toBe(request.id)
    await talk("orchestrator", request.id, (t) => t.triage({ intent: "work", summary: "test work", projects: [P] }))
    const lead = await talk("orchestrator", request.id, (t) => t.assign({ to: "lead", brief: "in suppco", project: P }))
    await talk("orchestrator", request.id, (t) => t.wait())
    // A lead runner serving only "other" does not take suppco's task; one serving suppco does.
    expect(Option.isNone(await next("lead", ["other"]))).toBe(true)
    expect(Option.getOrThrow(await next("lead", [P])).task.id).toBe(lead.id)
    await talk("lead", lead.id, (t) => t.done("ok"))
    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.done("ok"))
  })
})

