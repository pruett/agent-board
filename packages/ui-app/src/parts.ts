/** Small view pieces the screens share: a task's badge and row, a section, and an AsyncResult's three states. */
import type { BoardError, Task, TaskId } from "@agent-board/protocol"
import type { H, Node } from "@agent-board/ui-runtime"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"

type Tone = Extract<Node, { kind: "badge" }>["tone"]

const closedStates = new Set(["completed", "failed", "canceled"])

export const isClosed = (task: Task): boolean => closedStates.has(task.state)

/** An open ask reads as "ask"; otherwise the state decides: waiting, running, done or failed. */
export const tone = (task: Task): Tone => {
  if (task.kind === "ask" && !isClosed(task)) return "ask"
  switch (task.state) {
    case "ready":
    case "claimed":
      return "run"
    case "completed":
      return "done"
    case "failed":
    case "canceled":
      return "fail"
    default:
      return "wait"
  }
}

export const firstLine = (text: string): string => text.split("\n", 1)[0]?.trim() ?? ""

export const excerpt = (text: string, max = 80): string => {
  const line = firstLine(text)
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

export const badge = (h: H<any, any, any>, task: Task): Node =>
  h.badge({ key: "badge", tone: tone(task), text: task.kind === "ask" && !isClosed(task) ? "ask" : task.state })

/** One task as a row: badge, the brief's first line, then any extra parts. testId `task-<id>`. */
export const taskRow = <Msg>(
  h: H<Msg, any, any>,
  task: Task,
  options: { readonly onPress: Msg; readonly selected: boolean; readonly prefix?: string },
  extra: ReadonlyArray<Node> = [],
): Node =>
  h.row({ key: `task-${task.id}`, testId: `task-${task.id}`, onPress: options.onPress, selected: options.selected }, [
    ...(options.prefix ? [h.text({ key: "indent", role: "mono" }, options.prefix)] : []),
    badge(h, task),
    h.text({ key: "brief" }, firstLine(task.brief)),
    ...extra,
  ])

export const projectText = (h: H<any, any, any>, task: Task): ReadonlyArray<Node> =>
  Option.match(task.project, { onNone: () => [], onSome: (p) => [h.text({ key: "project", role: "muted" }, p)] })

/** A titled section with a count, its rows, or what would appear there. */
export const section = (
  h: H<any, any, any>,
  options: { readonly testId: string; readonly title: string; readonly empty: string },
  rows: ReadonlyArray<Node> | Node,
): Node =>
  h.stack({ key: options.testId, testId: options.testId, gap: 4 }, Array.isArray(rows)
    ? [
      h.text({ key: "title", role: "title", testId: `${options.testId}-title` }, `${options.title} (${rows.length})`),
      rows.length === 0 ? h.empty({ key: "empty", text: options.empty }) : h.list({ key: "rows" }, rows),
    ]
    : [h.text({ key: "title", role: "title", testId: `${options.testId}-title` }, options.title), rows as Node])

/**
 * The loading and error states of a result, or its value drawn by `onValue`. Old values stay on screen while
 * refetching, and after a failed refetch unless `staleOnFailure` is false (a thing the board no longer has).
 */
export const whenLoaded = <A>(
  h: H<any, any, any>,
  result: AsyncResult.AsyncResult<A, BoardError>,
  onValue: (value: A) => Node,
  options: { readonly staleOnFailure?: boolean } = {},
): Node =>
  AsyncResult.match(result, {
    onInitial: () => h.empty({ key: "loading", text: "Loading…" }),
    onFailure: (failure) =>
      Option.match(options.staleOnFailure === false ? Option.none() : AsyncResult.value(failure), {
        onSome: onValue,
        onNone: () => h.text({ key: "error", role: "muted" }, `Could not load: ${Option.match(AsyncResult.error(failure), { onNone: () => "the board did not answer", onSome: (e) => e.reason })}`),
      }),
    onSuccess: ({ value }) => onValue(value),
  })

export const sameTask = (a: Option.Option<TaskId>, id: TaskId): boolean => Option.contains(a, id)
