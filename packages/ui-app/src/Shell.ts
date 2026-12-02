/**
 * The root: the title, then Session around the screen: the request Composer on top, and a split of the
 * projects sidebar, the inbox or a project's tree, and the selected task's thread. Shell lists Live always
 * and turns each BoardChanged into invalidations, so the screens refetch only what the change touched.
 */
import { Component, Message, type Node } from "@agent-board/ui-runtime"
import { Option, Schema } from "effect"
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
})
export type Model = typeof Model.Type

export const Msg = Message.make(liveCases)
export type Msg = Message.Type<typeof Msg>

export const Shell = Component.make({
  name: "Shell",
  Model,
  Message: Msg,
  init: (): Model => ({ seen: [], live: Option.none() }),
  update: (ctx, message) => {
    switch (message._tag) {
      case "BoardChanged": {
        const { change } = message
        const project = projectOf(change.channel)
        let next = ctx.invalidate(InboxQuery).invalidate(RequestsQuery)
        next = project === undefined ? next.invalidate(TreeQuery) : next.invalidate(TreeQuery, { project })
        next = Option.match(change.task, { onNone: () => next, onSome: (id) => next.invalidate(ThreadQuery, { id }) })
        return project === undefined || ctx.model.seen.includes(project) ? next : next.evolve({ seen: (s) => [...s, project] })
      }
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
