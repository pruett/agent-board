/**
 * What the verbs share and nobody else sees: the label names routing uses, reading a board task
 * as a chain task, and the channels a role is addressed in. Not exported from the package.
 */
import { Effect, Option, Schema } from "effect"
import { type Board, type BoardTask, type Labels, TaskId } from "./Board.ts"
import { mainChannel, parentOf, projectChannel, type Role, Role as RoleSchema, workChannel } from "./chain.ts"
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
      return [mainChannel]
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

/**
 * Give up a task the caller holds and tell its parent: fail it with the reason, note it in its
 * thread, and raise an ask of kind `failed` in the channel above, about the failed task.
 */
export const failAndRaise = Effect.fnUntraced(function*(board: Board["Service"], id: TaskId, reason: string) {
  const root = yield* board.task(id)
  const failed = yield* toTask("fail", root)
  yield* board.fail(id, reason)
  yield* board.reply(id, `failed: ${reason}`)
  const parent = parentOf(failed.for)
  if (Option.isNone(parent)) return
  yield* board.createTask({
    channel: root.channel,
    text: `#${id} failed: ${reason}`,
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
