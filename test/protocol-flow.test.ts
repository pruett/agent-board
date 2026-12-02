/**
 * The protocol against a real VB board: each role calls with its own token, granted exactly what
 * `permissions` in chain.ts gives it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect, Exit, Option } from "effect"
import {
  Board,
  BoardError,
  type Claim,
  Claims,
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

  test("a new thread gets 👀, a task in the orchestrator's channel, and a reply naming it; the result comes back as a reply", async () => {
    const request = await tb.request("rename the repo in the README")
    const thread = await mainThread(request.thread)
    expect(thread.root.labels["ab.task"]).toBe(request.id)
    expect(thread.replies.map((m) => m.text)).toEqual([`#${request.id} in #orchestrator`])
    const task = await as("owner", Board.use((b) => b.task(request.id)))
    expect(task).toMatchObject({ channel: "orchestrator", text: "rename the repo in the README", state: "ready" })
    expect(task.labels).toMatchObject({ "ab.for": "orchestrator", "ab.kind": "request", "ab.source": request.thread })
    expect(thread.root.reactions).toEqual({ eyes: ["token:agent:orchestrator"] })

    // Taking it in again changes nothing: one task, one reply.
    await tb.intake(request.thread)
    expect((await mainThread(request.thread)).replies).toHaveLength(1)

    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.done("README fixed in c2ddb53"))
    const after = await mainThread(request.thread)
    expect(after.replies.at(-1)!.text).toBe("done: README fixed in c2ddb53")
  })

  test("a reply while the task is open is passed to its thread; after it closes, a reply starts a follow-up task", async () => {
    const request = await tb.request("first ask")
    await as("owner", Talk.use((t) => t.answer(request.thread, "also check the docs")))
    await tb.intake(request.thread)
    const open = await as("orchestrator", Read.use((r) => r.thread(request.id)))
    expect(open.messages.map((m) => m.text)).toContain("owner: also check the docs")

    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.done("done once"))
    await as("owner", Talk.use((t) => t.answer(request.thread, "one more thing")))
    await tb.intake(request.thread)
    const thread = await mainThread(request.thread)
    const next = thread.root.labels["ab.task"]!
    expect(next).not.toBe(request.id)
    const follow = await as("owner", Board.use((b) => b.task(TaskId.make(next))))
    expect(follow).toMatchObject({ channel: "orchestrator", state: "ready", text: `Follow-up to #${request.id}: one more thing` })
    expect(thread.replies.at(-1)!.text).toBe(`#${next} in #orchestrator, following #${request.id}`)
    expect((await claimed("orchestrator")).task.id).toBe(next)
    await talk("orchestrator", TaskId.make(next), (t) => t.done("done twice"))
  })

  test("the orchestrator may make main and its own channel before anyone posts, as its runner does at start", async () => {
    await as("orchestrator", Board.use((b) => Effect.all([b.createChannel("main"), b.createChannel("orchestrator"), b.createChannel("main")])))
  })

  test("a request from before threads (a task in main itself) is left alone", async () => {
    const old = await as("owner", Board.use((b) =>
      b.createTask({ channel: "main", text: "old request", labels: { "ab.for": "orchestrator", "ab.from": "owner", "ab.kind": "request" } })
    ))
    await tb.intake(old.id)
    const thread = await mainThread(old.id)
    expect(thread.replies).toEqual([])
    expect(thread.root.labels["ab.task"]).toBeUndefined()
    await as("owner", Board.use((b) => b.cancel(old.id, "old")))
  })

  test("a failed orchestrator task tells the owner in the thread", async () => {
    const request = await tb.request("doomed")
    expect((await claimed("orchestrator")).task.id).toBe(request.id)
    await talk("orchestrator", request.id, (t) => t.fail("no project fits"))
    const thread = await mainThread(request.thread)
    expect(thread.replies.at(-1)!.text).toBe(`#${request.id} failed: no project fits`)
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

  test("an implementer's token posting in main is refused by VB itself", async () => {
    const exit = await Effect.runPromise(Board.use((b) => b.post("main", "hello")).pipe(Effect.exit, Effect.provide(tb.boardAs("implementer"))))
    const error = Option.getOrThrow(Exit.findErrorOption(exit))
    expect(error).toBeInstanceOf(BoardError)
    expect((error as BoardError).status).toBeGreaterThanOrEqual(403)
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

