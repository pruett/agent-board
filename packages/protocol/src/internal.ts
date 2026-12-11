/**
 * What the verbs share and nobody else sees: the label names routing uses, reading a board task
 * as a chain task, and the channels a role is addressed in. Not exported from the package.
 */
import { Effect, Option, Schema } from "effect"
import { type Board, type BoardTask, type Labels, MessageId, TaskId } from "./Board.ts"
import {
  channelAbove,
  mainChannel,
  parentOf,
  projectChannel,
  type Role,
  Role as RoleSchema,
  workChannel,
} from "./chain.ts"
import { BoardError } from "./errors.ts"
import { Task, TaskKind } from "./Read.ts"

export { label } from "./labels.ts"
import { label } from "./labels.ts"

/** The labels for a new task. */
export const taskLabels = (input: {
  readonly for: Role
  readonly from: Role
  readonly kind: TaskKind
  readonly project: Option.Option<string>
  readonly parent: Option.Option<TaskId>
  readonly about?: TaskId
}): Labels => ({
  [label.for]: input.for,
  [label.from]: input.from,
  [label.kind]: input.kind,
  ...Option.match(input.project, { onNone: () => ({}), onSome: (p) => ({ [label.project]: p }) }),
  ...Option.match(input.parent, { onNone: () => ({}), onSome: (p) => ({ [label.parent]: p }) }),
  ...(input.about ? { [label.about]: input.about } : {}),
})

const Routing = Schema.Struct({
  [label.for]: RoleSchema,
  [label.from]: RoleSchema,
  [label.kind]: TaskKind,
  [label.project]: Schema.optionalKey(Schema.String),
  [label.parent]: Schema.optionalKey(Schema.String),
})

/** A board task in the chain's terms; fails when its root lacks the protocol's labels. */
export const toTask = (operation: string, t: BoardTask): Effect.Effect<Task, BoardError> =>
  Schema.decodeUnknownEffect(Routing)(t.labels).pipe(
    Effect.mapError((cause) =>
      new BoardError({ operation, reason: `#${t.id} is not an Agent Board task: ${cause.message}` })
    ),
    Effect.map((r) =>
      new Task({
        id: t.id,
        channel: t.channel,
        for: r[label.for],
        from: r[label.from],
        kind: r[label.kind],
        project: Option.fromNullishOr(r[label.project]),
        parent: Option.fromNullishOr(r[label.parent]).pipe(Option.map((p) => TaskId.make(p))),
        state: t.state,
        brief: t.text,
        result: t.result,
      })
    ),
  )

/** The tasks of a list that are protocol tasks; others are skipped. */
/** The task ids in an `ab.asking` value, oldest first. */
export const askingIds = (value: string | undefined): ReadonlyArray<string> =>
  value === undefined ? [] : value.split(",").map((s) => s.trim()).filter((s) => s !== "")

/** An `ab.asking` value for these task ids. */
export const askingValue = (ids: ReadonlyArray<string>): string => ids.join(",")

export const protocolTasks = (operation: string, tasks: ReadonlyArray<BoardTask>) =>
  Effect.forEach(tasks, (t) => toTask(operation, t).pipe(Effect.option)).pipe(
    Effect.map((all) => all.flatMap((t) => (Option.isSome(t) ? [t.value] : []))),
  )

/** The label an ask is about, from its root. */
export const aboutOf = (t: BoardTask): Option.Option<TaskId> =>
  Option.fromNullishOr(t.labels[label.about]).pipe(Option.map((a) => TaskId.make(a)))

/** Every project channel at once: VB reads `p/` as the channel and its subtree. */
export const allProjects = "p/"

/**
 * The channels where tasks for a role arrive: assignments from above and questions from below.
 * Without projects, every project (`p/`); with them, only theirs. Main is never filtered.
 */
export const addressedIn = (role: Role, projects: Option.Option<ReadonlyArray<string>>): ReadonlyArray<string> => {
  const each = (f: (p: string) => ReadonlyArray<string>) =>
    Option.match(projects, { onNone: () => [allProjects], onSome: (ps) => ps.flatMap(f) })
  switch (role) {
    case "owner":
      return []
    case "orchestrator":
      return [mainChannel, ...each((p) => [projectChannel(p)])]
    case "lead":
      return each((p) => [projectChannel(p), workChannel(p)])
    default:
      return each((p) => [workChannel(p)])
  }
}

/** The tasks ready for any of these roles in the channels where each is addressed, oldest first. */
export const readyFor = (
  board: Board["Service"],
  roles: ReadonlyArray<Role>,
  projects: Option.Option<ReadonlyArray<string>>,
  state: "ready" | "open" = "ready",
) =>
  Effect.forEach(
    roles.flatMap((role) => addressedIn(role, projects).map((channel) => ({ role, channel }))),
    ({ role, channel }) => board.listTasks(channel, { state, labels: { [label.for]: role } }),
  ).pipe(
    Effect.map((lists) => {
      const seen = new Set<string>()
      return lists.flat().filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true))).sort((a, b) =>
        a.createdAt.epochMilliseconds - b.createdAt.epochMilliseconds
      )
    }),
  )

/** VB's limits: a task's result or a hold's reason, and a message's text. */
export const RESULT_MAX = 1_000
export const MESSAGE_MAX = 10_000

/** What VB keeps as a result or reason: the text when it fits, else its first line cut to fit. */
export const summary = (text: string): string => {
  if (text.length <= RESULT_MAX) return text
  const first = text.split("\n").find((line) => line.trim() !== "")?.trim() ?? text.trim()
  return first.length <= RESULT_MAX ? first : `${first.slice(0, RESULT_MAX - 1)}…`
}

