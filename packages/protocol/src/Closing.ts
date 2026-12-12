/**
 * Closing a project (docs/design/phases.md, "Review: per PR, then the project"): once every Tasks
 * row's review is done, the board starts one project-level review task (no `ab.row`) in
 * `p/<project>/work`. That session asks the owner once for all the PRs, merges them, and closes the
 * loop; its `done` starts the phases after it (learn) like any phase task, from `ab.next`.
 *
 * The phases and agents come from `ab.close` on the row's phase tasks (written at approval from
 * config.toml's `[pipeline]` and `[routes] review`). The task is posted under one id per project, so two reviews
 * finishing at once, or `project review` run twice, start one project review.
 */
import { Effect, Option } from "effect"
import type { Board, BoardTask, Labels, TaskId } from "./Board.ts"
import { type Role, workChannel } from "./chain.ts"
import type { BoardError } from "./errors.ts"
import { label, taskLabels } from "./internal.ts"
import type { ProjectReport } from "./Read.ts"
import { nextValue, parseNext, phaseRole } from "./PlanSummary.ts"

/**
 * One line per row's PR, for the project review's prompt (`{{prs}}`): `T1: <PR link> at <head> (task
 * #12, review completed)`, prefixed `#<request> ` for a request's row; a row with no PR recorded says so.
 */
export const prsText = (report: ProjectReport): string =>
  report.rows.length === 0
    ? "No task of this project has a PR recorded."
    : report.rows.map((r) =>
      `${r.request === undefined ? "" : `#${r.request} `}${r.row}: ${r.pr ?? "no PR recorded"}${r.head === undefined ? "" : ` at ${r.head}`} (task #${r.task}, ${r.phase} ${r.state})`
    ).join("\n")

/** The project's misses for learn's prompt (`{{misses}}`), one `- ` line each; a line saying so when there are none. */
export const missesText = (report: ProjectReport): string =>
  report.misses.length === 0 ? "No failure, time-out, send-back or question was recorded." : report.misses.map((m) => `- ${m}`).join("\n")

/** The id the project review's message is posted under: one per project. */
export const projectReviewId = (project: string): string => `ab:review:${project}`

const closed = (t: BoardTask) => t.state === "canceled"

/**
 * Which row a phase task is of: its `ab.row`, within its request (`ab.request`) when it has one, so
 * two requests' T1 rows in one project stay apart. None for a project-level task.
 */
export const rowKey = (t: BoardTask): string | undefined => {
  const row = t.labels[label.row]
  if (row === undefined) return undefined
  const request = t.labels[label.request]
  return request === undefined ? row : `${request}/${row}`
}

/**
 * Whether every row of the project is through its review: for each row (`rowKey`) among the phase
 * tasks in `p/<project>/work`, its latest task (a row sent back to build has a newer build task) is
 * a review, completed, with no phase after it. False when the project has no row tasks.
 */
export const rowsReviewed = (tasks: ReadonlyArray<BoardTask>): boolean => {
  const latest = new Map<string, BoardTask>()
  for (const t of tasks) {
    const row = rowKey(t)
    if (row === undefined || t.labels[label.phase] === undefined || closed(t)) continue
    const seen = latest.get(row)
    if (seen === undefined || Number(t.id) > Number(seen.id)) latest.set(row, t)
  }
  if (latest.size === 0) return false
  return [...latest.values()].every((t) =>
    t.labels[label.phase] === "review" && t.state === "completed" && parseNext(t.labels[label.next]).length === 0
  )
}

/** The project's review task when one was started; none otherwise. */
export const projectReviewOf = (tasks: ReadonlyArray<BoardTask>): BoardTask | undefined =>
  tasks.find((t) => t.labels[label.row] === undefined && t.labels[label.phase] === "review" && !closed(t))

/**
 * Start the project's review: one task, made idempotently, routed per `close` (an `ab.close` value:
 * `review:codex learn:-`); open for any bot when no value names an agent. With `whenReviewed`, only
 * once every row's review is done. Returns the task, or none when it was not started.
 */
export const startProjectReview = (
  board: Board["Service"],
  project: string,
  from: Role,
  options: { readonly whenReviewed: boolean },
): Effect.Effect<Option.Option<TaskId>, BoardError> =>
  Effect.gen(function*() {
    const tasks = yield* board.listTasks(workChannel(project), { state: "all" })
    const already = projectReviewOf(tasks)
    if (already !== undefined) return Option.some(already.id)
    if (options.whenReviewed && !rowsReviewed(tasks)) return Option.none()
    const close = tasks.map((t) => t.labels[label.close]).find((c) => c !== undefined)
    const phases = parseNext(close ?? "review:-")
    const [review, ...rest] = phases[0]?.phase === "review" ? phases : [{ phase: "review", agent: undefined }, ...phases]
    const labels: Labels = {
      ...taskLabels({ for: phaseRole("review"), from, kind: "assign", project: Option.some(project), parent: Option.none() }),
      [label.phase]: "review",
      ...(review!.agent === undefined ? {} : { [label.agent]: review!.agent }),
      ...(rest.length === 0 ? {} : { [label.next]: nextValue(rest) }),
    }
    // `ab.for` goes on last, once the task is whole, so no runner claims it half-labelled.
    const { [label.for]: forRole, ...early } = labels
    const posted = yield* board.post(
      workChannel(project),
      `review of ${project}: every task's review is done. Ask the owner once to merge all its PRs, merge them in order, and close the project.`,
      early,
      projectReviewId(project),
    ).pipe(
      Effect.map(Option.some),
      Effect.catchIf((e) => e.code === "duplicate_id", () => Effect.succeed(Option.none())),
    )
    if (Option.isNone(posted)) {
      const now = projectReviewOf(yield* board.listTasks(workChannel(project), { state: "all" }))
      return Option.fromNullishOr(now?.id)
    }
    const task = yield* board.makeTask(posted.value.id)
    if (task.labels[label.for] === undefined) yield* board.addLabels(task.id, { [label.for]: forRole! })
    return Option.some(task.id)
  })
