/** The one human gate over the board. See Approval.ts. */
import { Effect, Layer, Option } from "effect"
import { Board, type Labels, TaskId } from "./Board.ts"
import { Caller } from "./Caller.ts"
import { mainChannel, ownerOnlyRefusal, projectContextChannel, workChannel } from "./chain.ts"
import { Approval, type AgentOverride, type PendingApproval } from "./Approval.ts"
import { startProjectReview } from "./Closing.ts"
import { prdTicket } from "./Doc.ts"
import { Entries, projectOfNote } from "./Entries.ts"
import { NotAllowed } from "./errors.ts"
import { askingIds, label, taskLabels } from "./internal.ts"
import {
  agentFor,
  buildOrder,
  nextValue,
  parseTasks,
  phaseRole,
  projectPhases,
  type ReleasePlan,
  releaseRequest,
  routeFor,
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

    /** How long an unfinished approve holds its claim before another may take over (a crashed one). */
    const CLAIM_STALE_MS = 10 * 60_000

    /**
     * Claim approving the project, atomically: one approve at a time per project, whatever PRD
     * version each read. Each claim is a message in `context/<project>` (`ab.approval = <project>
     * claim`) posted under the id `ab:approve:<project>:<n>`, n the number of claims before it, and
     * labelled with this call's nonce. Two calls that saw the same n post under one id: the board
     * keeps the first, and the other is refused. A call that sees a claim still held (not retired by
     * a failed approve, not stale from a crashed one) is refused too.
     */
    const claimApproval = (project: string) =>
      Effect.gen(function*() {
        const nonce = crypto.randomUUID()
        const channel = projectContextChannel(project)
        const which = { [label.approval]: `${project} claim` }
        const busy = () => refuse("approve", `another approve of ${project} is running now; if it failed, run approve again`)
        const before = yield* board.threads(channel, which)
        const held = before.find((t) =>
          t.root.labels[label.retired] === undefined && Date.now() - t.root.at.epochMilliseconds <= CLAIM_STALE_MS
        )
        if (held !== undefined) return yield* busy()
        // A stale claim (its approve crashed) is retired before this one is made.
        for (const t of before) {
          if (t.root.labels[label.retired] === undefined) yield* board.addLabels(t.root.id, { [label.retired]: "stale" })
        }
        const posted = yield* board.post(
          channel,
          `approve ${project} (claim ${before.length + 1})`,
          { ...which, [label.approvalClaim]: nonce },
          `ab:approve:${project}:${before.length}`,
        ).pipe(Effect.catchIf((e) => e.code === "duplicate_id", () => busy()))
        // The same principal posting under a taken id gets the first message back: someone else's.
        if (posted.labels[label.approvalClaim] !== nonce) return yield* busy()
        return posted.id
      })

    /**
     * One row's build task, made idempotently: its message is posted under an id derived from the
     * project, PRD version and row, so an approve run again after a failure finds the tasks it made
     * and makes only the missing ones. `ab.for` goes on last, once its needs are set, so no runner
     * claims it before it waits on the rows in its `after`.
     */
    const buildTask = (project: string, version: number, text: string, labels: Labels, needs: ReadonlyArray<TaskId>, row: string) =>
      Effect.gen(function*() {
        const { [label.for]: forRole, ...early } = labels
        const posted = yield* board.post(workChannel(project), text, early, `ab:build:${project}:v${version}:${row}`)
        const task = yield* board.makeTask(posted.id)
        const same = task.needs.length === needs.length && needs.every((n) => task.needs.includes(n))
        if (!same && task.state !== "claimed") yield* board.setNeeds(task.id, needs)
        if (task.labels[label.for] === undefined) yield* board.addLabels(task.id, { [label.for]: forRole! })
        return task.id
      })

    const approve = Effect.fn("Approval.approve")(function*(project: string, plan: ReleasePlan, overrides: ReadonlyArray<AgentOverride> = []) {
      const ownerOnly = ownerOnlyRefusal(role, "approve")
      if (Option.isSome(ownerOnly)) return yield* refuse("approve", ownerOnly.value)
      const noteId = yield* projectNoteOf("approve", project)
      const approvedAlready = (version: string) =>
        refuse("approve", `${project} is approved already (PRD v${version}); its build tasks exist`)
      const already = (yield* board.thread(noteId)).root.labels[label.approved]
      if (already !== undefined) return yield* approvedAlready(already)

      // One approve per project at a time, from before any --agent write to the last build task.
      const claim = yield* claimApproval(project)
      const work = Effect.gen(function*() {
        // An approve that finished while this one waited to claim.
        const now = (yield* board.thread(noteId)).root.labels[label.approved]
        if (now !== undefined) return yield* approvedAlready(now)
        let prd = yield* entries.doc({ project })
        if (prd.version === 0) return yield* refuse("approve", `${project} has no PRD yet: the plan saves one, then asks for approval`)
        let text = prd.text
        for (const o of overrides) {
          const changed = setRowAgent(text, o.row, o.agent)
          if (changed === undefined) {
            const rows = parseTasks(text).rows.map((r) => r.id)
            return yield* refuse("approve", `--agent ${o.row}=${o.agent}: the PRD's Tasks has no row ${o.row} (it has: ${rows.join(", ") || "none"})`)
          }
          text = changed
        }
        // Checked before anything is written: a refused approve leaves the PRD as it was.
        const edited = text !== prd.text
        const checked = releaseRequest(project, edited ? prd.version + 1 : prd.version, text, plan)
        if (checked.problems.length > 0) {
          return yield* refuse("approve", `the PRD of ${project} (v${prd.version}) is not ready: ${checked.problems.join("; ")}`)
        }
        // The owner's changes go into the PRD, as a new version, so the PRD says who builds what.
        if (edited) {
          const reason = `approved with ${overrides.map((o) => `${o.row} → ${o.agent}`).join(", ")}`
          yield* entries.docUpdate({ project }, text, prd.version, reason)
          prd = yield* entries.doc({ project })
        }
        const version = prd.version
        const request = releaseRequest(project, version, prd.text, plan)

        // Tasks an earlier, failed approve made from another version: never started, so withdrawn.
        const stale = yield* board.listTasks(workChannel(project), { state: "open", labels: { [label.phase]: request.phases[0]! } })
        for (const t of stale) {
          if (t.labels[label.prdVersion] !== String(version) && t.labels[label.parent] === undefined) {
            yield* board.cancel(t.id, `approve of ${project} moved to PRD v${version}`)
          }
        }
        const { order } = buildOrder(parseTasks(prd.text, plan.routes).rows)
        // The PRD's ticket, when its Source names one (LIN-42, #123), names each build task's branch.
        const ticket = prdTicket(prd.text)
        const ticketLabel: Labels = ticket !== undefined && /^([A-Z][A-Z0-9]*-\d+|#\d+)$/.test(ticket) ? { [label.ticket]: ticket } : {}
        // The phases that close the project once every row's review is done, carried on every phase task.
        const closing = projectPhases(plan.order).map((p) => ({ phase: p, agent: routeFor(plan.routes, p) }))
        const made = new Map<string, TaskId>()
        const tasks: Array<{ row: string; id: TaskId; agent: string | undefined }> = []
        for (const row of order) {
          const [first, ...rest] = request.phases
          const agent = agentFor(row, first!, plan.routes)
          const labels: Labels = {
            ...taskLabels({ for: phaseRole(first!), from: "owner", kind: "assign", project: Option.some(project), parent: Option.none() }),
            [label.phase]: first!,
            [label.row]: row.id,
            [label.prdVersion]: String(version),
            ...ticketLabel,
            ...(row.base === undefined ? {} : { [label.base]: row.base }),
            ...(closing.length === 0 ? {} : { [label.close]: nextValue(closing) }),
            ...(agent === undefined ? {} : { [label.agent]: agent }),
            ...(rest.length === 0 ? {} : { [label.next]: nextValue(rest.map((p) => ({ phase: p, agent: agentFor(row, p, plan.routes) }))) }),
          }
          const needs = row.after.flatMap((a) => (made.has(a) ? [made.get(a)!] : []))
          const id = yield* buildTask(project, version, rowLine(row, agent), labels, needs, row.id)
          made.set(row.id, id)
          tasks.push({ row: row.id, id, agent })
        }
        // Approved only once every row has its task: a failure before this can be run again.
        yield* board.addLabels(noteId, { [label.approved]: String(version) })
        return { version, tasks }
      })
      // A failure or refusal gives the claim up, so approve can run again and finish what this one started.
      const { version, tasks } = yield* work.pipe(
        Effect.tapError(() => Effect.ignore(board.addLabels(claim, { [label.retired]: "yes" }))),
      )

      // The owner's reply to each approval ask, naming it: the take-in watch (TakeIn) wakes the task that asked.
      const answered: Array<TaskId> = []
      const list = tasks.map((t) => `${t.row} #${t.id} (${t.agent ?? "open"})`).join(", ")
      for (const p of yield* waiting(project)) {
        yield* board.reply(p.thread, `approved ${project} at PRD v${version}: build started, ${list}`, {
          [label.from]: "owner",
          [label.answers]: p.ask,
        })
        answered.push(p.ask)
      }
      for (const t of yield* board.threads(mainChannel)) {
        if (t.root.labels[label.approval] === project) yield* board.removeLabels(t.root.id, [label.approval])
      }
      return { project, version, tasks, answered }
    })

    const reviewProject = Effect.fn("Approval.reviewProject")(function*(project: string) {
      if (role !== "owner" && role !== "orchestrator") {
        return yield* refuse("project review", "only the owner and the orchestrator hand a project to its review")
      }
      const work = yield* board.listTasks(workChannel(project), { state: "all", labels: { [label.project]: project } })
      if (!work.some((t) => t.labels[label.row] !== undefined)) {
        return yield* refuse("project review", `${project} has no approved tasks: there is nothing to review and merge`)
      }
      const started = yield* startProjectReview(board, project, role, { whenReviewed: false })
      return yield* Option.match(started, {
        onNone: () => refuse("project review", `the review of ${project} is being started by another call; run it again to see it`),
        onSome: Effect.succeed,
      })
    })

    return Approval.of({ release, approve, pending, reviewProject })
  }),
)