/** Refuses, before any write, text that won't fit in one message after `prefix`. */
export const fits = (operation: string, text: string, prefix = "") =>
  prefix.length + text.length <= MESSAGE_MAX
    ? Effect.void
    : Effect.fail(
      new BoardError({
        operation,
        reason: `the text is ${text.length} characters; at most ${MESSAGE_MAX - prefix.length} fit in one message`,
        code: "text_too_long",
      }),
    )

/** The reply that records a task's full result: `<kind>: <text>`, labelled so Read.thread finds it. */
export const resultReply = (board: Board["Service"], thread: TaskId, kind: "done" | "answer" | "failed", text: string) =>
  board.reply(thread, `${kind}: ${text}`, { [label.result]: kind })

/**
 * The owner's thread in main that a task serves: the task itself when it is one of main's threads,
 * else its parent's (or the task it asks about), up the chain. A chain that reaches no thread in main
 * (a build task `plan approve` made has no parent) is served by the thread an owner call from this
 * task started there (`ab.about` this task, askInMain). None for a task with neither.
 */
export const sourceOf = (board: Board["Service"], id: TaskId): Effect.Effect<Option.Option<MessageId>, BoardError> =>
  Effect.gen(function*() {
    let at: TaskId | undefined = id
    for (let depth = 0; at !== undefined && depth < 8; depth++) {
      const t: BoardTask = yield* board.task(at)
      if (t.channel === mainChannel) return Option.some(MessageId.make(t.id))
      const up: string | undefined = t.labels[label.about] ?? t.labels[label.parent]
      at = up === undefined ? undefined : TaskId.make(up)
    }
    const started = yield* board.threads(mainChannel, { [label.about]: id })
    const own = started.findLast((t) => t.root.labels[label.about] === id)
    return own === undefined ? Option.none<MessageId>() : Option.some(own.root.id)
  })

/**
 * A task that failed or was canceled stops holding up the task it was assigned from: the board keeps
 * a task waiting while one it needs has not completed, so the closed one comes out of its parent's
 * needs. The parent is ready once the rest are done, and reads what failed in its thread. A parent
 * this caller cannot write stays as it is, with a note in the closed task's thread.
 */
export const settleNeed = Effect.fnUntraced(function*(board: Board["Service"], closed: BoardTask) {
  const up = closed.labels[label.parent]
  if (up === undefined) return
  const drop = Effect.gen(function*() {
    const parent = yield* board.task(TaskId.make(up))
    if (parent.needs.includes(closed.id)) yield* board.setNeeds(parent.id, parent.needs.filter((n) => n !== closed.id))
  })
  yield* drop.pipe(
    Effect.catch((e) => board.reply(closed.id, `could not stop #${up} waiting on this task: ${e.reason}`).pipe(Effect.ignore)),
  )
})

/**
 * Give up a task the caller holds and tell its parent: fail it with the reason, note it in its
 * thread, and raise an ask of kind `failed` in the channel above, about the failed task. The
 * owner hears an orchestrator's failure in its thread in main.
 */
export const failAndRaise = Effect.fnUntraced(function*(board: Board["Service"], id: TaskId, reason: string) {
  yield* fits("fail", reason, "failed: ")
  const root = yield* board.task(id)
  const failed = yield* toTask("fail", root)
  yield* board.fail(id, summary(reason))
  yield* resultReply(board, id, "failed", reason)
  yield* settleNeed(board, root)
  const parent = parentOf(failed.for)
  if (Option.isNone(parent)) return
  if (parent.value === "owner") {
    // The thread's own task: the owner read the failure where it was posted. Any other task of the
    // orchestrator's (one raised from a project) tells the owner in the thread it serves.
    const source = yield* sourceOf(board, id)
    if (Option.isSome(source) && source.value !== id) {
      yield* board.reply(source.value, `#${id} failed: ${reason}`, { [label.result]: "failed" })
    }
    return
  }
  // In the channel the failing role shares with its parent, where the parent looks; a question a
  // lead held in the work channel is raised in p/<project>, not left where the orchestrator never looks.
  const channel = channelAbove(failed.for, Option.getOrUndefined(failed.project)).pipe(Option.getOrElse(() => root.channel))
  yield* board.createTask({
    channel,
    text: `#${id} failed: ${summary(reason)}`,
    labels: taskLabels({
      for: parent.value,
      from: failed.for,
      kind: "failed",
      project: failed.project,
      parent: Option.some(id),
      about: id,
    }),
  })
})

/**
 * Finish a wait that parked `task` (blocked, with `ab.wait`): wait on those tasks and let it go.
 * The session's `wait` calls it after the block; the runner's check calls it too, since a check that
 * lands after the block stops the session, and the verb with it. Either may run it, or both at once:
 * each step leaves the task as it finds it when it is done already. Answers the task as it is after.
 */
export const finishWait = Effect.fnUntraced(function*(board: Board["Service"], task: BoardTask) {
  const on = task.labels[label.waitOn]
  if (task.state !== "blocked" || on === undefined) return task
  const named = on.split(" ").filter((id) => id !== "").map((id) => TaskId.make(id))
  // One that failed or was canceled since the wait was called would hold the task forever (settleNeed).
  const states = yield* Effect.forEach(named, (id) => board.task(id).pipe(Effect.map((t) => t.state)))
  const needs = named.filter((_, i) => states[i] !== "failed" && states[i] !== "canceled")
  const same = task.needs.length === needs.length && needs.every((n) => task.needs.includes(n))
  if (!same) yield* board.setNeeds(task.id, needs)
  // While it is blocked no one can claim it, so the parked claim's label goes before it is let go.
  yield* board.removeLabels(task.id, [label.claim])
  yield* board.unblock(task.id)
  yield* board.removeLabels(task.id, [label.waitOn])
  return yield* board.task(task.id)
})
