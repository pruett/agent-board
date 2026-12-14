/** Task lifecycle verbs: request, claim, renew, release, done, fail, ask, answer, cancel. */
import { Effect } from "effect"
import { Board, type BoardTask } from "./Board.ts"
import { BoardError, NoCurrentTask, NotAllowed } from "./errors.ts"
import {
  Caller,
  type Claim,
  label,
  type Labels,
  mainChannel,
  projectChannel,
  projectOfChannel,
  type Role,
  roles,
  type Task,
  type TaskId,
  type TaskRef,
  workChannel,
} from "./model.ts"
import { markProjectClosed } from "./docs.ts"
import { nextValue, parseNext, phaseRole, prOf, startProjectReview } from "./plan.ts"

const RESULT_MAX = 400
const FAILURES_TO_PLAN = 2
const RETURNS_TO_PLAN = 2

const summarize = (text: string): string => (text.length <= RESULT_MAX ? text : `${text.slice(0, RESULT_MAX - 1)}…`)

export const toTask = (t: BoardTask): Task => {
  const forRaw = t.labels[label.for]
  const forRole: Role = (roles as ReadonlyArray<string>).includes(forRaw ?? "") ? (forRaw as Role) : "orchestrator"
  const project = t.labels[label.project] ?? projectOfChannel(t.channel)
  return {
    id: t.id,
    channel: t.channel,
    text: t.text,
    state: t.state,
    from: t.labels[label.from] ?? t.author,
    for: forRole,
    ...(project ? { project } : {}),
    ...(t.labels[label.phase] ? { phase: t.labels[label.phase] } : {}),
    ...(t.labels[label.row] ? { row: t.labels[label.row] } : {}),
    ...(t.labels[label.agent] ? { agent: t.labels[label.agent] } : {}),
    ...(t.labels[label.pr] ? { pr: t.labels[label.pr] } : {}),
    ...(t.labels[label.head] ? { head: t.labels[label.head] } : {}),
    ...(t.labels[label.base] ? { base: t.labels[label.base] } : {}),
    ...(t.labels[label.branch] ? { branch: t.labels[label.branch] } : {}),
    ...(t.result ? { result: t.result } : {}),
    ...(t.labels[label.approval] ? { awaitingApproval: true } : {}),
    needs: [...t.needs],
    createdAt: t.createdAt,
  }
}

const resolveCurrentTask = Effect.fnUntraced(function*(explicit?: TaskId): Effect.fn.Return<TaskId, NoCurrentTask, Caller> {
  const caller = yield* Caller
  const id = explicit ?? caller.task
  if (!id) return yield* new NoCurrentTask({ message: "no task specified: pass --task <id> or set AGENT_BOARD_TASK" })
  return id
})

export const request = Effect.fn("Protocol.request")(function*(
  text: string,
  project?: string,
): Effect.fn.Return<TaskRef, NotAllowed | BoardError, Board | Caller> {
  const caller = yield* Caller
  if (caller.role !== "owner" && caller.role !== "orchestrator") {
    return yield* new NotAllowed({ message: `${caller.role} cannot file a request (owner or orchestrator only)` })
  }
  const created = yield* Board.use((b) =>
    b.createTask({
      channel: mainChannel,
      text,
      labels: {
        [label.for]: "orchestrator",
        [label.from]: caller.role,
        [label.phase]: "plan",
        ...(project ? { [label.project]: project } : {}),
      },
    }),
  )
  return { id: created.id, channel: created.channel }
})

const parseHolder = (task: BoardTask): { readonly holder: string; readonly lease: string } | undefined => {
  const v = task.labels[label.holder]
  if (!v) return undefined
  const [holder = "", lease = ""] = v.split(" ")
  return holder && lease ? { holder, lease } : undefined
}

export const heldBy = Effect.fn("Protocol.heldBy")(function*(
  id: TaskId,
  holder: string,
): Effect.fn.Return<Claim | undefined, BoardError, Board> {
  const t = yield* Board.use((b) => b.task(id))
  const h = parseHolder(t)
  if (!h || h.holder !== holder || t.state !== "claimed") return undefined
  if (t.labels[label.claim] !== h.lease || !h.lease.startsWith(`${t.epoch}.`)) return undefined
  return { task: toTask(t), lease: h.lease }
})

export interface RoutingFilter {
  readonly phases?: ReadonlyArray<string> | undefined
  readonly agents?: ReadonlyArray<string> | undefined
}

