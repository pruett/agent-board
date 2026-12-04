/**
 * The UI acceptance scenario, seeded on a World's board by the real roles through the protocol layers,
 * each with its own minted token (never by poking VB):
 * - R1: an open request nobody has picked up.
 * - R2: a request the orchestrator assigned to a lead in the project; the lead asked, and the
 *   orchestrator passed the question up to the owner, so an open ask `for` owner waits in the inbox.
 * - R3: a request done by an implementer → lead → orchestrator, with a result.
 * Written for the Mac check; the web check's test/support/ui-scenario.ts has the same shape.
 */
import { Duration, Effect, Option } from "effect"
import { Board, Claims, Intake, protocolLayer, Read, type Role, Talk, TaskId, type TaskState } from "@agent-board/protocol"
import type { World } from "./cli-world.ts"

export interface Scenario {
  readonly project: string
  readonly r1: TaskId
  readonly r2: TaskId
  /** The lead's task under R2: blocked on its question. */
  readonly lead2: TaskId
  /** The lead's question, held by the orchestrator, waiting on the owner's answer through needs. */
  readonly leadAsk: TaskId
  /** The question for the owner. */
  readonly ownerAsk: TaskId
  readonly question: string
  readonly r3: TaskId
  readonly lead3: TaskId
  readonly impl3: TaskId
  readonly result3: string
}

/** Runs an effect as `role` on the world's board, with this current task and project. */
export const asRole = <A, E>(
  w: World,
  role: Role,
  effect: Effect.Effect<A, E, any>,
  opts: { readonly task?: TaskId; readonly project?: string } = {},
): Promise<A> => {
  const layer = protocolLayer(
    { url: w.board.url, token: w.settings().token },
    { role, machine: w.settings().machine, project: Option.fromNullishOr(opts.project), task: Option.fromNullishOr(opts.task) },
    { wait: Duration.millis(300), poll: Duration.millis(50) },
  )
  return Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, E>)
}

export const stateOf = (w: World, id: TaskId): Promise<TaskState> =>
  asRole(w, "owner", Read.use((r) => r.thread(id)).pipe(Effect.map((t) => t.task.state)))

/** The next task for `role`, claimed as a runner would; it must be `expected`. */
const claim = async (w: World, role: Role, expected: TaskId, project?: string) => {
  const got = await asRole(w, role, Claims.use((c) => c.next([role], project ? { projects: [project] } : undefined)))
  if (Option.isNone(got)) throw new Error(`nothing ready for ${role}; expected #${expected}`)
  if (got.value.task.id !== expected) throw new Error(`${role} claimed #${got.value.task.id}; expected #${expected}`)
}

export async function seedScenario(w: World, project = "p"): Promise<Scenario> {
  const talk = <A, E>(role: Role, task: TaskId, f: (t: Talk["Service"]) => Effect.Effect<A, E>, p?: string) =>
    asRole(w, role, Talk.use(f), { task, project: p })
  /** The owner starts a thread in main; the orchestrator's intake makes its task, as the runner would. */
  const request = async (text: string) => {
    const posted = await asRole(w, "owner", Talk.use((t) => t.request(text)))
    await asRole(w, "orchestrator", Intake.use((i) => i.thread(posted.id)))
    const found = await asRole(w, "orchestrator", Board.use((b) => b.thread(posted.id)))
    return TaskId.make(found.root.labels["ab.task"]!)
  }

  /** Owner requests; the orchestrator assigns a lead in the project and waits; the lead claims. */
  const toLead = async (text: string, brief: string) => {
    const r = await request(text)
    await claim(w, "orchestrator", r)
    await talk("orchestrator", r, (t) => t.triage({ intent: "work", summary: "test work", projects: [project] }))
    const lead = (await talk("orchestrator", r, (t) => t.assign({ to: "lead", brief, project }))).id
    await talk("orchestrator", r, (t) => t.wait())
    await claim(w, "lead", lead, project)
    return { r, lead }
  }

  // R3 first, so it is the oldest; then R2; R1 last, so nothing claims it.
  const result3 = "The export job retries 3 times, 2 s apart (PR 88)"
  const third = await toLead("Add retry to the export job", "Ship retry for the export job")
  const impl3 = (await talk("lead", third.lead, (t) => t.assign({ to: "implementer", brief: "Add retry to export" }), project)).id
  await talk("lead", third.lead, (t) => t.wait(), project)
  await claim(w, "implementer", impl3, project)
  await talk("implementer", impl3, (t) => t.done("Retry added in PR 88, tests pass"), project)
  await claim(w, "lead", third.lead, project)
  await talk("lead", third.lead, (t) => t.done("Retry shipped in PR 88"), project)
  await claim(w, "orchestrator", third.r)
  await talk("orchestrator", third.r, (t) => t.done(result3))

  const question = "Which database should the report use: Postgres or SQLite?"
  const second = await toLead("Build the weekly report", "Build the weekly report in p")
  const leadAsk = (await talk("lead", second.lead, (t) => t.ask(question), project)).id
  await claim(w, "orchestrator", leadAsk)
  const ownerAsk = (await talk("orchestrator", leadAsk, (t) => t.ask(question), project)).id

  const r1 = await request("Tidy the README")

  return { project, r1, r2: second.r, lead2: second.lead, leadAsk, ownerAsk, question, r3: third.r, lead3: third.lead, impl3, result3 }
}
