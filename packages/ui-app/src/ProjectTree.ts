/** One project's tasks as nested rows: role, state badge, brief. A row selects its task. */
import { TaskId, type TaskTree } from "@agent-board/protocol"
import { Component, Message, type Node } from "@agent-board/ui-runtime"
import { Option, Schema } from "effect"
import { section, taskRow, whenLoaded } from "./parts.ts"
import { TreeQuery } from "./queries.ts"
import { Msg as SessionMsg, Session } from "./Session.ts"

export const Msg = Message.make({ Open: { task: TaskId } })
export type Msg = Message.Type<typeof Msg>

export const ProjectTree = Component.make({
  name: "ProjectTree",
  Model: Schema.Struct({}),
  Message: Msg,
  init: (_: { readonly project: string }) => ({}),
  update: (ctx, message) => ctx.send(Session, SessionMsg.Select({ task: message.task })),
  queries: { tree: { query: TreeQuery, args: (_, props) => ({ project: props.project }) } },
  reads: { session: Session },
  view: (h, _model, props) => {
    const selected = h.reads.session.task
    const rows = (nodes: ReadonlyArray<TaskTree>, depth: number): ReadonlyArray<Node> =>
      nodes.flatMap((node) => [
        taskRow(h, node.task, {
          onPress: Msg.Open({ task: node.task.id }),
          selected: Option.contains(selected, node.task.id),
          prefix: depth === 0 ? "" : `${"  ".repeat(depth - 1)}└ `,
        }, [h.text({ key: "role", role: "muted" }, node.task.for)]),
        ...rows(node.children, depth + 1),
      ])
    return h.stack({ key: "tree", testId: `tree-${props.project}`, gap: 8 }, [
      whenLoaded(h, h.queries.tree, (roots) =>
        section(h, { testId: "tree", title: props.project, empty: `No tasks in ${props.project} yet. Work the orchestrator assigns here shows up.` }, rows(roots, 0))),
    ])
  },
})
