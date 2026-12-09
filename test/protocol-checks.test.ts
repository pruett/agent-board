/**
 * Regression tests from an outside check of the protocol (each once a demonstrated defect), plus
 * escalation and long-text cases, each on a fresh real VB board.
 */
import { expect, test } from "bun:test"
import { Effect, Exit, Option } from "effect"
import { Board, Caller, Claims, Entries, MessageId, Read, RecordedSession, Talk, type Role, type TaskId } from "@agent-board/protocol"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"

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

check("full request result and ordered reviewer", async (s) => {
  const { root, parent } = await s.lead()
  const impl = await s.child(parent.id)
  const rev = await s.talk("lead", parent.id, (t) => t.assign({ to: "reviewer", brief: "review", after: [impl.id] }))
  await s.talk("lead", parent.id, (t) => t.wait())
  expect(Option.isNone(await s.run("reviewer", Claims.use((c) => c.next(["reviewer"]))))).toBe(true)
  await s.claim("implementer")
  await s.talk("implementer", impl.id, (t) => t.done("implemented"))
  expect(await s.state(parent.id)).toBe("waiting")
  await s.claim("reviewer")
  await s.talk("reviewer", rev.id, (t) => t.done("reviewed"))
  expect(await s.state(parent.id)).toBe("ready")
  expect((await s.claim("lead")).task.id).toBe(parent.id)
  await s.talk("lead", parent.id, (t) => t.done("shipped"))
  expect(await s.state(root.id)).toBe("ready")
  await s.claim("orchestrator")
  await s.talk("orchestrator", root.id, (t) => t.done("result"))
  const thread = await s.run("owner", Read.use((r) => r.thread(root.id)))
  expect(thread.task.result).toEqual(Option.some("result"))
  expect(thread.messages.at(-1)?.text).toBe("done: result")
})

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

check("failure answer then completion readies parent", async (s) => {
  const { parent } = await s.lead()
  const one = await s.child(parent.id)
  await s.talk("lead", parent.id, (t) => t.wait())
  const claim = await s.claim("implementer")
  await s.run("implementer", Claims.use((c) => c.fail(claim, "failed")))
  const failed = await s.claim("lead")
  expect(failed.task.kind).toBe("failed")
  await s.talk("lead", failed.task.id, (t) => t.answer(failed.task.id, "retry"))
  expect(await s.state(one.id)).toBe("ready")
  await s.claim("implementer")
  await s.talk("implementer", one.id, (t) => t.done("done"))
  expect(await s.state(parent.id)).toBe("ready")
})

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
  await tb.intake(q3.id)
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
  await tb.intake(q1up.id)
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
  await tb.intake(q3.id)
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
  await tb.intake(q3.id)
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

  // The owner replies from the web app: their own principal, no ab.from. The intake links it to the question.
  const reply = await tb.run(Board.use((b) => b.reply(thread, "yes, ship it")).pipe(Effect.provide(tb.web)))
  expect(reply.author).toBe("token:user:person")
  expect(reply.labels["ab.from"]).toBeUndefined()
  await tb.intake(thread)
  expect((await s.claim("orchestrator")).task.id).toBe(q2.id)
  const seen = await s.run("orchestrator", Read.use((r) => r.thread(q2.id)), { task: q2.id })
  expect(seen.messages.map((m) => m.text)).toContain(`answer: yes, ship it (owner's reply ${reply.id})`)

  // Not the owner's (posted after the intake, which reads every unsigned reply as the owner's): a role's profile with no ab.from, and the owner's principal labelled as an agent.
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
  await tb.intake(root.id)
  expect(await s.state(root.id)).toBe("ready")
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

check("1000 character done completes and records result", async (s) => {
  const { parent } = await s.lead()
  const one = await s.child(parent.id)
  await s.claim("implementer")
  const outcome = await s.talk("implementer", one.id, (t) => Effect.exit(t.done("d".repeat(1000))))
  expect(Exit.isSuccess(outcome)).toBe(true)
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

check("an orchestrator's own question to the owner blocks its request", async (s, tb) => {
  const root = await tb.request("owner request")
  expect((await s.claim("orchestrator")).task.id).toBe(root.id)
  await s.talk("orchestrator", root.id, (t) => t.ask("which project is this for?"))
  expect(await s.state(root.id)).toBe("blocked")
  expect((await s.run("owner", Read.use((r) => r.questions()))).map((x) => x.task.id)).toEqual([root.id])
})
