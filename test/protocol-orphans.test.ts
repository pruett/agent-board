/**
 * Sessions recorded on their tasks (`Claims.started`, `orphans`, `reclaim`), so a runner started
 * later picks up what an earlier one left; a question passed up the chain, whose answer reaches the
 * asker's thread without pointing at tasks the asker cannot read; and a failure raised where the
 * parent looks.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { Board, Claims, mainChannel, Read, RecordedSession, type Role, Talk, type TaskId } from "@agent-board/protocol"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"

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

test("an answer from the owner reaches the lead's thread, with no reference to a task in main", async () => {
  const { lead, impl } = await toImplementer("ask up")
  await claimed("implementer")
  const ask1 = await talk("implementer", impl.id, (t) => t.ask("retry 3 times or until timeout?"))
  // The lead cannot answer: it asks the orchestrator, which asks the owner.
  await claimed("lead")
  const ask2 = await talk("lead", ask1.id, (t) => t.ask("passing up: retry 3 times or until timeout?"))
  await claimed("orchestrator")
  const ask3 = await talk("orchestrator", ask2.id, (t) => t.ask("the implementer asks: retries?"))
  expect(ask3.channel).toBe(mainChannel)
  await as("owner", Talk.use((t) => t.answer(ask3.id, "OWNER-SAYS: 5 times")))
  await tb.intake(ask3.id) // the orchestrator's runner passes the owner's reply on
  await claimed("orchestrator")
  const forOrch = await as("orchestrator", Read.use((r) => r.thread(ask2.id)))
  expect(forOrch.messages.some((m) => m.text.includes("OWNER-SAYS: 5 times"))).toBe(true)
  await talk("orchestrator", ask2.id, (t) => t.answer(ask2.id, "OWNER-SAYS: 5 times"))

  // The lead's woken question: the answer is there, and nothing names #ask3, which it cannot read.
  const woken = await claimed("lead")
  expect(woken.task.id).toBe(ask1.id)
  const thread = await as("lead", Read.use((r) => r.thread(ask1.id)))
  const text = thread.messages.map((m) => m.text).join("\n")
  expect(text).toContain("answer: OWNER-SAYS: 5 times")
  expect(text).not.toContain(`#${ask3.id}`)
  const refused = await as("lead", Effect.exit(Board.use((b) => b.task(ask3.id))))
  expect(refused._tag).toBe("Failure")
  expect(lead.id).toBeDefined()
})

test("a lead that fails a failure from the work channel raises it in p/<project>, where the orchestrator looks", async () => {
  const { impl } = await toImplementer("fail up")
  const c = await claimed("implementer")
  await as("implementer", Claims.use((x) => x.fail(c, "could not start a session")))
  const heard = await claimed("lead")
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

