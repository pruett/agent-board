/**
 * Triage: the orchestrator records what the owner wants from a request, against the Intent schema,
 * and the intent decides whether it may assign from it and where. A classifier may propose one first.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect, Exit, Layer, Option } from "effect"
import {
  Board,
  Claims,
  Classifier,
  decodeIntentJson,
  Intake,
  IntakeLive,
  type Proposal,
  type Role,
  Talk,
  TaskId,
} from "@agent-board/protocol"
import { decide, request as jevRequest } from "../packages/cli/src/jev.ts"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"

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
    IntakeLive.pipe(
      Layer.provide(tb.boardAs("orchestrator")),
      Layer.provide(Layer.succeed(Classifier, Classifier.of({ propose: () => Effect.succeed(proposal) }))),
    )
  const requestWith = async (text: string, proposal: Option.Option<Proposal>) => {
    const posted = await as("owner", Talk.use((t) => t.request(text)))
    await Effect.runPromise(Intake.use((i) => i.thread(posted.id)).pipe(Effect.provide(proposing(proposal))))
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
    expect(Object.keys(jevRequest("x", []).questions)).toEqual(["intent"])
    expect(Object.keys(jevRequest("x", [P]).questions)).toEqual(["intent", "aboutProject", "project"])
  })
})