export const matchesRouting = (t: Pick<BoardTask, "labels">, filter: RoutingFilter): boolean => {
  if (filter.phases && filter.phases.length > 0) {
    const phase = t.labels[label.phase]
    if (!phase || !filter.phases.includes(phase)) return false
  }
  if (filter.agents && filter.agents.length > 0) {
    const agent = t.labels[label.agent]
    if (agent && !filter.agents.includes(agent)) return false
  }
  return true
}

export const roleTaskQueries = (
  role: Role,
  project?: string,
): ReadonlyArray<{ readonly ch: string; readonly labels: Record<string, string> }> =>
  project
    ? [
        ...(role === "orchestrator" ? [{ ch: mainChannel, labels: { [label.for]: role, [label.project]: project } }] : []),
        { ch: projectChannel(project), labels: { [label.for]: role } },
        { ch: workChannel(project), labels: { [label.for]: role } },
      ]
    : role === "orchestrator"
    ? [
        { ch: mainChannel, labels: { [label.for]: role } },
        { ch: "p/", labels: { [label.for]: role } },
      ]
    : [{ ch: "p/", labels: { [label.for]: role } }]

export interface ClaimOptions extends RoutingFilter {
  readonly project?: string | undefined
  readonly holder?: string | undefined
}

export const claim = Effect.fn("Protocol.claim")(function*(
  opts: ClaimOptions = {},
): Effect.fn.Return<Claim | null, BoardError, Board | Caller> {
  const caller = yield* Caller
  const board = yield* Board
  const project = opts.project ?? caller.project
  const phases = opts.phases ?? (caller.phase ? [caller.phase] : undefined)
  const agents = opts.agents ?? (caller.agent ? [caller.agent] : undefined)
  const queries = roleTaskQueries(caller.role, project)

  const candidates: Array<BoardTask> = []
  for (const q of queries) {
    const list = yield* board
      .listTasks(q.ch, { state: "ready", labels: q.labels })
      .pipe(Effect.catchIf((e) => e.status === 403 || e.status === 404, () => Effect.succeed([])))
    candidates.push(...list)
  }
  // When targeting a specific project, prefer project-channel tasks (e.g. learn/escalations) over main-channel requests.
  const rank = (t: BoardTask) => (project && t.channel === mainChannel ? 1 : 0)
  const filtered = candidates
    .filter((t) => matchesRouting(t, { phases, agents }))
    .sort((a, b) => rank(a) - rank(b) || a.createdAt.localeCompare(b.createdAt) || Number(a.id) - Number(b.id))

  for (const candidate of filtered) {
    const won = yield* board.claim(candidate.id).pipe(
      Effect.catchIf(
        (e) => e.code === "claim_lost" || e.code === "not_ready" || e.code === "task_claimed" || e.status === 409,
        () => Effect.succeed(undefined),
      ),
    )
    if (!won) continue
    if (opts.holder) yield* board.label(won.task.id, { set: { [label.holder]: `${opts.holder} ${won.lease}` } })
    return { task: toTask(won.task), lease: won.lease }
  }
  return null
})

export const renew = Effect.fn("Protocol.renew")(function*(
  explicit?: TaskId,
  holder?: string,
): Effect.fn.Return<void, NoCurrentTask | NotAllowed | BoardError, Board | Caller> {
  const id = yield* resolveCurrentTask(explicit)
  const board = yield* Board
  const t = yield* board.task(id)
  if (holder) {
    const h = parseHolder(t)
    if (!h || h.holder !== holder || t.state !== "claimed" || t.labels[label.claim] !== h.lease) {
      return yield* new NotAllowed({ message: `task #${id} is not held by this token` })
    }
    yield* board.renew(id, h.lease)
    return
  }
  const lease = t.labels[label.claim]
  if (t.state !== "claimed" || !lease) return yield* new NotAllowed({ message: `task #${id} is not currently claimed` })
  yield* board.renew(id, lease)
})

export const release = Effect.fn("Protocol.release")(function*(
  explicit?: TaskId,
): Effect.fn.Return<void, NoCurrentTask | NotAllowed | BoardError, Board | Caller> {
  const id = yield* resolveCurrentTask(explicit)
  const board = yield* Board
  const t = yield* board.task(id)
  const lease = t.labels[label.claim]
  if (t.state !== "claimed" || !lease) return yield* new NotAllowed({ message: `task #${id} is not currently claimed` })
  yield* board.release(id, lease)
})

