/** The one human gate over the board. See Approval.ts. */
import { Effect, Layer, Option } from "effect"
import { Board, type BoardTask, type Labels, TaskId } from "./Board.ts"
import { Caller } from "./Caller.ts"
import { mainChannel, ownerOnlyRefusal, workChannel } from "./chain.ts"
import { Approval, type AgentOverride, type PendingApproval } from "./Approval.ts"
import { Entries, projectOfNote } from "./Entries.ts"
import { NotAllowed } from "./errors.ts"
import { askingIds, label, taskLabels } from "./internal.ts"
import {
  agentFor,
  buildOrder,
  nextValue,
  parseTasks,
  phaseRole,
  type ReleasePlan,
  releaseRequest,
  rowLine,
  setRowAgent,
} from "./Release.ts"

export const ApprovalLive: Layer.Layer<Approval, never, Board | Caller | Entries> = Layer.effect(
  Approval,
  Effect.gen(function*() {
    const board = yield* Board
    const caller = yield* Caller
    const entries = yield* Entries
    const role = caller.role

    const refuse = (verb: string, reason: string) => Effect.fail(new NotAllowed({ role, verb, reason }))

    /** The project's note in the org's context, whose root carries `ab.approved`; refused when there is no such open project. */
    const projectNoteOf = (verb: string, project: string) =>
      entries.show("org").pipe(
        Effect.map((all) => all.find((e) => e.kind === "note" && projectOfNote(e.text) === project)),
        Effect.flatMap((note) =>
          note === undefined || note.kind !== "note"
            ? refuse(verb, `there is no open project ${project} (agent-board project new ${project})`)
            : Effect.succeed(TaskId.make(note.id))
        ),
      )

    const release = Effect.fn("Approval.release")(function*(project: string, plan: ReleasePlan) {
      const prd = yield* entries.doc({ project })
      return releaseRequest(project, prd.version, prd.text, plan)
    })

    /** The approval asks for a project still waiting on the owner, in main. */
    const waiting = (project?: string) =>
      Effect.gen(function*() {
        const out: Array<PendingApproval> = []
        for (const t of yield* board.threads(mainChannel)) {
          const named = t.root.labels[label.approval]
          if (named === undefined || (project !== undefined && named !== project)) continue
          const found = yield* board.thread(t.root.id)
          const asks = found.replies.filter((r) => r.labels[label.approval] === named && r.labels[label.about] !== undefined)
          const asking = askingIds(t.root.labels[label.asking])
          for (const a of asks) {
            const id = TaskId.make(a.labels[label.about]!)
            if (!asking.includes(id) || out.some((p) => p.ask === id)) continue
            const task = yield* board.task(id).pipe(Effect.option)
            if (Option.isSome(task) && task.value.state === "blocked") out.push({ project: named, thread: t.root.id, ask: id })
          }
        }
        return out
      })

    const pending = Effect.fn("Approval.pending")(function*() {
      if (role !== "owner") return []
      return yield* waiting()
    })

    const approve = Effect.fn("Approval.approve")(function*(project: string, plan: ReleasePlan, overrides: ReadonlyArray<AgentOverride> = []) {
      const ownerOnly = ownerOnlyRefusal(role, "approve")
      if (Option.isSome(ownerOnly)) return yield* refuse("approve", ownerOnly.value)
      const noteId = yield* projectNoteOf("approve", project)
      const note = yield* board.thread(noteId)
      const already = note.root.labels[label.approved]
      if (already !== undefined) return yield* refuse("approve", `${project} is approved already (PRD v${already}); its build tasks exist`)

      // The owner's changes go into the PRD first, as a new version, so the PRD says who builds what.
      let prd = yield* entries.doc({ project })
      if (prd.version === 0) return yield* refuse("approve", `${project} has no PRD yet: the intake saves one, then asks for approval`)
      let text = prd.text
      for (const o of overrides) {
        const changed = setRowAgent(text, o.row, o.agent)
        if (changed === undefined) {
          const rows = parseTasks(text).map((r) => r.id)
          return yield* refuse("approve", `--agent ${o.row}=${o.agent}: the PRD's Tasks has no row ${o.row} (it has: ${rows.join(", ") || "none"})`)
        }
        text = changed
      }
      if (overrides.length > 0 && text !== prd.text) {
        const reason = `approved with ${overrides.map((o) => `${o.row} → ${o.agent}`).join(", ")}`
        yield* entries.docUpdate({ project }, text, prd.version, reason)
        prd = yield* entries.doc({ project })
      }
      const request = releaseRequest(project, prd.version, prd.text, plan)
      if (request.problems.length > 0) {
        return yield* refuse("approve", `the PRD of ${project} (v${prd.version}) is not ready: ${request.problems.join("; ")}`)
      }

      // Labelled first: a second approve, even one racing this, finds it approved.
      yield* board.addLabels(noteId, { [label.approved]: String(prd.version) })

      const { order } = buildOrder(parseTasks(prd.text, plan.routes))
      const made = new Map<string, TaskId>()
      const tasks: Array<{ row: string; id: TaskId; agent: string | undefined }> = []
      for (const row of order) {
        const [first, ...rest] = request.phases
        const agent = agentFor(row, first!, plan.routes)
        const labels: Labels = {
          ...taskLabels({ for: phaseRole(first!), from: "owner", kind: "assign", project: Option.some(project), parent: Option.none() }),
          [label.phase]: first!,
          [label.row]: row.id,
          [label.prdVersion]: String(prd.version),
          ...(agent === undefined ? {} : { [label.agent]: agent }),
          ...(rest.length === 0 ? {} : { [label.next]: nextValue(rest.map((p) => ({ phase: p, agent: agentFor(row, p, plan.routes) }))) }),
        }
        const needs = row.after.flatMap((a) => (made.has(a) ? [made.get(a)!] : []))
        const task: BoardTask = yield* board.createTask({
          channel: workChannel(project),
          text: rowLine(row, agent),
          labels,
          ...(needs.length > 0 ? { needs } : {}),
        })
        made.set(row.id, task.id)
        tasks.push({ row: row.id, id: task.id, agent })
      }

      // The owner's reply to each approval ask, naming it: the intake's watch wakes the task that asked.
      const answered: Array<TaskId> = []
      const list = tasks.map((t) => `${t.row} #${t.id} (${t.agent ?? "open"})`).join(", ")
      for (const p of yield* waiting(project)) {
        yield* board.reply(p.thread, `approved ${project} at PRD v${prd.version}: build started, ${list}`, {
          [label.from]: "owner",
          [label.answers]: p.ask,
        })
        answered.push(p.ask)
      }
      for (const t of yield* board.threads(mainChannel)) {
        if (t.root.labels[label.approval] === project) yield* board.removeLabels(t.root.id, [label.approval])
      }
      return { project, version: prd.version, tasks, answered }
    })

    return Approval.of({ release, approve, pending })
  }),
)
