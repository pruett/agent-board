/**
 * The owner's inbox: Needs me (asks addressed to the owner, ready first), Running (open requests and where
 * each one is), Finished (closed requests, newest first, with their result).
 */
import { type Task, TaskId, type TaskTree } from "@agent-board/protocol"
import { Component, Message, type Node } from "@agent-board/ui-runtime"
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { excerpt, isClosed, projectText, section, taskRow, whenLoaded } from "./parts.ts"
import { InboxQuery, RequestsQuery, TreeQuery } from "./queries.ts"
import { Msg as SessionMsg, Session } from "./Session.ts"

export const Msg = Message.make({ Open: { task: TaskId } })
export type Msg = Message.Type<typeof Msg>

/** The deepest task under these roots that is claimed or ready, else the first root. Asks are skipped: they show under Needs me. */
export const whereNow = (roots: ReadonlyArray<TaskTree>): Task | undefined => {
  let best: { task: Task; depth: number } | undefined
  const walk = (at: TaskTree, depth: number) => {
    if (at.task.kind !== "ask" && (at.task.state === "claimed" || at.task.state === "ready") && (!best || depth > best.depth)) best = { task: at.task, depth }
    for (const child of at.children) walk(child, depth + 1)
  }
  for (const root of roots) walk(root, 0)
  return best?.task ?? roots[0]?.task
}

/**
 * Where one request went in one project: the project, and the role and state of the work in progress.
 * One per (request, known project), since a view reads a fixed set of queries; draws nothing when the
 * request has no work in this project.
 */
export const Where = Component.make({
  name: "Where",
  Model: Schema.Struct({}),
  Message: Message.make({ Noop: {} }),
  init: (_: { readonly request: TaskId; readonly project: string }) => ({}),
  update: (ctx) => ctx.model,
  queries: { tree: { query: TreeQuery, args: (_, props) => ({ project: props.project }) } },
  view: (h, _, props): Node => {
    const roots = AsyncResult.getOrElse(h.queries.tree, (): ReadonlyArray<TaskTree> => [])
      .filter((root) => Option.contains(root.task.parent, props.request))
    const now = whereNow(roots)
    return now
      ? h.text({ key: `where-${props.project}`, role: "muted", testId: `where-${props.request}` }, `→ ${props.project} · ${now.for} ${now.state}`)
      : h.stack({ key: `where-${props.project}` }, [])
  },
})

const readyFirst = (tasks: ReadonlyArray<Task>): ReadonlyArray<Task> =>
  [...tasks].sort((a, b) => Number(b.state === "ready") - Number(a.state === "ready"))

export const Inbox = Component.make({
  name: "Inbox",
  Model: Schema.Struct({}),
  Message: Msg,
  init: () => ({}),
  update: (ctx, message) => ctx.send(Session, SessionMsg.Select({ task: message.task })),
  queries: {
    inbox: { query: InboxQuery, args: () => ({}) },
    requests: { query: RequestsQuery, args: () => ({}) },
  },
  reads: { session: Session },
  view: (h, _model) => {
    const session = h.reads.session
    const row = (task: Task, extra: ReadonlyArray<Node>) =>
      taskRow(h, task, { onPress: Msg.Open({ task: task.id }), selected: Option.contains(session.task, task.id) }, extra)
    const needsMe = whenLoaded(h, h.queries.inbox, (tasks) =>
      section(h, { testId: "needs-me", title: "Needs me", empty: "Nothing needs you. Questions for you land here." },
        readyFirst(tasks.filter((t) => t.kind === "ask")).map((t) =>
          row(t, [h.text({ key: "from", role: "muted" }, `${t.from} asks`), ...projectText(h, t)]))))
    const running = whenLoaded(h, h.queries.requests, (requests) =>
      section(h, { testId: "running", title: "Running", empty: "Nothing running. Requests you make show here until they finish." },
        requests.filter((t) => !isClosed(t)).map((t) =>
          row(t, session.projects.map((project) => h.child(Where, { request: t.id, project }, `where-${t.id}-${project}`))))))
    const finished = whenLoaded(h, h.queries.requests, (requests) =>
      section(h, { testId: "finished", title: "Finished", empty: "Nothing finished yet. Closed requests show here with their result." },
        requests.filter(isClosed).map((t) =>
          row(t, Option.match(t.result, { onNone: () => [], onSome: (r) => [h.text({ key: "result", role: "muted" }, excerpt(r))] })))))
    return h.stack({ key: "inbox", testId: "inbox", gap: 16 }, [
      h.stack({ key: "needs" }, [needsMe]),
      h.stack({ key: "run" }, [running]),
      h.stack({ key: "done" }, [finished]),
    ])
  },
})