const carriedLabels = (t: BoardTask, extra: Labels = {}): Labels => {
  const keys = [label.project, label.row, label.prd, label.ticket, label.base, label.branch, label.pr, label.head, label.close, label.returns]
  const out: Record<string, string> = {}
  for (const k of keys) if (t.labels[k]) out[k] = t.labels[k]!
  return { ...out, ...extra }
}

export const done = Effect.fn("Protocol.done")(function*(
  result: string,
  explicit?: TaskId,
): Effect.fn.Return<void, NoCurrentTask | BoardError, Board | Caller> {
  const id = yield* resolveCurrentTask(explicit)
  const board = yield* Board
  const caller = yield* Caller
  const t = yield* board.task(id)

  if (result.length > RESULT_MAX) yield* board.reply(id, result)
  yield* board.complete(id, summarize(result))

  const pr = prOf(result)
  const prLabels: Labels = { ...(pr.pr ? { [label.pr]: pr.pr } : {}), ...(pr.head ? { [label.head]: pr.head } : {}) }
  if (Object.keys(prLabels).length > 0) yield* board.label(id, { set: prLabels })

  const remaining = parseNext(t.labels[label.next])
  const project = t.labels[label.project] ?? projectOfChannel(t.channel)
  if (project && !t.labels[label.row] && t.labels[label.phase] === "review") {
    yield* markProjectClosed(project, summarize(result)).pipe(
      Effect.catchIf((e) => e.status === 403 || e.status === 404, () => Effect.void),
    )
  }
  if (remaining.length > 0 && project) {
    const [next, ...rest] = remaining
    const nextPhase = next!.phase
    const channel = nextPhase === "learn" ? projectChannel(project) : workChannel(project)
    const rowPrefix = t.labels[label.row] ? `${t.labels[label.row]}: ` : ""
    yield* board.createTask({
      channel,
      text: `${rowPrefix}${nextPhase} (after ${t.labels[label.phase] ?? "task"} #${id})`,
      labels: {
        ...carriedLabels(t, prLabels),
        [label.for]: phaseRole(nextPhase),
        [label.from]: caller.role,
        [label.parent]: id,
        [label.phase]: nextPhase,
        ...(next!.agent ? { [label.agent]: next!.agent } : {}),
        ...(rest.length > 0 ? { [label.next]: nextValue(rest) } : {}),
      },
    })
    return
  }

  if (project && t.labels[label.row] && t.labels[label.phase] === "review") {
    yield* startProjectReview(project, true)
  }
})

const escalateToPlan = Effect.fnUntraced(function*(t: BoardTask, project: string, text: string) {
  const caller = yield* Caller
  return yield* Board.use((b) =>
    b.createTask({
      channel: projectChannel(project),
      text,
      labels: {
        [label.for]: "orchestrator",
        [label.from]: caller.role,
        [label.project]: project,
        [label.phase]: "plan",
        [label.about]: t.id,
        ...(t.labels[label.row] ? { [label.row]: t.labels[label.row] } : {}),
      },
    }),
  )
})

