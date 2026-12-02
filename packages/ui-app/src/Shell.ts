/**
 * The root: the title, then Session around the screen: the request Composer on top, and a split of the
 * projects sidebar, the inbox or a project's tree, and the selected task's thread. Shell lists Live always
 * and turns each BoardChanged into invalidations, so the screens refetch only what the change touched. A burst
 * costs one refetch: the first change of a quiet board invalidates at once, the changes in the next `quiet`
 * are held and invalidated together when it ends.
 */
import { BoardChange } from "@agent-board/protocol"
import { Command, Component, Message, type Node } from "@agent-board/ui-runtime"
import { Effect, Option, Schema } from "effect"
import { Composer } from "./Composer.ts"
import { Inbox } from "./Inbox.ts"
import { Live, liveCases, projectOf } from "./Live.ts"
import { ProjectTree } from "./ProjectTree.ts"
import { InboxQuery, RequestsQuery, ThreadQuery, TreeQuery } from "./queries.ts"
import { Msg as SessionMsg, Session } from "./Session.ts"
import { TaskThread } from "./TaskThread.ts"

const WorkspaceMsg = Message.make({ OpenInbox: {}, OpenProject: { project: Schema.String } })

/** Everything inside Session: it reads the selection and lays out the screen. */
export const Workspace = Component.make({
  name: "Workspace",
  Model: Schema.Struct({}),
  Message: WorkspaceMsg,
  init: () => ({}),
  update: (ctx, message) =>
    message._tag === "OpenInbox"
      ? ctx.send(Session, SessionMsg.ClearSelection())
      : ctx.send(Session, SessionMsg.SelectProject({ project: message.project })),
  reads: { session: Session },
  view: (h): Node => {
    const session = h.reads.session
    const open = session.project
    const sidebar = h.stack({ key: "sidebar", gap: 8 }, [
      h.text({ key: "title", role: "title" }, "Projects"),
      h.list({ key: "projects", testId: "projects" }, session.projects.map((p) =>
        h.row({ key: `project-${p}`, testId: `project-${p}`, onPress: WorkspaceMsg.OpenProject({ project: p }), selected: Option.contains(open, p) }, [
          h.text({ key: "name" }, p),
        ]))),
      h.row({ key: "inbox-nav", testId: "inbox-nav", onPress: WorkspaceMsg.OpenInbox(), selected: Option.isNone(open) }, [
        h.text({ key: "name" }, "Inbox"),
      ]),
    ])
    const main = Option.match(open, {
      onNone: () => h.child(Inbox, undefined, "inbox"),
      onSome: (project) => h.child(ProjectTree, { project }, `tree-${project}`),
    })
    const detail = Option.match(session.task, {
      onNone: () => h.empty({ key: "no-task", text: "Select a task to see its thread." }),
      onSome: (id) => h.child(TaskThread, { id }, `thread-${id}`),
    })
    return h.stack({ key: "workspace", gap: 12 }, [
      h.child(Composer, {
        action: { _tag: "Request" },
        placeholder: "What should the orchestrator do?",
        submitLabel: "Request",
        fieldId: "request",
        buttonId: "send-request",
      }, "request"),
      h.split({ key: "split", sidebar, main, detail }),
    ])
  },
})

export const Model = Schema.Struct({
  /** Projects named by the live feed, passed down to Session. */
  seen: Schema.Array(Schema.String),
  /** Why live updates stopped, when they did. */
  live: Schema.Option(Schema.String),
  /** Changes held until the quiet period ends; none when the board is quiet. */
  held: Schema.Option(Schema.Array(BoardChange)),
})
export type Model = typeof Model.Type

export const Msg = Message.make({ ...liveCases, Quiet: {} })
export type Msg = Message.Type<typeof Msg>

/** How long after a refetch further changes are held, so a burst refetches once. */
export const quiet = "150 millis"

/** Ends the quiet period. */
export const Wait = Command.make("ui-app/Shell/Wait", { overlap: "switch" }, () => Effect.as(Effect.sleep(quiet), Msg.Quiet()))

/** Invalidates what these changes touched: the inbox, the requests, their projects' trees (every tree when one names no project) and their tasks' threads. */
const invalidate = (ctx: Component.Update<Model, Msg, void>, changes: ReadonlyArray<BoardChange>): Component.Update<Model, Msg, void> => {
  const projects = changes.map((change) => projectOf(change.channel))
  let next = ctx.invalidate(InboxQuery).invalidate(RequestsQuery)
  if (projects.includes(undefined)) next = next.invalidate(TreeQuery)
  else for (const project of new Set(projects)) next = next.invalidate(TreeQuery, { project: project! })
  for (const id of new Set(changes.flatMap((change) => Option.toArray(change.task)))) next = next.invalidate(ThreadQuery, { id })
  return next
}

export const Shell = Component.make({
  name: "Shell",
  Model,
  Message: Msg,
  init: (): Model => ({ seen: [], live: Option.none(), held: Option.none() }),
  update: (ctx, message) => {
    switch (message._tag) {
      case "BoardChanged": {
        const fresh = [...new Set(message.changes.flatMap((change) => projectOf(change.channel) ?? []))]
          .filter((p) => !ctx.model.seen.includes(p))
        const seen = fresh.length === 0 ? ctx : ctx.evolve({ seen: (s) => [...s, ...fresh] })
        return Option.match(ctx.model.held, {
          onNone: () => invalidate(seen, message.changes).evolve({ held: Option.some([]) }).run(Wait),
          onSome: (held) => seen.evolve({ held: Option.some([...held, ...message.changes]) }),
        })
      }
      case "Quiet":
        return Option.match(ctx.model.held, {
          onNone: () => ctx,
          onSome: (held) => held.length === 0
            ? ctx.evolve({ held: Option.none() })
            : invalidate(ctx, held).evolve({ held: Option.some([]) }).run(Wait),
        })
      case "LiveFailed":
        return ctx.evolve({ live: Option.some(message.reason) })
    }
  },
  subscriptions: () => [Live],
  view: (h, model) =>
    h.stack({ key: "shell", gap: 12 }, [
      h.text({ key: "title", role: "title", testId: "title" }, "Agent Board"),
      ...Option.match(model.live, {
        onNone: () => [],
        onSome: (reason) => [h.text({ key: "live", role: "muted", testId: "live-error" }, `Live updates stopped: ${reason}`)],
      }),
      h.child(Session, { seen: model.seen, body: Workspace }, "session"),
    ]),
})
