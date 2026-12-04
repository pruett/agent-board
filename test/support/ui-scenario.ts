/**
 * The UI acceptance scenario, seeded on a running board through the protocol as the real roles (each
 * with its own token, never by poking VB). Renderer-free: the web and macOS checks both start from it.
 *
 *   R1  a request left open in main; nobody claims it.
 *   R2  a request the orchestrator assigns to a lead in the project; the lead asks, the orchestrator
 *       passes the question up, so an open ask for the owner sits in main.
 *   R3  a request run down to an implementer who is done; lead done, orchestrator done: completed.
 */
import { Duration, Effect, Option } from "effect"
import { Board, Claims, Intake, protocolLayer, Read, type Role, Talk, type Task, TaskId } from "@agent-board/protocol"

export interface ScenarioBoard {
  /** The board's mount, e.g. `http://127.0.0.1:<port>/api/board`. */
  readonly url: string
  /** The board's token, shared by every role. */
  readonly token: string
  /** The project the work goes to; default `p`. */
  readonly project?: string
  readonly machine?: string
}

export interface Scenario {
  readonly project: string
  readonly r1: { readonly request: TaskId; readonly brief: string }
  readonly r2: {
    readonly request: TaskId
    readonly brief: string
    /** The lead's task, blocked on its question. */
    readonly lead: TaskId
    /** The lead's question to the orchestrator, waiting on the owner's ask. */
    readonly leadAsk: TaskId
    /** The orchestrator's question for the owner: open, `for` owner, in main. */
    readonly ownerAsk: TaskId
    readonly question: string
  }
  readonly r3: {
    readonly request: TaskId
    readonly brief: string
    readonly lead: TaskId
    readonly implementer: TaskId
    readonly result: string
  }
}

export const scenarioText = {
  r1: "Rotate the staging certificates",
  r2: "Add retry to the export job",
  r3: "Write the release notes",
  question: "Retry 3 times, or until the 60 s timeout?",
  r3Result: "Release notes published in docs/releases.md",
} as const

/** Runs `effect` as `role` on this board, with this current task. */
export const actAs = (board: ScenarioBoard) =>
<A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { readonly task?: TaskId; readonly project?: string } = {}): Promise<A> => {
  const layer = protocolLayer(
    { url: board.url, token: board.token },
    {
      role,
      machine: board.machine ?? "m1",
      project: Option.fromNullishOr(opts.project),
      task: Option.fromNullishOr(opts.task),
    },
    { wait: Duration.seconds(5), poll: Duration.millis(50) },
  )
  return Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, E>)
}

export async function seedScenario(board: ScenarioBoard): Promise<Scenario> {
  const project = board.project ?? "p"
  const as = actAs(board)
  const inProject = (role: Role) => (role === "owner" || role === "orchestrator" ? undefined : project)
  const claim = async (role: Role, expected: TaskId): Promise<void> => {
    const got = await as(role, Claims.use((c) => c.next([role], { projects: [project] })), { project: inProject(role) })
    const id = Option.map(got, (c) => c.task.id)
    if (!Option.contains(id, expected)) throw new Error(`${role} claimed ${Option.getOrElse(id, () => "nothing")}, not #${expected}`)
  }
  const talk = <A, E>(role: Role, task: TaskId, f: (t: Talk["Service"]) => Effect.Effect<A, E>) =>
    as(role, Talk.use(f), { task, project: inProject(role) })
  /** The owner starts a thread in main; the orchestrator's intake makes its task, as the runner would. */
  const request = async (text: string) => {
    const posted = await as("owner", Talk.use((t) => t.request(text)))
    await as("orchestrator", Intake.use((i) => i.thread(posted.id)))
    const found = await as("orchestrator", Board.use((b) => b.thread(posted.id)))
    return { id: TaskId.make(found.root.labels["ab.task"]!), channel: "orchestrator", thread: posted.id }
  }

  // R2 first, while it is the only ready request: down to a lead, whose question goes up to the owner.
  const r2 = await request(scenarioText.r2)
  await claim("orchestrator", r2.id)
  await talk("orchestrator", r2.id, (t) => t.triage({ intent: "work", summary: "test work", projects: [project] }))
  const lead2 = await talk("orchestrator", r2.id, (t) => t.assign({ to: "lead", project, brief: `lead: ${scenarioText.r2}` }))
  await talk("orchestrator", r2.id, (t) => t.wait())
  await claim("lead", lead2.id)
  const leadAsk = await talk("lead", lead2.id, (t) => t.ask(scenarioText.question))
  await claim("orchestrator", leadAsk.id)
  const ownerAsk = await talk("orchestrator", leadAsk.id, (t) => t.ask(scenarioText.question))

  // R3: all the way down and back up.
  const r3 = await request(scenarioText.r3)
  await claim("orchestrator", r3.id)
  await talk("orchestrator", r3.id, (t) => t.triage({ intent: "work", summary: "test work", projects: [project] }))
  const lead3 = await talk("orchestrator", r3.id, (t) => t.assign({ to: "lead", project, brief: `lead: ${scenarioText.r3}` }))
  await talk("orchestrator", r3.id, (t) => t.wait())
  await claim("lead", lead3.id)
  const impl3 = await talk("lead", lead3.id, (t) => t.assign({ to: "implementer", brief: `implement: ${scenarioText.r3}` }))
  await talk("lead", lead3.id, (t) => t.wait())
  await claim("implementer", impl3.id)
  await talk("implementer", impl3.id, (t) => t.done("notes drafted"))
  await claim("lead", lead3.id)
  await talk("lead", lead3.id, (t) => t.done("notes reviewed and merged"))
  await claim("orchestrator", r3.id)
  await talk("orchestrator", r3.id, (t) => t.done(scenarioText.r3Result))

  // R1 last, so no claim above could take it.
  const r1 = await request(scenarioText.r1)

  return {
    project,
    r1: { request: r1.id, brief: scenarioText.r1 },
    r2: { request: r2.id, brief: scenarioText.r2, lead: lead2.id, leadAsk: leadAsk.id, ownerAsk: ownerAsk.id, question: scenarioText.question },
    r3: { request: r3.id, brief: scenarioText.r3, lead: lead3.id, implementer: impl3.id, result: scenarioText.r3Result },
  }
}

/** One task as the owner reads it. */
export const taskAsOwner = (board: ScenarioBoard, id: TaskId): Promise<Task> =>
  actAs(board)("owner", Read.use((r) => r.thread(id)).pipe(Effect.map((t) => t.task)))