export const fail = Effect.fn("Protocol.fail")(function*(
  reason: string,
  explicit?: TaskId,
): Effect.fn.Return<void, NoCurrentTask | BoardError, Board | Caller> {
  const id = yield* resolveCurrentTask(explicit)
  const board = yield* Board
  const caller = yield* Caller
  const t = yield* board.task(id)
  if (reason.length > RESULT_MAX) yield* board.reply(id, reason)
  yield* board.fail(id, summarize(reason))

  const phase = t.labels[label.phase]
  const row = t.labels[label.row]
  const project = t.labels[label.project] ?? projectOfChannel(t.channel)
  if (!phase || !project) return

  if (row && (phase === "verify" || phase === "review")) {
    const returns = Number(t.labels[label.returns] ?? "0") + 1
    if (returns >= RETURNS_TO_PLAN) {
      yield* escalateToPlan(t, project, `${row} failed ${phase} #${id} (${returns} send-backs): ${summarize(reason)}`)
      return
    }
    const nextPhases = [{ phase, agent: t.labels[label.agent] }, ...parseNext(t.labels[label.next])]
    yield* board.createTask({
      channel: workChannel(project),
      text: `${row}: address ${phase} findings from #${id}`,
      labels: {
        ...carriedLabels(t),
        [label.for]: phaseRole("build"),
        [label.from]: caller.role,
        [label.phase]: "build",
        [label.parent]: id,
        [label.returned]: id,
        [label.returns]: String(returns),
        [label.next]: nextValue(nextPhases),
      },
    })
    return
  }

  if (phase === "build") {
    const failures = Number(t.labels[label.failures] ?? "0") + 1
    yield* board.label(id, { set: { [label.failures]: String(failures) } })
    if (failures < FAILURES_TO_PLAN) {
      yield* board.reply(id, `Reopening after failure #${failures}: ${summarize(reason)}`)
      yield* board.reopen(id)
    } else {
      yield* escalateToPlan(t, project, `${row ?? `#${id}`} failed build ${failures} times: ${summarize(reason)}`)
    }
  }
})

export interface AskOptions {
  readonly task?: TaskId | undefined
  readonly ownerCall?: boolean | undefined
  readonly approval?: boolean | undefined
  readonly project?: string | undefined
}

export const ask = Effect.fn("Protocol.ask")(function*(
  question: string,
  opts: AskOptions = {},
): Effect.fn.Return<TaskRef, NoCurrentTask | NotAllowed | BoardError, Board | Caller> {
  const id = yield* resolveCurrentTask(opts.task)
  const board = yield* Board
  const caller = yield* Caller
  const t = yield* board.task(id)
  const project = opts.project ?? t.labels[label.project] ?? projectOfChannel(t.channel)
  const toOwner = Boolean(opts.ownerCall || opts.approval || caller.role === "orchestrator" || t.channel === mainChannel)

  if (opts.approval && !project) {
    return yield* new NotAllowed({ message: "ask --approval requires a project (pass --project <name>)" })
  }

  yield* board.block(id, summarize(question))

  if (toOwner) {
    const askLabels: Labels = {
      [label.asking]: id,
      ...(project ? { [label.project]: project } : {}),
      ...(opts.approval && project ? { [label.approval]: project } : {}),
    }
    if (t.channel === mainChannel) {
      yield* board.reply(id, `❓ ${question}`, { labels: askLabels })
      yield* board.label(id, { set: askLabels })
      return { id, channel: mainChannel }
    }
    const created = yield* board.createTask({
      channel: mainChannel,
      text: `❓ ${project ? `${project}: ` : ""}${question}`,
      labels: {
        [label.for]: "owner",
        [label.from]: caller.role,
        [label.about]: id,
        ...askLabels,
      },
    })
    return { id: created.id, channel: mainChannel }
  }

  if (!project) return yield* new NotAllowed({ message: "cannot escalate question without a project" })
  const created = yield* escalateToPlan(t, project, `❓ Question from #${id}: ${question}`)
  return { id: created.id, channel: created.channel }
})

export const answer = Effect.fn("Protocol.answer")(function*(
  askId: TaskId,
  text: string,
): Effect.fn.Return<void, NotAllowed | BoardError, Board | Caller> {
  const board = yield* Board
  const caller = yield* Caller
  const t = yield* board.task(askId)
  const targetId = (t.labels[label.about] ?? t.labels[label.asking]) as TaskId | undefined

  if (t.channel === mainChannel && caller.role !== "owner") {
    return yield* new NotAllowed({ message: "only the owner can answer questions in main" })
  }

  yield* board.reply(askId, text)
  const unset = [label.asking, label.approval].filter((k) => t.labels[k] !== undefined)
  if (unset.length > 0) yield* board.label(askId, { unset })

  if (targetId && targetId !== askId) {
    yield* board.reply(targetId, `Answer (#${askId}): ${text}`)
    yield* board.unblock(targetId).pipe(Effect.catchIf((e) => e.status === 409, () => Effect.void))
    if (t.state === "claimed") {
      yield* board.complete(askId, summarize(text)).pipe(Effect.catchIf((e) => e.status === 409, () => Effect.void))
    } else if (t.state === "ready" || t.state === "blocked") {
      yield* board.cancel(askId, "answered").pipe(Effect.catchIf((e) => e.status === 409, () => Effect.void))
    }
  } else if (t.state === "blocked") {
    yield* board.unblock(askId)
  }
})

export const cancel = Effect.fn("Protocol.cancel")(function*(id: TaskId, reason: string): Effect.fn.Return<void, BoardError, Board> {
  yield* Board.use((b) => b.cancel(id, reason))
})
