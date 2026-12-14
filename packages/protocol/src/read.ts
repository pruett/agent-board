/** Read verbs: inbox, projectTasks, readThread, and projectReport. */
import { Effect } from "effect"
import { Board, type BoardTask } from "./Board.ts"
import type { BoardError } from "./errors.ts"
import {
  Caller,
  type ClosingTask,
  label,
  mainChannel,
  projectChannel,
  projectOfChannel,
  type ProjectReport,
  type RowReport,
  type Task,
  type TaskId,
  type Thread,
  workChannel,
} from "./model.ts"
import { matchesRouting, roleTaskQueries, type RoutingFilter, toTask } from "./tasks.ts"

export interface InboxOptions extends RoutingFilter {
  readonly project?: string | undefined
}

export const inbox = Effect.fn("Protocol.inbox")(function*(
  opts: InboxOptions = {},
): Effect.fn.Return<ReadonlyArray<Task>, BoardError, Board | Caller> {
  const caller = yield* Caller
  const board = yield* Board
  const project = opts.project ?? caller.project
  const phases = opts.phases ?? (caller.phase ? [caller.phase] : undefined)
  const agents = opts.agents ?? (caller.agent ? [caller.agent] : undefined)
  if (caller.role === "owner") {
    const open = yield* board.listTasks(mainChannel, { state: "open" })
    return open
      .filter((t) => Boolean(t.labels[label.asking] || t.labels[label.approval] || t.labels[label.for] === "owner"))
      .filter((t) => !project || (t.labels[label.project] ?? projectOfChannel(t.channel)) === project)
      .filter((t) => matchesRouting(t, { phases, agents }))
      .map(toTask)
  }
  const queries = roleTaskQueries(caller.role, project)
  const out: Array<Task> = []
  for (const q of queries) {
    const list = yield* board
      .listTasks(q.ch, { state: "open", labels: q.labels })
      .pipe(Effect.catchIf((e) => e.status === 403 || e.status === 404, () => Effect.succeed([])))
    for (const t of list) {
      if (matchesRouting(t, { phases, agents })) out.push(toTask(t))
    }
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || Number(a.id) - Number(b.id))
})

export const projectTasks = Effect.fn("Protocol.projectTasks")(function*(
  project: string,
  state: "open" | "all" = "open",
): Effect.fn.Return<ReadonlyArray<Task>, BoardError, Board> {
  const board = yield* Board
  const [work, proj] = yield* Effect.all([
    board.listTasks(workChannel(project), { state }).pipe(Effect.catchIf((e) => e.status === 404, () => Effect.succeed([]))),
    board.listTasks(projectChannel(project), { state }).pipe(Effect.catchIf((e) => e.status === 404, () => Effect.succeed([]))),
  ])
  return [...proj, ...work].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || Number(a.id) - Number(b.id)).map(toTask)
})

const optionalRelatedTaskResult = Effect.fnUntraced(function*(id: TaskId | undefined, expectedPhase?: string) {
  if (!id) return undefined
  const prev = yield* Board.use((b) => b.task(id)).pipe(
    Effect.catchIf((e) => e.status === 404, () => Effect.succeed(undefined)),
  )
  if (!prev || (expectedPhase && prev.labels[label.phase] !== expectedPhase)) return undefined
  return prev.result
})

export const readThread = Effect.fn("Protocol.readThread")(function*(id: TaskId): Effect.fn.Return<Thread, BoardError, Board> {
  const board = yield* Board
  const [t, raw] = yield* Effect.all([board.task(id), board.thread(id)])
  const messages = raw.replies.map((r) => ({
    id: r.id,
    from: r.labels[label.from] ?? r.author,
    text: r.text,
    at: r.at,
  }))
  const returned = yield* optionalRelatedTaskResult(t.labels[label.returned] as TaskId | undefined)
  const proof = t.labels[label.phase] === "review"
    ? yield* optionalRelatedTaskResult(t.labels[label.parent] as TaskId | undefined, "verify")
    : undefined

  return {
    task: toTask(t),
    messages,
    ...(returned ? { returned } : {}),
    ...(proof ? { proof } : {}),
  }
})

export const projectReport = Effect.fn("Protocol.projectReport")(function*(
  project: string,
): Effect.fn.Return<ProjectReport, BoardError, Board> {
  const board = yield* Board
  const [work, proj] = yield* Effect.all([
    board.listTasks(workChannel(project), { state: "all" }).pipe(Effect.catchIf((e) => e.status === 404, () => Effect.succeed([]))),
    board.listTasks(projectChannel(project), { state: "all" }).pipe(Effect.catchIf((e) => e.status === 404, () => Effect.succeed([]))),
  ])

  const latestByRow = new Map<string, BoardTask>()
  const failuresByRow = new Map<string, number>()
  const returnsByRow = new Map<string, number>()
  const closing: Array<ClosingTask> = []
  const misses: Array<string> = []

  for (const t of work) {
    const phase = t.labels[label.phase]
    if (!phase || t.state === "canceled") continue
    const row = t.labels[label.row]
    if (!row) {
      closing.push({ task: t.id, phase, state: t.state })
      continue
    }
    const prev = latestByRow.get(row)
    if (!prev || Number(t.id) > Number(prev.id)) latestByRow.set(row, t)
    const f = Number(t.labels[label.failures] ?? "0")
    if (f > (failuresByRow.get(row) ?? 0)) failuresByRow.set(row, f)
    const r = Number(t.labels[label.returns] ?? "0")
    if (r > (returnsByRow.get(row) ?? 0)) returnsByRow.set(row, r)
    if (t.state === "failed") misses.push(`${row} ${phase} #${t.id} failed${t.result ? `: ${t.result}` : ""}`)
  }

  for (const t of proj) {
    const phase = t.labels[label.phase]
    if (!phase || t.state === "canceled") continue
    if (phase === "learn") closing.push({ task: t.id, phase, state: t.state })
    if (t.labels[label.about]) misses.push(`escalated #${t.id} (about #${t.labels[label.about]}): ${t.text.split("\n")[0]}`)
  }

  const rows: Array<RowReport> = [...latestByRow.entries()]
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
    .map(([row, t]) => ({
      row,
      task: t.id,
      phase: t.labels[label.phase]!,
      state: t.state,
      ...(t.labels[label.agent] ? { agent: t.labels[label.agent] } : {}),
      ...(t.labels[label.pr] ? { pr: t.labels[label.pr] } : {}),
      ...(t.labels[label.head] ? { head: t.labels[label.head] } : {}),
      ...(t.labels[label.branch] ? { branch: t.labels[label.branch] } : {}),
      failures: failuresByRow.get(row) ?? 0,
      returns: returnsByRow.get(row) ?? 0,
    }))

  return { project, rows, closing, misses }
})
