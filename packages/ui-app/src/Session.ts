/** The Provider every screen reads: the projects the owner can open, the project open in the main pane, and the selected task. */
import { Read, TaskId } from "@agent-board/protocol"
import { type Component, Message, Provider, Subscription } from "@agent-board/ui-runtime"
import { Effect, Option, Schema, Stream } from "effect"
import { UiConfig } from "./UiConfig.ts"

/** What is selected: a project, or a task. */
export const Selection = Schema.Union([Schema.Struct({ project: Schema.String }), Schema.Struct({ task: TaskId })])
export type Selection = typeof Selection.Type

export const Model = Schema.Struct({
  projects: Schema.Array(Schema.String),
  selected: Schema.Option(Selection),
  /** The project shown in the main pane; none shows the inbox. Selecting a task keeps it. */
  project: Schema.Option(Schema.String),
})
export type Model = typeof Model.Type

export const Msg = Message.make({
  Select: { task: TaskId },
  SelectProject: { project: Schema.String },
  ClearSelection: {},
  ProjectsSeen: { projects: Schema.Array(Schema.String) },
})
export type Msg = Message.Type<typeof Msg>

export interface Props {
  /** Projects the shell learned of from the live feed. */
  readonly seen: ReadonlyArray<string>
  /** What Session wraps. */
  readonly body: Component.Component<any, any, void, any>
}

/** What descendants read as `h.reads.session`. */
export interface Shared {
  readonly projects: ReadonlyArray<string>
  readonly selected: Option.Option<Selection>
  readonly project: Option.Option<string>
  readonly task: Option.Option<TaskId>
}

const merge = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): ReadonlyArray<string> => {
  const out = [...a]
  for (const p of b) if (p !== "" && !out.includes(p)) out.push(p)
  return out
}

/** Once at start: the configured projects, then the projects of the tasks in the owner's inbox. */
export const discover = Subscription.make(
  "ui-app/Session/discover",
  Stream.fromEffect(Effect.gen(function*() {
    const config = yield* UiConfig
    const inbox = yield* Read.use((read) => read.inbox()).pipe(Effect.orElseSucceed(() => []))
    const fromInbox = inbox.flatMap((task) => Option.toArray(task.project))
    return Msg.ProjectsSeen({ projects: merge(config.projects, fromInbox) })
  })),
)

export const taskOf = (selected: Option.Option<Selection>): Option.Option<TaskId> =>
  Option.flatMap(selected, (s) => ("task" in s ? Option.some(s.task) : Option.none()))

export const Session = Provider.make({
  name: "Session",
  Model,
  Message: Msg,
  init: (_: Props): Model => ({ projects: [], selected: Option.none(), project: Option.none() }),
  update: (ctx, message) => {
    switch (message._tag) {
      case "Select":
        return ctx.evolve({ selected: Option.some({ task: message.task }) })
      case "SelectProject":
        return ctx.evolve({
          selected: Option.some({ project: message.project }),
          project: Option.some(message.project),
          projects: (ps) => merge(ps, [message.project]),
        })
      case "ClearSelection":
        return ctx.evolve({ selected: Option.none(), project: Option.none() })
      case "ProjectsSeen":
        return ctx.evolve({ projects: (ps) => merge(ps, message.projects) })
    }
  },
  subscriptions: () => [discover],
  shares: (model, props): Shared => ({
    projects: merge(model.projects, props.seen),
    selected: model.selected,
    project: model.project,
    task: taskOf(model.selected),
  }),
  view: (h, _model, props) => h.child(props.body, undefined, "body"),
})
