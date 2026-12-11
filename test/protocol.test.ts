/**
 * The protocol's verbs, checks, triage, entries, orphans and chain, each on a real VB board in memory.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect, Exit, Option, Layer } from "effect"
import { Board, BoardError, type Claim, Claims, Entries, NotAllowed, Read, RecordedSession, type Role, Talk, TalkLive, TaskId, type TaskState, Caller, MessageId, Classifier, decodeIntentJson, TakeIn, TakeInLive, type Proposal, mainChannel, allowedVerbs, channelAbove, channelBelow, childrenOf, contributors, isContributor, mayUse, orgContextChannel, parentOf, projectChannel, projectContextChannel, refusal, roles, verbs, workChannel, contextRefusal } from "@agent-board/protocol"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"
import { decide, request as jevRequest } from "../packages/cli/src/jev.ts"
import { templateMeanings } from "./support/config-folder.ts"

/**
 * The protocol against a real VB board: every role shares one token and signs its writes with
 * its role (`ab.from`).
 */
describe("protocol-flow", () => {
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
      await tb.takeIn(request.thread)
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
      await tb.takeIn(request.thread)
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
      await tb.takeIn(request.thread)
      expect(await stateOf(request.id)).toBe("ready")
      const read = await as("orchestrator", Read.use((r) => r.thread(request.id)))
      expect(read.messages.map((m) => m.text)).toContain("eu-west")
      // Acted on once: taking the thread in again leaves the task as it is.
      await claimed("orchestrator")
      await tb.takeIn(request.thread)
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
      await tb.takeIn(request.thread)
      expect(await stateOf(askB)).toBe("ready")
      expect(await stateOf(askA)).toBe("blocked")
      expect((await as("owner", Read.use((r) => r.questions()))).filter((q) => q.thread === request.thread).map((q) => q.task.id)).toEqual([askA])

      // A plain reply answers the oldest still waiting: A.
      await as("owner", Board.use((b) => b.reply(request.thread, "use postgres")))
      await tb.takeIn(request.thread)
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
      await tb.takeIn(request.thread)
      expect(await stateOf(request.id)).toBe("ready")
      expect((await as("owner", Read.use((r) => r.questions()))).filter((q) => q.thread === request.thread)).toEqual([])
      // Nothing waits now, so a second relay is refused.
      const reason = (exit: Exit.Exit<unknown, unknown>) => (Option.getOrThrow(Exit.findErrorOption(exit)) as NotAllowed).reason
      expect(reason(await exitAs("orchestrator", Talk.use((t) => t.relay(request.id, "green"))))).toContain("not waiting on the owner")
      expect(reason(await exitAs("lead", Talk.use((t) => t.relay(request.id, "x"))))).toContain("only the orchestrator relays")
      await claimed("orchestrator")
      await talk("orchestrator", request.id, (t) => t.done("green it is"))
    })

    test("a question whose task closed another way leaves the inbox at once, and the take-in watch drops it", async () => {
      const request = await tb.request("stale question")
      await claimed("orchestrator")
      await talk("orchestrator", request.id, (t) => t.ask("still there?"))
      expect((await as("owner", Read.use((r) => r.inbox()))).map((t) => t.id)).toContain(request.id)
      // Let go some other way (here, straight on the board), not by the owner's reply.
      await as("owner", Board.use((b) => b.unblock(request.id)))
      expect((await as("owner", Read.use((r) => r.inbox()))).map((t) => t.id)).not.toContain(request.id)
      expect((await as("owner", Read.use((r) => r.questions()))).filter((q) => q.thread === request.thread)).toEqual([])
      await tb.takeIn(request.thread)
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
      await tb.takeIn(request.thread)
      expect(await stateOf(request.id)).toBe("ready")
      await claimed("orchestrator")
      await talk("orchestrator", request.id, (t) => t.done("used suppco"))
    })
  })

  describe("failure", () => {
    test("an implementer fails: its lead wakes and gets a failed ask; answering reopens the child, and the lead waits on it again", async () => {
      const { request, lead } = await toLead("failure flow")
      const impl = await talk("lead", lead.id, (t) => t.assign({ to: "implementer", brief: "flaky thing" }))
      await talk("lead", lead.id, (t) => t.wait())
      await claimed("implementer")
      await talk("implementer", impl.id, (t) => t.fail("the test server is down"))
      expect(await stateOf(impl.id)).toBe("failed")
      // A failed task is settled: the lead's task stops waiting on it.
      expect(await stateOf(lead.id)).toBe("ready")

      const two = [await claimed("lead"), await claimed("lead")]
      expect(two.map((c) => c.task.id)).toContain(lead.id)
      const f = two.find((c) => c.task.kind === "failed")!
      expect(f.task).toMatchObject({ kind: "failed", for: "lead", from: "implementer" })
      await talk("lead", f.task.id, (t) => t.answer(f.task.id, "it is back up; try again"))
      expect(await stateOf(impl.id)).toBe("ready")
      await talk("lead", lead.id, (t) => t.wait())
      expect(await stateOf(lead.id)).toBe("waiting")
      await claimed("implementer")
      await talk("implementer", impl.id, (t) => t.done("passed"))
      expect(await stateOf(lead.id)).toBe("ready")
      await claimed("lead")
      await talk("lead", lead.id, (t) => t.done("ok"))
      expect(await stateOf(request.id)).toBe("ready")
      await claimed("orchestrator")
    })

    test("two children, one completes and one fails: the waiting parent is ready, and reads which one failed (#16776)", async () => {
      const { lead } = await toLead("one fails")
      const ok = await talk("lead", lead.id, (t) => t.assign({ to: "implementer", brief: "works" }))
      const bad = await talk("lead", lead.id, (t) => t.assign({ to: "researcher", brief: "breaks" }))
      await talk("lead", lead.id, (t) => t.wait())
      expect(await stateOf(lead.id)).toBe("waiting")
      await claimed("implementer")
      await talk("implementer", ok.id, (t) => t.done("worked"))
      expect(await stateOf(lead.id)).toBe("waiting")
      await claimed("researcher")
      await talk("researcher", bad.id, (t) => t.fail("no source says"))
      expect(await stateOf(bad.id)).toBe("failed")
      expect(await stateOf(lead.id)).toBe("ready")

      const two = [await claimed("lead"), await claimed("lead")]
      expect(two.map((c) => c.task.id)).toContain(lead.id)
      const woken = await as("lead", Read.use((r) => r.thread(lead.id)))
      expect(woken.assigned?.map((t) => [t.id, t.state, Option.getOrNull(t.result)])).toEqual([
        [ok.id, "completed", "worked"],
        [bad.id, "failed", "no source says"],
      ])
      // Nothing open is left to wait for: the failed child does not park the parent again.
      const again = await exitAs("lead", Talk.use((t) => t.wait()), { task: lead.id })
      expect(Exit.isFailure(again)).toBe(true)
      expect(await stateOf(lead.id)).toBe("claimed")
      const f = two.find((c) => c.task.kind === "failed")!
      await talk("lead", f.task.id, (t) => t.cancel(bad.id, "dropped"))
      await talk("lead", lead.id, (t) => t.done("ok"))
      await claimed("orchestrator")
    })

    test("the failing child comes first: the parent is ready once the other completes", async () => {
      const { lead } = await toLead("fails first")
      const ok = await talk("lead", lead.id, (t) => t.assign({ to: "implementer", brief: "works" }))
      const bad = await talk("lead", lead.id, (t) => t.assign({ to: "researcher", brief: "breaks" }))
      await talk("lead", lead.id, (t) => t.wait())
      await claimed("researcher")
      await talk("researcher", bad.id, (t) => t.fail("no source says"))
      expect(await stateOf(lead.id)).toBe("waiting")
      await claimed("implementer")
      await talk("implementer", ok.id, (t) => t.done("worked"))
      expect(await stateOf(lead.id)).toBe("ready")
      const two = [await claimed("lead"), await claimed("lead")]
      const f = two.find((c) => c.task.kind === "failed")!
      await talk("lead", f.task.id, (t) => t.cancel(bad.id, "dropped"))
      await talk("lead", lead.id, (t) => t.done("ok"))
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

    test("two children, one completes and one is canceled: the waiting parent is ready (#16776)", async () => {
      const { lead } = await toLead("cancel after one completes")
      const keep = await talk("lead", lead.id, (t) => t.assign({ to: "implementer", brief: "keep" }))
      const drop = await talk("lead", lead.id, (t) => t.assign({ to: "researcher", brief: "drop" }))
      await talk("lead", lead.id, (t) => t.wait())
      await claimed("implementer")
      await talk("implementer", keep.id, (t) => t.done("kept"))
      expect(await stateOf(lead.id)).toBe("waiting")
      await as("lead", Talk.use((t) => t.cancel(drop.id, "not needed")))
      expect(await stateOf(drop.id)).toBe("canceled")
      expect(await stateOf(lead.id)).toBe("ready")
      expect((await claimed("lead")).task.id).toBe(lead.id)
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
      // The failure woke the lead's task too; it waits again on the retried child.
      const f = [await claimed("lead"), await claimed("lead")].find((x) => x.task.kind === "failed")!
      await talk("lead", f.task.id, (t) => t.answer(f.task.id, "retry"))
      await talk("lead", lead.id, (t) => t.wait())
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
})

/**
 * Regression tests from an outside check of the protocol (each once a demonstrated defect), plus
 * escalation and long-text cases, each on a fresh real VB board.
 */
describe("protocol-checks", () => {
  type Services = Board | Caller | Claims | Entries | Read | Talk
  function session(tb: TestBoard) {
    const run = <A, E>(role: Role, effect: Effect.Effect<A, E, Services>, opts: { task?: TaskId; project?: string } = {}) =>
      Effect.runPromise(effect.pipe(Effect.provide(tb.as(role, {
        project: role === "owner" || role === "orchestrator" ? undefined : "a", ...opts,
      }))))
    const talk = <A, E>(role: Role, task: TaskId, f: (t: Talk["Service"]) => Effect.Effect<A, E>) =>
      run(role, Talk.use(f), { task })
    const claim = async (role: Role, projects?: string[]) => Option.getOrThrow(await run(role,
      Claims.use((c) => c.next([role], projects ? { projects } : undefined))))
    const state = (id: TaskId) => run("owner", Board.use((b) => b.task(id)).pipe(Effect.map((t) => t.state)))
    const lead = async (project = "a") => {
      const root = await tb.request("owner request")
      expect((await claim("orchestrator")).task.id).toBe(root.id)
      await talk("orchestrator", root.id, (t) => t.triage({ intent: "work", summary: "test work", projects: [project] }))
      const parent = await talk("orchestrator", root.id, (t) => t.assign({ to: "lead", project, brief: "lead task" }))
      await talk("orchestrator", root.id, (t) => t.wait())
      const held = await claim("lead", [project])
      expect(held.task.id).toBe(parent.id)
      return { root, parent, held }
    }
    const child = (parent: TaskId, to: "implementer" | "reviewer" | "researcher" = "implementer") =>
      talk("lead", parent, (t) => t.assign({ to, brief: `${to} task` }))
    return { run, talk, claim, state, lead, child }
  }

  function check(name: string, f: (s: ReturnType<typeof session>, tb: TestBoard) => Promise<void>, projects = ["a", "ab"]) {
    test(name, async () => {
      const tb = await startBoard(projects)
      try { await f(session(tb), tb) } finally { tb.close() }
    })
  }

  check("wait twice still releases only after last child", async (s) => {
    const { parent } = await s.lead()
    const one = await s.child(parent.id)
    const two = await s.child(parent.id, "reviewer")
    await s.talk("lead", parent.id, (t) => t.wait())
    await s.talk("lead", parent.id, (t) => t.wait())
    await s.claim("implementer")
    await s.talk("implementer", one.id, (t) => t.done("one"))
    expect(await s.state(parent.id)).toBe("waiting")
    await s.claim("reviewer")
    await s.talk("reviewer", two.id, (t) => t.done("two"))
    expect(await s.state(parent.id)).toBe("ready")
  })

  check("wait after child completed leaves parent able to finish", async (s) => {
    const { parent } = await s.lead()
    const one = await s.child(parent.id)
    await s.claim("implementer")
    await s.talk("implementer", one.id, (t) => t.done("done"))
    const result = await s.talk("lead", parent.id, (t) => Effect.exit(t.wait()))
    expect(Exit.isFailure(result)).toBe(true)
    expect(await s.state(parent.id)).toBe("claimed")
    await s.talk("lead", parent.id, (t) => t.done("done"))
  })

  check("adding child after wait cannot release parent early", async (s) => {
    const { parent } = await s.lead()
    const one = await s.child(parent.id)
    await s.talk("lead", parent.id, (t) => t.wait())
    const two = await s.child(parent.id, "reviewer")
    await s.claim("implementer")
    await s.talk("implementer", one.id, (t) => t.done("one"))
    expect(await s.state(parent.id)).toBe("waiting")
    await s.claim("reviewer")
    await s.talk("reviewer", two.id, (t) => t.done("two"))
    expect(await s.state(parent.id)).toBe("ready")
  })

  check("adding child then waiting again tracks both", async (s) => {
    const { parent } = await s.lead()
    const one = await s.child(parent.id)
    await s.talk("lead", parent.id, (t) => t.wait())
    const two = await s.child(parent.id, "reviewer")
    await s.talk("lead", parent.id, (t) => t.wait())
    await s.claim("implementer")
    await s.talk("implementer", one.id, (t) => t.done("one"))
    expect(await s.state(parent.id)).toBe("waiting")
    await s.claim("reviewer")
    await s.talk("reviewer", two.id, (t) => t.done("two"))
    expect(await s.state(parent.id)).toBe("ready")
  })

  check("cancel final child readies waiting parent", async (s) => {
    const { parent } = await s.lead()
    const one = await s.child(parent.id)
    await s.talk("lead", parent.id, (t) => t.wait())
    await s.run("lead", Talk.use((t) => t.cancel(one.id, "no longer needed")))
    expect(await s.state(parent.id)).toBe("ready")
  })

  /**
   * `wait` on a claimed task blocks it, sets its needs and lets it go. The runner checks the session
   * meanwhile: a task it no longer holds means the session handed it on, so it stops the session,
   * and the verb with it. Here the session is stopped at each step after the block, then the
   * runner's check reads the claim as it would.
   */
  for (const stoppedAt of ["setNeeds", "unblock"] as const) {
    check(`a session stopped inside wait (before ${stoppedAt}) still leaves its task waiting on its children, not blocked`, async (s, tb) => {
      const { parent, held } = await s.lead()
      const one = await s.child(parent.id)
      const stopped = Layer.effect(Board, Effect.gen(function*() {
        const board = yield* Board
        return Board.of({ ...board, [stoppedAt]: () => Effect.die("session stopped") })
      })).pipe(Layer.provide(tb.boardAs("lead")))
      const caller = Caller.layer({ role: "lead", machine: "mac-1", project: Option.some("a"), task: Option.some(parent.id) })
      const exit = await Effect.runPromise(Effect.exit(Talk.use((t) => t.wait()).pipe(
        Effect.provide(TalkLive.pipe(Layer.provide(Layer.merge(stopped, caller)))),
      )))
      expect(Exit.isFailure(exit)).toBe(true)
      const checked = await s.run("lead", Claims.use((c) => c.state(held)))
      expect(checked.held).toBe(false)
      expect(checked.lapsed).toBe(false)
      expect(await s.state(parent.id)).toBe("waiting")
      await s.claim("implementer")
      await s.talk("implementer", one.id, (t) => t.done("one"))
      expect(await s.state(parent.id)).toBe("ready")
    })
  }

  check("nested ask answer must unblock the ask in the lower channel", async (s) => {
    const { root, parent } = await s.lead()
    const one = await s.child(parent.id)
    await s.talk("lead", parent.id, (t) => t.wait())
    await s.claim("implementer")
    const question = await s.talk("implementer", one.id, (t) => t.ask("which strategy?"))
    expect(await s.state(one.id)).toBe("blocked")
    expect((await s.run("lead", Read.use((r) => r.inbox()))).map((t) => t.id)).toContain(question.id)
    await s.claim("lead")
    const upstream = await s.talk("lead", question.id, (t) => t.ask("need orchestrator input"))
    const outcome = await s.run("orchestrator", Talk.use((t) => Effect.exit(t.answer(upstream.id, "yes"))))
    expect(await s.state(question.id)).toBe("ready")
    await s.claim("lead")
    await s.talk("lead", question.id, (t) => t.answer(question.id, "yes"))
    await s.claim("implementer")
    await s.talk("implementer", one.id, (t) => t.done("yes"))
    expect(await s.state(parent.id)).toBe("ready")
    expect(await s.state(root.id)).toBe("waiting")
  })

  check("concurrent entries.set creates one key with full history", async (s) => {
    await Promise.all([
      s.run("owner", Entries.use((e) => e.set("org", "repo", "repo-one"))),
      s.run("owner", Entries.use((e) => e.set("org", "repo", "repo-two"))),
    ])
    const entries = await s.run("owner", Entries.use((e) => e.show("org")))
    expect(entries.filter((e) => e.kind === "setting" && e.key === "repo")).toHaveLength(1)
    expect(await s.run("owner", Entries.use((e) => e.history("org", "repo")))).toHaveLength(2)
  })

  check("an ask over the message limit is refused before any write: no orphan question, the task still held", async (s) => {
    const { parent } = await s.lead()
    const one = await s.child(parent.id)
    await s.claim("implementer")
    const before = await s.run("lead", Read.use((r) => r.inbox()))
    const outcome = await s.talk("implementer", one.id, (t) => Effect.exit(t.ask("q".repeat(10_001))))
    expect(Option.getOrThrow(Exit.findErrorOption(outcome))).toMatchObject({ _tag: "BoardError", code: "text_too_long" })
    const after = await s.run("lead", Read.use((r) => r.inbox()))
    expect(after.map((t) => t.id)).toEqual(before.map((t) => t.id))
    expect(await s.state(one.id)).toBe("claimed")
  })

  check("an answer over the message limit is refused before any write: the ask stays ready, the asker blocked", async (s) => {
    const { parent } = await s.lead()
    const one = await s.child(parent.id)
    await s.talk("lead", parent.id, (t) => t.wait())
    await s.claim("implementer")
    const question = await s.talk("implementer", one.id, (t) => t.ask("question"))
    const outcome = await s.run("lead", Talk.use((t) => Effect.exit(t.answer(question.id, "a".repeat(10_001)))))
    expect(Option.getOrThrow(Exit.findErrorOption(outcome))).toMatchObject({ _tag: "BoardError", code: "text_too_long" })
    expect(await s.state(question.id)).toBe("ready")
    expect(await s.state(one.id)).toBe("blocked")
  })

  check("done over the message limit is refused before any write: the task stays held", async (s) => {
    const { parent } = await s.lead()
    const one = await s.child(parent.id)
    await s.claim("implementer")
    const outcome = await s.talk("implementer", one.id, (t) => Effect.exit(t.done("d".repeat(10_001))))
    expect(Option.getOrThrow(Exit.findErrorOption(outcome))).toMatchObject({ code: "text_too_long" })
    expect(await s.state(one.id)).toBe("claimed")
  })

  check("5,000-character ask, answer and done: VB keeps a first-line summary, the thread keeps the full text", async (s) => {
    const long = (head: string) => `${head}\n${"x".repeat(5_000 - head.length - 1)}`
    const { parent } = await s.lead()
    const one = await s.child(parent.id)
    await s.talk("lead", parent.id, (t) => t.wait())
    await s.claim("implementer")
    const q = long("which retry strategy?")
    const question = await s.talk("implementer", one.id, (t) => t.ask(q))
    expect(await s.state(one.id)).toBe("blocked")
    const asked = await s.run("lead", Read.use((r) => r.thread(question.id)))
    expect(asked.task.brief).toBe(q)

    const a = long("three times, two seconds apart")
    await s.run("lead", Talk.use((t) => t.answer(question.id, a)))
    expect(await s.state(one.id)).toBe("ready")
    const answered = await s.run("lead", Read.use((r) => r.thread(question.id)))
    expect(answered.task.result).toEqual(Option.some(a))
    const kept = await s.run("owner", Board.use((b) => b.task(question.id)))
    expect(kept.result).toEqual(Option.some("three times, two seconds apart"))
    expect((await s.run("implementer", Read.use((r) => r.thread(one.id)))).messages.map((m) => m.text)).toContain(`answer: ${a}`)

    await s.claim("implementer")
    const d = long("retry shipped")
    await s.talk("implementer", one.id, (t) => t.done(d))
    const thread = await s.run("lead", Read.use((r) => r.thread(one.id)))
    expect(thread.task.state).toBe("completed")
    expect(thread.task.result).toEqual(Option.some(d))
    expect((await s.run("owner", Board.use((b) => b.task(one.id)))).result).toEqual(Option.some("retry shipped"))
    expect(await s.state(parent.id)).toBe("ready")
  })

  check("a single line over 1,000 characters is cut to fit as the summary", async (s) => {
    const { parent } = await s.lead()
    const one = await s.child(parent.id)
    await s.claim("implementer")
    await s.talk("implementer", one.id, (t) => t.done("z".repeat(1_500)))
    const kept = Option.getOrThrow((await s.run("owner", Board.use((b) => b.task(one.id)))).result)
    expect(kept.length).toBe(1_000)
    expect(kept.endsWith("…")).toBe(true)
    expect((await s.run("lead", Read.use((r) => r.thread(one.id)))).task.result).toEqual(Option.some("z".repeat(1_500)))
  })

  check("a two-level escalation reaches the owner's inbox and comes all the way back down", async (s, tb) => {
    const { root, parent } = await s.lead()
    const one = await s.child(parent.id)
    await s.talk("lead", parent.id, (t) => t.wait())
    await s.claim("implementer")

    // implementer → lead
    const q1 = await s.talk("implementer", one.id, (t) => t.ask("which bucket?"))
    expect((await s.claim("lead")).task.id).toBe(q1.id)
    // lead → orchestrator: the lead's question waits on it
    const q2 = await s.talk("lead", q1.id, (t) => t.ask("staging or prod bucket for suppco?"))
    expect(q2.channel).toBe("p/a")
    expect(await s.state(q1.id)).toBe("waiting")
    expect((await s.claim("orchestrator")).task.id).toBe(q2.id)
    // orchestrator → owner: a reply in the owner's thread in main; the question it holds is blocked on the owner
    const q3 = await s.talk("orchestrator", q2.id, (t) => t.ask("the bucket for suppco: staging or prod?"))
    expect(q3.channel).toBe("main")
    expect(await s.state(q2.id)).toBe("blocked")
    const inbox = await s.run("owner", Read.use((r) => r.inbox()))
    expect(inbox.map((t) => t.id)).toContain(q2.id)

    // The owner answers in main only; the orchestrator's runner passes it on and the question is ready again.
    await s.run("owner", Talk.use((t) => t.answer(q3.id, "staging")))
    await tb.takeIn(q3.id)
    expect(await s.state(q2.id)).toBe("ready")
    expect(await s.run("owner", Read.use((r) => r.inbox()))).toEqual([])
    expect((await s.claim("orchestrator")).task.id).toBe(q2.id)
    const seen2 = await s.run("orchestrator", Read.use((r) => r.thread(q2.id)), { task: q2.id })
    // The answer line ends with the owner's reply's message id, and thread shows each message's id.
    const ownerReply = (await s.run("owner", Board.use((b) => b.thread(MessageId.make(q3.id))))).replies.findLast((m) => m.text === "staging")!
    expect(seen2.messages.map((m) => m.text)).toContain(`answer: staging (owner's reply ${ownerReply.id})`)
    expect(seen2.messages.every((m) => m.id.length > 0)).toBe(true)
    await s.talk("orchestrator", q2.id, (t) => t.answer(q2.id, "staging, per the owner"))

    // The lead's question is ready; a new lead session sees the answer and answers its implementer.
    expect(await s.state(q1.id)).toBe("ready")
    expect((await s.claim("lead")).task.id).toBe(q1.id)
    const seen1 = await s.run("lead", Read.use((r) => r.thread(q1.id)), { task: q1.id })
    expect(seen1.messages.map((m) => m.text)).toContain("answer: staging, per the owner")
    await s.talk("lead", q1.id, (t) => t.answer(q1.id, "staging"))
    expect(await s.state(one.id)).toBe("ready")

    await s.claim("implementer")
    await s.talk("implementer", one.id, (t) => t.done("used staging"))
    expect(await s.state(parent.id)).toBe("ready")
    expect(await s.state(root.id)).toBe("waiting")
  })

  check("owner-call ask: the orchestrator answers it only by naming the owner's reply to this question in main, by its message id", async (s, tb) => {
    const { root, parent, held } = await s.lead()
    const labels = (id: TaskId) => s.run("owner", Board.use((b) => b.task(id)).pipe(Effect.map((t) => t.labels)))
    const main = () => s.run("owner", Board.use((b) => b.thread(MessageId.make(root.id))))
    const reason = (exit: Exit.Exit<unknown, unknown>) => (Option.getOrThrow(Exit.findErrorOption(exit)) as { reason: string }).reason

    // An earlier question, answered by the owner in the same thread in main and passed on.
    const q1 = await s.talk("lead", held.task.id, (t) => t.ask("which region?"))
    expect((await s.claim("orchestrator")).task.id).toBe(q1.id)
    const q1up = await s.talk("orchestrator", q1.id, (t) => t.ask("which region?"))
    await s.run("owner", Talk.use((t) => t.answer(q1up.id, "eu", "r-eu")))
    await tb.takeIn(q1up.id)
    expect((await s.claim("orchestrator")).task.id).toBe(q1.id)
    await s.talk("orchestrator", q1.id, (t) => t.answer(q1.id, "eu"))
    const earlier = (await main()).replies.findLast((m) => m.text === "eu")!
    expect((await s.claim("lead")).task.id).toBe(parent.id)

    // lead → orchestrator, marked as the owner's call
    const q2 = await s.talk("lead", parent.id, (t) => t.ask("ship to prod?", { ownerCall: true }))
    expect((await labels(q2.id))["ab.owner-call"]).toBe("true")
    expect((await s.claim("orchestrator")).task.id).toBe(q2.id)
    // No --response: refused, the question still waits.
    const bare = await s.talk("orchestrator", q2.id, (t) => Effect.exit(t.answer(q2.id, "yes")))
    expect(Option.getOrThrow(Exit.findErrorOption(bare))).toMatchObject({ _tag: "NotAllowed" })
    expect(reason(bare)).toContain("owner call")

    // The orchestrator asks the owner; the owner replies in main as the web app does: no response id.
    const q3 = await s.talk("orchestrator", q2.id, (t) => t.ask("ship to prod?"))
    expect(q3.channel).toBe("main")
    await s.run("owner", Talk.use((t) => t.answer(q3.id, "yes, ship it")))
    await tb.takeIn(q3.id)
    expect((await s.claim("orchestrator")).task.id).toBe(q2.id)
    const reply = (await main()).replies.findLast((m) => m.text === "yes, ship it")!
    expect(reply.labels["ab.response"]).toBeUndefined()
    // The orchestrator sees which message to name: on the answer line, and as the message's id in thread.
    const seen = await s.run("orchestrator", Read.use((r) => r.thread(q2.id)), { task: q2.id })
    expect(seen.messages.map((m) => m.text)).toContain(`answer: yes, ship it (owner's reply ${reply.id})`)
    expect((await s.run("owner", Read.use((r) => r.thread(root.id)))).messages.find((m) => m.text === "yes, ship it")?.id).toBe(reply.id)

    // Refused: the owner's earlier reply, to a different question (by message id or response id).
    for (const other of [earlier.id, "r-eu"]) {
      const exit = await s.talk("orchestrator", q2.id, (t) => Effect.exit(t.answer(q2.id, "yes", other)))
      expect(reason(exit)).toContain(`the owner's reply ${earlier.id} answers another question`)
    }
    // Refused: a message in that thread that is not the owner's (the orchestrator's own question there).
    const asked = (await main()).replies.findLast((m) => m.text === "❓ ship to prod?")!
    expect(asked.labels["ab.from"]).toBe("orchestrator")
    expect(reason(await s.talk("orchestrator", q2.id, (t) => Effect.exit(t.answer(q2.id, "yes", asked.id))))).toContain("not the owner's")
    // Refused: no such message.
    expect(reason(await s.talk("orchestrator", q2.id, (t) => Effect.exit(t.answer(q2.id, "yes", "r-made-up"))))).toContain("no message r-made-up")
    expect(await s.state(q2.id)).toBe("claimed")
    expect(await s.state(parent.id)).toBe("blocked")

    // Naming the owner's reply to this question: accepted, recorded on the ask, and the lead's task goes on.
    await s.talk("orchestrator", q2.id, (t) => t.answer(q2.id, "yes, ship it (owner)", reply.id))
    expect(await s.state(q2.id)).toBe("completed")
    expect((await labels(q2.id))["ab.response"]).toBe(reply.id)
    expect(await s.state(parent.id)).toBe("ready")
    expect(await s.state(root.id)).toBe("waiting")
  })

  check("owner-call ask: --response with the owner's reply's response id (CLI answer, HQ map) still names it", async (s, tb) => {
    const { parent, held } = await s.lead()
    const q2 = await s.talk("lead", held.task.id, (t) => t.ask("ship to prod?", { ownerCall: true }))
    expect((await s.claim("orchestrator")).task.id).toBe(q2.id)
    const q3 = await s.talk("orchestrator", q2.id, (t) => t.ask("ship to prod?"))
    await s.run("owner", Talk.use((t) => t.answer(q3.id, "yes, ship it", "r-owner-1")))
    await tb.takeIn(q3.id)
    expect((await s.claim("orchestrator")).task.id).toBe(q2.id)
    await s.talk("orchestrator", q2.id, (t) => t.answer(q2.id, "yes, ship it (owner)", "r-owner-1"))
    expect(await s.state(q2.id)).toBe("completed")
    expect(await s.state(parent.id)).toBe("ready")
  })

  check("owner-call ask: the owner's reply posted by their own principal (web app, Rex: no ab.from) is the owner's; a role's profile or an agent label is not", async (s, tb) => {
    const { root, parent, held } = await s.lead()
    const reason = (exit: Exit.Exit<unknown, unknown>) => (Option.getOrThrow(Exit.findErrorOption(exit)) as { reason: string }).reason
    const q2 = await s.talk("lead", held.task.id, (t) => t.ask("ship to prod?", { ownerCall: true }))
    expect((await s.claim("orchestrator")).task.id).toBe(q2.id)
    await s.talk("orchestrator", q2.id, (t) => t.ask("ship to prod?"))
    const thread = MessageId.make(root.id)

    // The owner replies from the web app: their own principal, no ab.from. The take-in watch links it to the question.
    const reply = await tb.run(Board.use((b) => b.reply(thread, "yes, ship it")).pipe(Effect.provide(tb.web)))
    expect(reply.author).toBe("token:user:person")
    expect(reply.labels["ab.from"]).toBeUndefined()
    await tb.takeIn(thread)
    expect((await s.claim("orchestrator")).task.id).toBe(q2.id)
    const seen = await s.run("orchestrator", Read.use((r) => r.thread(q2.id)), { task: q2.id })
    expect(seen.messages.map((m) => m.text)).toContain(`answer: yes, ship it (owner's reply ${reply.id})`)

    // Not the owner's (posted after the take-in, which reads every unsigned reply as the owner's): a role's profile with no ab.from, and the owner's principal labelled as an agent.
    const profiled = await s.run("orchestrator", Board.use((b) =>
      b.reply(thread, "yes (orchestrator)").pipe(Effect.tap((m) => b.removeLabels(m.id, ["ab.from"])))))
    expect(profiled.author).toBe("token:user:person+orchestrator")
    const labelled = await tb.run(Board.use((b) => b.reply(thread, "yes (labelled)", { "ab.from": "orchestrator" })).pipe(Effect.provide(tb.web)))
    expect(labelled.author).toBe("token:user:person")

    for (const other of [profiled, labelled]) {
      expect(reason(await s.talk("orchestrator", q2.id, (t) => Effect.exit(t.answer(q2.id, "yes", other.id))))).toContain("not the owner's")
    }
    expect(await s.state(q2.id)).toBe("claimed")
    await s.talk("orchestrator", q2.id, (t) => t.answer(q2.id, "yes, ship it (owner)", reply.id))
    expect(await s.state(q2.id)).toBe("completed")
    expect(await s.state(parent.id)).toBe("ready")
  })

  check("owner-call ask to the owner: labelled in main, and the owner answers it directly, as any question", async (s, tb) => {
    const root = await tb.request("owner request")
    expect((await s.claim("orchestrator")).task.id).toBe(root.id)
    const q = await s.talk("orchestrator", root.id, (t) => t.ask("which region?", { ownerCall: true }))
    expect(q.channel).toBe("main")
    const thread = await s.run("owner", Board.use((b) => b.thread(MessageId.make(root.id))))
    expect(thread.replies.find((m) => m.text === "❓ which region?")?.labels["ab.owner-call"]).toBe("true")
    expect(await s.state(root.id)).toBe("blocked")
    await s.run("owner", Talk.use((t) => t.answer(root.id, "us-east")))
    await tb.takeIn(root.id)
    expect(await s.state(root.id)).toBe("ready")
  })

  /**
   * The #17446 chain: a build task `plan approve` made has no parent, so nothing above it is a thread
   * of the owner's in main. Its implementer asks the lead, the lead's owner call goes to the
   * orchestrator, and the orchestrator asks the owner.
   */
  const fromBuild = async (s: ReturnType<typeof session>) => {
    const build = await s.run("orchestrator", Board.use((b) => b.createTask({
      channel: workChannel("a"),
      text: "T1 | a build row | x.ts | - | claude",
      labels: { "ab.for": "implementer", "ab.from": "orchestrator", "ab.kind": "assign", "ab.project": "a" },
    })))
    await s.claim("implementer", ["a"])
    await s.talk("implementer", build.id, (t) => t.fail("flaky"))
    // The failure goes to the lead, who assigns the row again from it.
    const failed = (await s.claim("lead", ["a"])).task
    expect(failed.kind).toBe("failed")
    expect(Option.getOrUndefined(failed.parent)).toBe(build.id)
    const retry = await s.child(failed.id)
    await s.claim("implementer", ["a"])
    const q1 = await s.talk("implementer", retry.id, (t) => t.ask("which price table?"))
    expect((await s.claim("lead", ["a"])).task.id).toBe(q1.id)
    const q2 = await s.talk("lead", q1.id, (t) => t.ask("which price table? owner's call", { ownerCall: true }))
    expect((await s.claim("orchestrator")).task.id).toBe(q2.id)
    // A1: posted in main, in a thread of its own.
    const up = await s.talk("orchestrator", q2.id, (t) => t.ask("which price table?", { ownerCall: true }))
    expect(up.channel).toBe("main")
    expect(await s.state(q2.id)).toBe("blocked")
    const thread = await s.run("owner", Board.use((b) => b.thread(MessageId.make(up.id))))
    return { q1, q2, thread: MessageId.make(up.id), root: thread.root }
  }

  check("an owner call from under a build task with no owner thread above it starts one in main, which the owner reads and answers", async (s, tb) => {
    const { q1, q2, thread, root } = await fromBuild(s)
    // A6: it names the project and the task it is about.
    expect(root.text).toBe("❓ a: which price table?")
    expect(root.labels["ab.about"]).toBe(q2.id)
    expect(root.labels["ab.owner-call"]).toBe("true")
    // A2: in the owner's inbox, with its text.
    const inbox = await s.run("owner", Read.use((r) => r.inbox()))
    expect(inbox.map((t) => t.id)).toEqual([q2.id])
    expect(inbox[0]!.brief).toContain("which price table?")
    // A3: the owner answers by the task's id; the take-in watch wakes it with the answer.
    await s.run("owner", Talk.use((t) => t.answer(q2.id, "the 2026 one")))
    const reply = (await s.run("owner", Board.use((b) => b.thread(thread)))).replies.findLast((m) => m.text === "the 2026 one")!
    expect(reply.labels["ab.answers"]).toBe(q2.id)
    await tb.takeIn(thread)
    expect((await s.claim("orchestrator")).task.id).toBe(q2.id)
    const seen = await s.run("orchestrator", Read.use((r) => r.thread(q2.id)), { task: q2.id })
    expect(seen.messages.map((m) => m.text)).toContain(`answer: the 2026 one (owner's reply ${reply.id})`)
    // The orchestrator passes it on, naming the owner's reply; the lead's question goes on.
    await s.talk("orchestrator", q2.id, (t) => t.answer(q2.id, "the 2026 one (owner)", reply.id))
    expect(await s.state(q2.id)).toBe("completed")
    expect(await s.state(q1.id)).toBe("ready")
    expect(await s.run("owner", Read.use((r) => r.inbox()))).toEqual([])
  })

  check("an owner call from under a build task: the orchestrator relays the owner's chat answer to it", async (s, tb) => {
    const { q2, thread } = await fromBuild(s)
    // A4
    await s.run("orchestrator", Talk.use((t) => t.relay(q2.id, "the 2026 one")))
    const reply = (await s.run("owner", Board.use((b) => b.thread(thread)))).replies.findLast((m) => m.text === "the 2026 one")!
    expect(reply.labels).toMatchObject({ "ab.from": "owner", "ab.answers": q2.id, "ab.via": "orchestrator" })
    await tb.takeIn(thread)
    expect((await s.claim("orchestrator")).task.id).toBe(q2.id)
    await s.talk("orchestrator", q2.id, (t) => t.answer(q2.id, "the 2026 one (owner)", reply.id))
    expect(await s.state(q2.id)).toBe("completed")
  })

  check("1000 character failure raises failed ask", async (s) => {
    const { parent } = await s.lead()
    const one = await s.child(parent.id)
    await s.talk("lead", parent.id, (t) => t.wait())
    const claimed = await s.claim("implementer")
    const outcome = await s.run("implementer", Claims.use((c) => Effect.exit(c.fail(claimed, "f".repeat(1000)))))
    const inbox = await s.run("lead", Read.use((r) => r.inbox()))
    expect(Exit.isSuccess(outcome)).toBe(true)
    expect(inbox.some((t) => t.kind === "failed")).toBe(true)
  })

  check("wrong role answer and non-ask answer leave tasks intact", async (s) => {
    const { parent } = await s.lead()
    const one = await s.child(parent.id)
    await s.claim("implementer")
    const question = await s.talk("implementer", one.id, (t) => t.ask("question"))
    const wrong = await s.run("orchestrator", Talk.use((t) => Effect.exit(t.answer(question.id, "wrong"))))
    expect(Option.getOrThrow(Exit.findErrorOption(wrong))).toMatchObject({ _tag: "NotAllowed" })
    expect(await s.state(question.id)).toBe("ready")
    const nonAsk = await s.run("lead", Talk.use((t) => Effect.exit(t.answer(parent.id, "wrong"))))
    expect(Option.getOrThrow(Exit.findErrorOption(nonAsk))).toMatchObject({ _tag: "NotAllowed" })
    expect(await s.state(parent.id)).toBe("claimed")
  })

  check("done and ask without current task are refused", async (s) => {
    for (const effect of [Talk.use((t) => t.done("done")), Talk.use((t) => t.ask("question"))]) {
      const outcome = await s.run("implementer", Effect.exit(effect))
      expect(Option.getOrThrow(Exit.findErrorOption(outcome))).toMatchObject({ _tag: "NoCurrentTask" })
    }
  })

  check("prefix projects do not leak inbox tasks claims or context", async (s) => {
    const { parent, held } = await s.lead("ab")
    await s.run("lead", Claims.use((c) => c.release(held)))
    expect(await s.state(parent.id)).toBe("ready")
    const aInbox = await s.run("lead", Read.use((r) => r.inbox()), { project: "a" })
    expect(aInbox.map((t) => t.id)).not.toContain(parent.id)
    expect(Option.isNone(await s.run("lead", Claims.use((c) => c.next(["lead"], { projects: ["a"] }))))).toBe(true)
    expect((await s.claim("lead", ["ab"])).task.id).toBe(parent.id)
    await s.run("owner", Entries.use((e) => e.set({ project: "ab" }, "repo", "ab-secret")))
    const context = await s.run("implementer", Entries.use((e) => e.resolve({ project: Option.some("a"), role: "implementer", machine: "mac-1" })))
    expect(context.settings.repo).toBeUndefined()
  })

  check("role notes in org and project both resolve only for that role", async (s) => {
    await s.run("owner", Entries.use((e) => e.remember("org", "org implementer note", "implementer")))
    await s.run("lead", Entries.use((e) => e.remember({ project: "a" }, "project implementer note", "implementer")))
    for (const role of ["implementer", "reviewer"] satisfies Role[]) {
      const resolved = await s.run(role, Entries.use((e) => e.resolve({ project: Option.some("a"), role, machine: "mac-1" })))
      expect(resolved.notes.map((n) => n.text)).toEqual(role === "implementer" ? ["org implementer note", "project implementer note"] : [])
    }
  })

  check("invalid project channel assignment has no task side effects", async (s, tb) => {
    const root = await tb.request("invalid projects")
    await s.claim("orchestrator")
    for (const project of ["has space", "UPPER", "a=ab", "a/../b", "a//b"]) {
      const outcome = await s.talk("orchestrator", root.id, (t) => Effect.exit(t.assign({ to: "lead", project, brief: "invalid" })))
      expect(Exit.isFailure(outcome)).toBe(true)
      expect(await s.state(root.id)).toBe("claimed")
    }
    expect(await s.run("owner", Board.use((b) => b.listTasks("p/", { state: "all" })))).toHaveLength(0)
  })

  check("labels preserve spaces and equals", async (s) => {
    const message = await s.run("owner", Board.use((b) => b.post("context/org", "labeled", { custom: "a=b c=d" })))
    const found = await s.run("owner", Board.use((b) => b.threads("context/org", { custom: "a=b c=d" })))
    expect(found.map((t) => t.root.id)).toEqual([message.id])
  })

  check("brief and note above board limit refuse without changing parent", async (s) => {
    const { parent } = await s.lead()
    const assign = await s.talk("lead", parent.id, (t) => Effect.exit(t.assign({ to: "implementer", brief: "x".repeat(10001) })))
    expect(Exit.isFailure(assign)).toBe(true)
    expect(await s.state(parent.id)).toBe("claimed")
    const note = await s.run("implementer", Entries.use((e) => Effect.exit(e.remember({ project: "a" }, "x".repeat(10001)))))
    expect(Exit.isFailure(note)).toBe(true)
    expect(await s.run("owner", Entries.use((e) => e.show({ project: "a" })))).toHaveLength(0)
  })

  check("restart after the session limit: one line and one count per session, ready again, and reset", async (s) => {
    const { parent } = await s.lead()
    const impl = await s.child(parent.id)
    const labels = (id: TaskId) => s.run("owner", Board.use((b) => b.task(id)).pipe(Effect.map((t) => t.labels)))
    const restarts = async (n: number) => {
      const held = await s.claim("implementer")
      expect(held.task.id).toBe(impl.id)
      const session = new RecordedSession({ machine: "mac-1", host: "fake", id: `s${n}`, where: "tab", startedAt: n })
      await s.run("implementer", Claims.use((c) => c.started(held, "tab", session)))
      // Tried again for the same session, as the runner's retry would: counted and posted once.
      await s.run("implementer", Effect.ignore(Claims.use((c) => c.restart(held, `restarted ${n}`))))
      await s.run("implementer", Effect.ignore(Claims.use((c) => c.restart(held, `restarted ${n}`))))
      expect(await s.state(impl.id)).toBe("ready")
      expect((await s.run("implementer", Claims.use((c) => c.state(held)))).restarts).toBe(n)
    }
    await restarts(1)
    await restarts(2)
    const thread = await s.run("lead", Read.use((r) => r.thread(impl.id)))
    expect(thread.messages.map((m) => m.text).filter((t) => t.startsWith("restarted"))).toEqual(["restarted 1", "restarted 2"])
    expect((await labels(impl.id))["ab.restarts"]).toBe("2")
    expect((await labels(impl.id))["ab.session.claim"]).toBeUndefined()
    expect(await s.run("implementer", Claims.use((c) => c.orphans(["implementer"])))).toEqual([])
    await s.run("implementer", Claims.use((c) => c.resetRestarts(thread.task)))
    expect((await labels(impl.id))["ab.restarts"]).toBeUndefined()
  })

  check("a lead's ask ends with the lead's task blocked; passed up to the owner, the question is blocked and in the owner's questions", async (s) => {
    const { root, parent, held } = await s.lead()
    const questions = async () => (await s.run("owner", Read.use((r) => r.questions()))).map((q) => q.task.id)

    // lead → orchestrator: the lead's own task is blocked, not waiting or claimed.
    const q1 = await s.talk("lead", held.task.id, (t) => t.ask("which region?"))
    expect(await s.state(parent.id)).toBe("blocked")
    // orchestrator → owner, about the lead's question: the question it holds is blocked, and the owner has it.
    expect((await s.claim("orchestrator")).task.id).toBe(q1.id)
    await s.talk("orchestrator", q1.id, (t) => t.ask("which region for a?"))
    expect(await s.state(q1.id)).toBe("blocked")
    expect(await questions()).toEqual([q1.id])

    // The request above them is not a question: it waits on its lead through needs.
    expect(await s.state(root.id)).toBe("waiting")
  })

  check("owner-call ask: the lead's task is blocked and the question reaches the owner", async (s) => {
    const { parent, held } = await s.lead()
    const q = await s.talk("lead", held.task.id, (t) => t.ask("ship it?", { ownerCall: true }))
    expect(await s.state(parent.id)).toBe("blocked")
    expect((await s.claim("orchestrator")).task.id).toBe(q.id)
    await s.talk("orchestrator", q.id, (t) => t.ask("ship it? (the lead's owner call)"))
    expect(await s.state(q.id)).toBe("blocked")
    expect((await s.run("owner", Read.use((r) => r.questions()))).map((x) => x.task.id)).toEqual([q.id])
  })

  check("an owner call from under a build task `plan approve` made (no owner thread above it) starts a thread in main; the owner reads and answers it, and relay reaches it (#17446)", async (s, tb) => {
    const main = (id: MessageId) => s.run("owner", Board.use((b) => b.thread(id)))
    // The #17446 chain: the build task approve made (no parent) → failed → retry assign → implementer ask → lead's owner call.
    const build = await s.run("owner", Board.use((b) => b.createTask({
      channel: workChannel("a"),
      text: "T1 build",
      labels: { "ab.for": "implementer", "ab.from": "owner", "ab.kind": "assign", "ab.project": "a", "ab.phase": "build", "ab.row": "T1" },
    })))
    const held = await s.claim("implementer")
    expect(held.task.id).toBe(build.id)
    await s.run("implementer", Claims.use((c) => c.fail(held, "tests red")))
    const failed = await s.claim("lead")
    expect(failed.task.kind).toBe("failed")
    const ownerCallFrom = async (brief: string, question: string) => {
      const retry = await s.talk("lead", failed.task.id, (t) => t.assign({ to: "implementer", brief }))
      await s.talk("lead", failed.task.id, (t) => t.wait())
      expect((await s.claim("implementer")).task.id).toBe(retry.id)
      const asked = await s.talk("implementer", retry.id, (t) => t.ask(`${question} (implementer)`))
      expect((await s.claim("lead")).task.id).toBe(asked.id)
      const call = await s.talk("lead", asked.id, (t) => t.ask(question, { ownerCall: true }))
      expect((await s.claim("orchestrator")).task.id).toBe(call.id)
      return { retry, asked, call }
    }

    // A1, A6: the orchestrator's owner call starts a thread in main, naming the project and the question's task.
    const one = await ownerCallFrom("retry T1", "club or retail price table?")
    const up = await s.talk("orchestrator", one.call.id, (t) => t.ask("club or retail price table?", { ownerCall: true }))
    expect(up.channel).toBe("main")
    const thread = await main(MessageId.make(up.id))
    expect(thread.root.text).toBe("❓ a: club or retail price table?")
    expect(thread.root.labels).toMatchObject({ "ab.about": one.call.id, "ab.asking": one.call.id, "ab.owner-call": "true" })
    expect(await s.state(one.call.id)).toBe("blocked")

    // A2: the owner's inbox lists it, with its text.
    expect((await s.run("owner", Read.use((r) => r.inbox()))).find((t) => t.id === one.call.id)?.brief).toBe("club or retail price table?")
    expect((await s.run("owner", Read.use((r) => r.questions()))).find((q) => q.task.id === one.call.id)?.question).toBe("a: club or retail price table?")

    // A3: the owner answers it by the id the inbox shows; the asking task wakes with the answer.
    await s.run("owner", Talk.use((t) => t.answer(one.call.id, "retail")))
    await tb.takeIn(MessageId.make(up.id))
    expect(await s.state(one.call.id)).toBe("ready")
    const reply = (await main(MessageId.make(up.id))).replies.findLast((m) => m.text === "retail")!
    expect(reply.labels["ab.answers"]).toBe(one.call.id)
    expect((await s.claim("orchestrator")).task.id).toBe(one.call.id)
    expect((await s.run("orchestrator", Read.use((r) => r.thread(one.call.id)), { task: one.call.id })).messages.map((m) => m.text))
      .toContain(`answer: retail (owner's reply ${reply.id})`)
    await s.talk("orchestrator", one.call.id, (t) => t.answer(one.call.id, "retail, per the owner", reply.id))
    expect(await s.state(one.asked.id)).toBe("ready")
    await s.claim("lead")
    await s.talk("lead", one.asked.id, (t) => t.answer(one.asked.id, "retail"))
    await s.claim("implementer")
    await s.talk("implementer", one.retry.id, (t) => t.done("used retail"))
    expect((await s.claim("lead")).task.id).toBe(failed.task.id)

    // A4: a second owner call from the same chain gets its own thread, and the orchestrator relays the owner's chat answer to it.
    const two = await ownerCallFrom("retry T1 again", "round to cents?")
    const up2 = await s.talk("orchestrator", two.call.id, (t) => t.ask("round to cents?", { ownerCall: true }))
    expect(up2.id).not.toBe(up.id)
    await s.talk("orchestrator", two.call.id, (t) => t.relay(two.call.id, "yes, cents"))
    const relayed = (await main(MessageId.make(up2.id))).replies.findLast((m) => m.text === "yes, cents")!
    expect(relayed.labels).toMatchObject({ "ab.from": "owner", "ab.answers": two.call.id, "ab.via": "orchestrator" })
    await tb.takeIn(MessageId.make(up2.id))
    expect(await s.state(two.call.id)).toBe("ready")
  })

  check("an orchestrator's own question to the owner blocks its request", async (s, tb) => {
    const root = await tb.request("owner request")
    expect((await s.claim("orchestrator")).task.id).toBe(root.id)
    await s.talk("orchestrator", root.id, (t) => t.ask("which project is this for?"))
    expect(await s.state(root.id)).toBe("blocked")
    expect((await s.run("owner", Read.use((r) => r.questions()))).map((x) => x.task.id)).toEqual([root.id])
  })
})

/**
 * Triage: the orchestrator records what the owner wants from a request, against the Intent schema,
 * and the intent decides whether it may assign from it and where. A classifier may propose one first.
 */
describe("protocol-triage", () => {
  const P = "suppco"
  let tb: TestBoard
  beforeAll(async () => { tb = await startBoard([P, "other"]) })
  afterAll(() => tb.close())

  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
    Effect.runPromise(effect.pipe(Effect.provide(tb.as(role, opts))) as Effect.Effect<A, E>)
  const talk = <A, E>(role: Role, task: TaskId, f: (t: Talk["Service"]) => Effect.Effect<A, E>) => as(role, Talk.use(f), { task })
  const refusalOf = async <A, E>(role: Role, task: TaskId, f: (t: Talk["Service"]) => Effect.Effect<A, E>) => {
    const exit = await as(role, Effect.exit(Talk.use(f)), { task })
    return Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : undefined
  }
  const claimOrchestrator = async () => {
    const got = await as("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
    return Option.getOrThrow(got).task.id
  }
  const rootOf = (id: TaskId) => as("owner", Board.use((b) => b.thread(id))).then((t) => t.root)
  const repliesOf = (id: TaskId) => as("owner", Board.use((b) => b.thread(id))).then((t) => t.replies.map((r) => r.text))

  describe("triage gates assign", () => {
    test("a request is assigned from only once triaged as work or change, and only in the projects named", async () => {
      const request = await tb.request("add retries to the importer")
      expect(await claimOrchestrator()).toBe(request.id)
      const assign = (project: string) => (t: Talk["Service"]) => t.assign({ to: "lead", brief: "retries", project })

      expect(await refusalOf("orchestrator", request.id, assign(P))).toMatchObject({
        _tag: "NotAllowed",
        reason: expect.stringContaining(`triage #${request.id} first`),
      })

      await talk("orchestrator", request.id, (t) => t.triage({ intent: "question", summary: "how do retries work?" }))
      expect(await refusalOf("orchestrator", request.id, assign(P))).toMatchObject({
        reason: expect.stringContaining("triaged as question, so nothing is assigned from it"),
      })

      await talk("orchestrator", request.id, (t) => t.triage({ intent: "work", summary: "Add retries", projects: [P] }))
      expect(await refusalOf("orchestrator", request.id, assign("other"))).toMatchObject({
        reason: expect.stringContaining(`triaged for ${P}, not other`),
      })
      const lead = await talk("orchestrator", request.id, assign(P))
      expect(lead.channel).toBe(`p/${P}`)

      // The labels say what was made of it; the owner reads each triage in the thread.
      expect((await rootOf(request.id)).labels).toMatchObject({ "ab.intent": "work", "ab.intent.projects": P })
      expect(await repliesOf(request.id)).toEqual(expect.arrayContaining([
        "triage: question — how do retries work?",
        `triage: work · ${P} — Add retries`,
      ]))

      await talk("orchestrator", request.id, (t) => t.cancel(lead.id, "test over"))
      await talk("orchestrator", request.id, (t) => t.done("ok"))
    })

    test("triaging again replaces the intent and drops projects an intent no longer names", async () => {
      const request = await tb.request("always squash merges")
      await claimOrchestrator()
      await talk("orchestrator", request.id, (t) => t.triage({ intent: "work", summary: "x", projects: [P] }))
      await talk("orchestrator", request.id, (t) => t.triage({ intent: "rule", summary: "Squash merges" }))
      const labels = (await rootOf(request.id)).labels
      expect(labels["ab.intent"]).toBe("rule")
      expect(labels["ab.intent.projects"]).toBeUndefined()
      await talk("orchestrator", request.id, (t) => t.done("noted"))
    })

    test("only the orchestrator triages, and only a request", async () => {
      const request = await tb.request("lead work")
      await claimOrchestrator()
      await talk("orchestrator", request.id, (t) => t.triage({ intent: "work", summary: "x", projects: [P] }))
      const lead = await talk("orchestrator", request.id, (t) => t.assign({ to: "lead", brief: "x", project: P }))
      const byLead = await as("lead", Effect.exit(Talk.use((t) => t.triage({ intent: "question", summary: "x" }))), { task: lead.id, project: P })
      expect(Exit.isFailure(byLead) && Option.getOrThrow(Exit.findErrorOption(byLead))).toMatchObject({
        _tag: "NotAllowed",
        reason: "only the orchestrator triages the owner's requests",
      })
      expect(await refusalOf("orchestrator", lead.id, (t) => t.triage({ intent: "question", summary: "x" }))).toMatchObject({
        reason: `#${lead.id} is an assign, not a request from the owner`,
      })
      await talk("orchestrator", request.id, (t) => t.cancel(lead.id, "test over"))
      await talk("orchestrator", request.id, (t) => t.done("ok"))
    })
  })

  describe("a classifier's proposal", () => {
    const proposing = (proposal: Option.Option<Proposal>) =>
      TakeInLive.pipe(
        Layer.provide(tb.boardAs("orchestrator")),
        Layer.provide(Layer.succeed(Classifier, Classifier.of({ propose: () => Effect.succeed(proposal) }))),
      )
    const requestWith = async (text: string, proposal: Option.Option<Proposal>) => {
      const posted = await as("owner", Talk.use((t) => t.request(text)))
      await Effect.runPromise(TakeIn.use((i) => i.thread(posted.id)).pipe(Effect.provide(proposing(proposal))))
      return TaskId.make(posted.id)
    }

    test("goes in the owner's thread before the task is made, so the orchestrator's first prompt has it", async () => {
      const id = await requestWith("speed up the build", Option.some({ intent: "work", probability: 0.912, project: Option.some(P) }))
      expect((await rootOf(id)).labels).toMatchObject({ "ab.intent.proposed": `work 0.91 ${P}`, "ab.kind": "request" })
      expect((await rootOf(id)).labels["ab.intent"]).toBeUndefined()
      expect(await repliesOf(id)).toEqual([
        `proposed intent: work (p 0.91), project ${P}. A classifier's guess: confirm or correct it with \`agent-board triage\`.`,
      ])
      expect(await claimOrchestrator()).toBe(id)
      // A proposal is not a triage: assign is still refused until the orchestrator confirms it.
      expect(await refusalOf("orchestrator", id, (t) => t.assign({ to: "lead", brief: "x", project: P }))).toMatchObject({
        reason: expect.stringContaining("triage"),
      })
      await talk("orchestrator", id, (t) => t.done("ok"))
    })

    test("a classifier with nothing to propose leaves the request as it was", async () => {
      const id = await requestWith("hm", Option.none())
      expect((await rootOf(id)).labels["ab.intent.proposed"]).toBeUndefined()
      expect(await repliesOf(id)).toEqual([])
      await claimOrchestrator()
      await talk("orchestrator", id, (t) => t.done("ok"))
    })
  })

  describe("the Intent schema", () => {
    const decode = (json: string) => Effect.runPromise(Effect.exit(decodeIntentJson(json)))

    test("fits a well-formed intent", async () => {
      expect(Exit.isSuccess(await decode(`{"intent":"work","summary":"Add retries","projects":["suppco"]}`))).toBe(true)
      expect(Exit.isSuccess(await decode(`{"intent":"question","summary":"Status?"}`))).toBe(true)
    })

    test("refuses work without projects, unknown keys, unknown intents and empty summaries", async () => {
      for (
        const bad of [
          `{"intent":"work","summary":"x"}`,
          `{"intent":"work","summary":"x","projects":[]}`,
          `{"intent":"work","summary":"x","project":["suppco"]}`,
          `{"intent":"feature","summary":"x"}`,
          `{"intent":"question","summary":""}`,
          `{"intent":"close","summary":"x","projects":["Has Space"]}`,
          `not json`,
        ]
      ) expect(Exit.isFailure(await decode(bad))).toBe(true)
    })
  })

  describe("Jev's request and decision", () => {
    const answers = (about: number) => ({
      intent: { type: "choice" as const, choice: "change" as const, probabilities: { change: 0.8, work: 0.2 } },
      aboutProject: { type: "noul" as const, noul: about },
      project: { type: "choice" as const, choice: P, probabilities: { [P]: 0.9 } },
    })

    test("proposes the top intent with its probability, and a project only when Jev says the message is about one", () => {
      expect(decide(answers(0.9))).toEqual({ intent: "change", probability: 0.8, project: Option.some(P) })
      expect(decide(answers(0.5))).toEqual({ intent: "change", probability: 0.8, project: Option.none() })
    })

    test("asks about projects only when there are some", () => {
      expect(Object.keys(jevRequest("x", [], templateMeanings).questions)).toEqual(["intent"])
      expect(Object.keys(jevRequest("x", [P], templateMeanings).questions)).toEqual(["intent", "aboutProject", "project"])
    })
  })
})

/** Context entries against a real VB board, each role with its own token. */
describe("protocol-entries", () => {
  const P = "suppco"
  let tb: TestBoard
  beforeAll(async () => { tb = await startBoard([P]) })
  afterAll(() => tb.close())

  const as = <A, E>(role: Role, f: (e: Entries["Service"]) => Effect.Effect<A, E>) =>
    Effect.runPromise(Entries.use(f).pipe(Effect.provide(tb.as(role, { project: role === "owner" || role === "orchestrator" ? undefined : P }))) as Effect.Effect<A, E>)
  const exitAs = <A, E>(role: Role, f: (e: Entries["Service"]) => Effect.Effect<A, E>) =>
    as(role, (e) => Effect.exit(f(e)))
  const project = { project: P } as const
  const session = (role: Role, machine = "mac-1") => ({ project: Option.some(P), role, machine })

  describe("entries", () => {
    test("set, then show with the project's value over the org's", async () => {
      await as("owner", (e) => e.set("org", "implementer.model", "sonnet"))
      await as("owner", (e) => e.set("org", "repo", "git@github.com:supp/org.git"))
      await as("lead", (e) => e.set(project, "implementer.model", "opus"))
      const org = await as("lead", (e) => e.show("org"))
      expect(org).toContainEqual({ kind: "setting", key: "implementer.model", value: "sonnet", from: "org" })
      const resolved = await as("implementer", (e) => e.resolve(session("implementer")))
      expect(resolved.settings["implementer.model"]).toBe("opus")
      expect(resolved.settings.repo).toBe("git@github.com:supp/org.git")
    })

    test("a setting set twice keeps one entry whose newest value is current", async () => {
      await as("owner", (e) => e.set("org", "reviewer.model", "a"))
      await as("owner", (e) => e.set("org", "reviewer.model", "b"))
      const org = (await as("owner", (e) => e.show("org"))).filter((x) => x.kind === "setting" && x.key === "reviewer.model")
      expect(org).toEqual([{ kind: "setting", key: "reviewer.model", value: "b", from: "org" }])
    })

    test("an unknown key or a badly shaped value is UnknownSetting; a contributor can't set", async () => {
      const unknown = await exitAs("owner", (e) => e.set("org", "colour" as never, "blue"))
      expect(Option.getOrThrow(Exit.findErrorOption(unknown))).toMatchObject({ _tag: "UnknownSetting", key: "colour" })
      const badPath = await exitAs("lead", (e) => e.set(project, "working_directory.mac-1", "relative/path"))
      expect(Option.getOrThrow(Exit.findErrorOption(badPath))).toMatchObject({ _tag: "UnknownSetting" })
      const byContributor = await exitAs("implementer", (e) => e.set(project, "repo", "x"))
      expect(Option.getOrThrow(Exit.findErrorOption(byContributor))).toMatchObject({ _tag: "NotAllowed", role: "implementer" })
    })

    test("a note aimed at a role reaches only that role in resolve", async () => {
      await as("implementer", (e) => e.remember(project, "Run the full test suite before done.", "implementer"))
      await as("owner", (e) => e.remember("org", "Never test against the production bucket."))
      const impl = await as("implementer", (e) => e.resolve(session("implementer")))
      const rev = await as("reviewer", (e) => e.resolve(session("reviewer")))
      expect(impl.notes.map((n) => n.text)).toEqual(expect.arrayContaining([
        "Run the full test suite before done.",
        "Never test against the production bucket.",
      ]))
      expect(rev.notes.map((n) => n.text)).toContain("Never test against the production bucket.")
      expect(rev.notes.map((n) => n.text)).not.toContain("Run the full test suite before done.")
    })

    test("remove retires the entry and keeps its history; setting it again brings it back", async () => {
      await as("lead", (e) => e.set(project, "repo", "git@github.com:supp/one.git"))
      await as("lead", (e) => e.set(project, "repo", "git@github.com:supp/two.git"))
      await as("lead", (e) => e.remove(project, "repo"))
      expect((await as("lead", (e) => e.show(project))).some((x) => x.kind === "setting" && x.key === "repo")).toBe(false)
      const history = await as("lead", (e) => e.history(project, "repo"))
      expect(history.map((v) => (v.kind === "setting" ? v.value : ""))).toEqual(["git@github.com:supp/one.git", "git@github.com:supp/two.git"])
      expect(history[0]?.by).toBe("lead")

      const note = await as("lead", (e) => e.remember(project, "temporary note").pipe(Effect.andThen(e.show(project))))
      const id = note.find((x) => x.kind === "note" && x.text === "temporary note")
      if (id?.kind !== "note") throw new Error("note missing")
      await as("lead", (e) => e.remove(project, id.id))
      expect((await as("lead", (e) => e.show(project))).some((x) => x.kind === "note" && x.id === id.id)).toBe(false)
      expect((await as("lead", (e) => e.history(project, id.id))).length).toBe(1)

      await as("lead", (e) => e.set(project, "repo", "git@github.com:supp/three.git"))
      expect(await as("lead", (e) => e.show(project))).toContainEqual({ kind: "setting", key: "repo", value: "git@github.com:supp/three.git", from: project })
    })

    test("role edit, show, history and reset; resolve gives the role its description", async () => {
      expect(Option.isNone(await as("owner", (e) => e.roleShow("reviewer")))).toBe(true)
      await as("owner", (e) => e.roleEdit("reviewer", "Review carefully."))
      await as("owner", (e) => e.roleEdit("reviewer", "Review carefully; run the tests."))
      expect(await as("lead", (e) => e.roleShow("reviewer"))).toEqual(Option.some({ kind: "role", role: "reviewer", text: "Review carefully; run the tests." }))
      expect((await as("owner", (e) => e.roleHistory("reviewer"))).map((v) => (v.kind === "role" ? v.text : ""))).toEqual([
        "Review carefully.",
        "Review carefully; run the tests.",
      ])
      expect((await as("reviewer", (e) => e.resolve(session("reviewer")))).roleDescription).toEqual(Option.some("Review carefully; run the tests."))
      await as("owner", (e) => e.roleReset("reviewer"))
      expect(Option.isNone(await as("owner", (e) => e.roleShow("reviewer")))).toBe(true)
      expect(Option.isNone((await as("reviewer", (e) => e.resolve(session("reviewer")))).roleDescription)).toBe(true)
      expect((await as("owner", (e) => e.roleHistory("reviewer"))).length).toBe(2)
    })

    test("the working directory in resolve is the one for the session's machine", async () => {
      await as("lead", (e) => e.set(project, "working_directory.mac-1", "~/work/suppco"))
      await as("lead", (e) => e.set(project, "working_directory.vm-2", "/srv/suppco"))
      expect((await as("implementer", (e) => e.resolve(session("implementer", "mac-1")))).workingDirectory).toEqual(Option.some("~/work/suppco"))
      expect((await as("implementer", (e) => e.resolve(session("implementer", "vm-2")))).workingDirectory).toEqual(Option.some("/srv/suppco"))
      expect(Option.isNone((await as("implementer", (e) => e.resolve(session("implementer", "pi-3")))).workingDirectory)).toBe(true)
    })
  })
})

/**
 * Sessions recorded on their tasks (`Claims.started`, `orphans`, `reclaim`), so a runner started
 * later picks up what an earlier one left; a question passed up the chain, whose answer reaches the
 * asker's thread without pointing at tasks the asker cannot read; and a failure raised where the
 * parent looks.
 */
describe("protocol-orphans", () => {
  const P = "suppco"
  let tb: TestBoard
  beforeAll(async () => { tb = await startBoard([P]) })
  afterAll(() => tb.close())

  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; machine?: string } = {}) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(tb.as(role, { project: role === "owner" || role === "orchestrator" ? undefined : P, ...opts })),
      ) as Effect.Effect<A, E>,
    )
  const claimed = async (role: Role) => {
    const got = await as(role, Claims.use((c) => c.next([role])))
    if (Option.isNone(got)) throw new Error(`nothing ready for ${role}`)
    return got.value
  }
  const talk = <A, E>(role: Role, task: TaskId, f: (t: Talk["Service"]) => Effect.Effect<A, E>) => as(role, Talk.use(f), { task })

  /** Owner → orchestrator → lead → implementer; returns the implementer's task, claimed by nobody yet. */
  async function toImplementer(text: string) {
    const request = await tb.request(text)
    await claimed("orchestrator")
    await talk("orchestrator", request.id, (t) => t.triage({ intent: "work", summary: "test work", projects: [P] }))
    const lead = await talk("orchestrator", request.id, (t) => t.assign({ to: "lead", brief: text, project: P }))
    await talk("orchestrator", request.id, (t) => t.wait())
    await claimed("lead")
    const impl = await talk("lead", lead.id, (t) => t.assign({ to: "implementer", brief: text }))
    await talk("lead", lead.id, (t) => t.wait())
    return { request, lead, impl }
  }

  test("a recorded session is found on its machine only, through a lapse and a reclaim, until the task closes", async () => {
    const { impl } = await toImplementer("orphans")
    const c = await claimed("implementer")
    const session = new RecordedSession({ machine: "mac-1", host: "headless", id: "4242", where: "process 4242, log /tmp/x.log", startedAt: 7 })
    await as("implementer", Claims.use((x) => x.started(c, "headless · process 4242", session)))
    const thread = await as("implementer", Read.use((r) => r.thread(impl.id)))
    expect(thread.messages.at(-1)?.text).toBe("started · mac-1 · headless · process 4242")

    const found = await as("implementer", Claims.use((x) => x.orphans(["implementer"])))
    expect(found).toHaveLength(1)
    expect(found[0]!.session).toMatchObject({ machine: "mac-1", host: "headless", id: "4242", startedAt: 7 })
    expect(Option.map(found[0]!.claim, (k) => k.lease)).toEqual(Option.some(c.lease))
    expect(await as("implementer", Claims.use((x) => x.orphans(["implementer"])), { machine: "mac-2" })).toEqual([])
    expect(await as("lead", Claims.use((x) => x.orphans(["lead"])))).toEqual([])

    // The lease lapses (here: released): the task is ready, with the session still recorded.
    await as("implementer", Claims.use((x) => x.release(c)))
    const lapsed = await as("implementer", Claims.use((x) => x.orphans(["implementer"])))
    expect(lapsed).toHaveLength(1)
    expect(Option.isNone(lapsed[0]!.claim)).toBe(true)

    const again = await as("implementer", Claims.use((x) => x.reclaim(lapsed[0]!.task)))
    expect(again.lease).not.toBe(c.lease)
    const back = await as("implementer", Claims.use((x) => x.orphans(["implementer"])))
    expect(Option.map(back[0]!.claim, (k) => k.lease)).toEqual(Option.some(again.lease))

    // The session settles the task under the new claim; nothing is left to pick up.
    await talk("implementer", impl.id, (t) => t.done("ok"))
    expect(await as("implementer", Claims.use((x) => x.orphans(["implementer"])))).toEqual([])
  })

  test("a task claimed again by another runner is no longer this session's", async () => {
    const { impl } = await toImplementer("taken over")
    const c = await claimed("implementer")
    const session = new RecordedSession({ machine: "mac-1", host: "headless", id: "1", where: "w", startedAt: 1 })
    await as("implementer", Claims.use((x) => x.started(c, "w", session)))
    await as("implementer", Claims.use((x) => x.release(c)))
    const other = await claimed("implementer")
    expect(other.task.id).toBe(impl.id)
    expect(await as("implementer", Claims.use((x) => x.orphans(["implementer"])))).toEqual([])
    await talk("implementer", impl.id, (t) => t.done("ok"))
  })

  test("a lead that fails a failure from the work channel raises it in p/<project>, where the orchestrator looks", async () => {
    const { impl } = await toImplementer("fail up")
    const c = await claimed("implementer")
    await as("implementer", Claims.use((x) => x.fail(c, "could not start a session")))
    // The lead's own task woke too: the failed child no longer holds it.
    const heard = [await claimed("lead"), await claimed("lead")].find((x) => x.task.kind === "failed")!
    expect(heard.task).toMatchObject({ kind: "failed", channel: `p/${P}/work` })
    await as("lead", Claims.use((x) => x.fail(heard, "could not start a session either")))
    const inbox = await as("orchestrator", Read.use((r) => r.inbox()))
    const raised = inbox.find((t) => t.kind === "failed" && t.brief.includes(`#${heard.task.id}`))
    expect(raised).toMatchObject({ for: "orchestrator", channel: `p/${P}` })
    expect(impl.id).toBeDefined()
  })

  test("a lapsed claim is told apart from a task its session parked and that became ready again", async () => {
    const { impl } = await toImplementer("lapsed or parked")
    const c = await claimed("implementer")
    const session = new RecordedSession({ machine: "mac-1", host: "headless", id: "9", where: "w", startedAt: 1 })
    await as("implementer", Claims.use((x) => x.started(c, "w", session)))
    await as("implementer", Claims.use((x) => x.release(c)))
    expect(await as("implementer", Claims.use((x) => x.state(c)))).toMatchObject({ state: "ready", held: false, lapsed: true })

    const c2 = await as("implementer", Claims.use((x) => x.reclaim(c.task)))
    const ask = await talk("implementer", impl.id, (t) => t.ask("which bucket?"))
    await claimed("lead")
    await talk("lead", ask.id, (t) => t.answer(ask.id, "the test one"))
    // Ready again, but because it was answered: not this claim's lapse, and no longer an orphan.
    expect(await as("implementer", Claims.use((x) => x.state(c2)))).toMatchObject({ state: "ready", held: false, lapsed: false })
    expect(await as("implementer", Claims.use((x) => x.orphans(["implementer"])))).toEqual([])
    await claimed("implementer")
    await talk("implementer", impl.id, (t) => t.done("ok"))
  })
})

describe("protocol-chain", () => {
  describe("chain: parents and children", () => {
    test("owner > orchestrator > lead > contributors", () => {
      expect(parentOf("owner")).toEqual(Option.none())
      expect(parentOf("orchestrator")).toEqual(Option.some("owner"))
      expect(parentOf("lead")).toEqual(Option.some("orchestrator"))
      for (const c of contributors) expect(parentOf(c)).toEqual(Option.some("lead"))
      expect(childrenOf("owner")).toEqual(["orchestrator"])
      expect(childrenOf("orchestrator")).toEqual(["lead"])
      expect(childrenOf("lead")).toEqual(["implementer", "reviewer", "researcher"])
      for (const c of contributors) expect(childrenOf(c)).toEqual([])
    })

    test("every role but the owner has a parent, and is its parent's child", () => {
      for (const role of roles) {
        const parent = parentOf(role)
        if (role === "owner") expect(Option.isNone(parent)).toBe(true)
        else expect(childrenOf(Option.getOrThrow(parent))).toContain(role)
      }
      expect(roles.filter(isContributor)).toEqual([...contributors])
    })
  })

  describe("chain: channels", () => {
    test("names", () => {
      expect(mainChannel).toBe("main")
      expect(projectChannel("suppco")).toBe("p/suppco")
      expect(workChannel("suppco")).toBe("p/suppco/work")
      expect(orgContextChannel).toBe("context/org")
      expect(projectContextChannel("suppco")).toBe("context/suppco")
    })

    test("each role's tasks arrive in one channel: main for the orchestrator, then one per neighbouring pair below", () => {
      expect(channelAbove("owner")).toEqual(Option.none())
      expect(channelAbove("orchestrator")).toEqual(Option.some("main"))
      expect(channelAbove("lead", "suppco")).toEqual(Option.some("p/suppco"))
      expect(channelAbove("implementer", "suppco")).toEqual(Option.some("p/suppco/work"))
      expect(channelBelow("owner")).toEqual(Option.some("main"))
      expect(channelBelow("orchestrator", "suppco")).toEqual(Option.some("p/suppco"))
      expect(channelBelow("lead", "suppco")).toEqual(Option.some("p/suppco/work"))
      for (const c of contributors) expect(channelBelow(c, "suppco")).toEqual(Option.none())
    })

    test("a project channel needs a project", () => {
      expect(channelAbove("lead")).toEqual(Option.none())
      expect(channelAbove("reviewer")).toEqual(Option.none())
      expect(channelBelow("orchestrator")).toEqual(Option.none())
      expect(channelBelow("lead")).toEqual(Option.none())
    })

    test("the channel above a role is the channel below its parent", () => {
      for (const role of roles) {
        const parent = parentOf(role)
        if (Option.isNone(parent)) continue
        expect(channelAbove(role, "x")).toEqual(channelBelow(parent.value, "x"))
      }
    })
  })

  describe("chain: verbs", () => {
    test("who may use what", () => {
      expect(allowedVerbs("owner")).toEqual(["request", "answer", "remember"])
      expect(allowedVerbs("orchestrator")).toEqual(["request", "assign", "ask", "answer", "relay", "done", "fail", "wait", "cancel", "remember", "triage"])
      expect(allowedVerbs("lead")).toEqual(["assign", "ask", "answer", "done", "fail", "wait", "cancel", "remember"])
      for (const c of contributors) expect(allowedVerbs(c)).toEqual(["ask", "done", "fail", "remember"])
    })

    test("refusals name the reason", () => {
      expect(refusal("implementer", "assign")).toEqual(Option.some("an implementer has no role below it"))
      expect(refusal("reviewer", "answer")).toEqual(Option.some("a reviewer has no role below it"))
      expect(refusal("owner", "ask")).toEqual(Option.some("the owner has no role above it"))
      expect(refusal("owner", "done")).toEqual(Option.some("the owner has no role above it"))
      expect(refusal("owner", "assign")).toEqual(Option.some("the owner requests; the orchestrator assigns"))
      expect(refusal("lead", "request")).toEqual(Option.some("only the owner and the orchestrator request; a lead assigns or asks"))
      expect(refusal("lead", "assign")).toEqual(Option.none())
      expect(mayUse("implementer", "assign")).toBe(false)
      expect(mayUse("owner", "ask")).toBe(false)
      expect(mayUse("owner", "request")).toBe(true)
      expect(mayUse("orchestrator", "wait")).toBe(true)
      expect(mayUse("researcher", "cancel")).toBe(false)
    })

    test("remember is open to every role; mayUse agrees with refusal for every pair", () => {
      for (const role of roles) {
        expect(mayUse(role, "remember")).toBe(true)
        for (const verb of verbs) expect(mayUse(role, verb)).toBe(Option.isNone(refusal(role, verb)))
      }
    })
  })


  describe("chain: context", () => {
    test("only contributors are refused changing context", () => {
      for (const role of roles) expect(Option.isSome(contextRefusal(role))).toBe(isContributor(role))
    })
  })
})
