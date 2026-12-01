/** The read-only verbs over the board: inbox, tree, thread. */
import { Effect, Layer, Option } from "effect"
import { Board, type TaskId } from "./Board.ts"
import { Caller } from "./Caller.ts"
import { projectChannel, workChannel } from "./chain.ts"
import { protocolTasks, readyFor, toTask } from "./internal.ts"
import { Read, type Task, type TaskTree, Thread, ThreadMessage } from "./Read.ts"

/** Read over Board, for the Caller. */
export const ReadLive: Layer.Layer<Read, never, Board | Caller> = Layer.effect(
  Read,
  Effect.gen(function*() {
    const board = yield* Board
    const caller = yield* Caller

    /** Ready tasks for my role where it is addressed: in my project when I have one, else in every one. */
    const inbox = Effect.fn("Read.inbox")(function*() {
      const projects = caller.role === "owner" || caller.role === "orchestrator"
        ? Option.none<ReadonlyArray<string>>()
        : Option.map(caller.project, (p) => [p])
      const ready = yield* readyFor(board, [caller.role], projects)
      return yield* protocolTasks("inbox", ready)
    })

    const tree = Effect.fn("Read.tree")(function*(project: string) {
      const lists = yield* Effect.forEach(
        [projectChannel(project), workChannel(project)],
        (channel) => board.listTasks(channel, { state: "all" }),
      )
      const tasks = (yield* protocolTasks("tree", lists.flat())).sort((a, b) => Number(a.id) - Number(b.id) || 0)
      const ids = new Set(tasks.map((t) => t.id))
      const childrenOf = (id: TaskId): ReadonlyArray<TaskTree> =>
        tasks.filter((t) => Option.contains(t.parent, id)).map(node)
      const node = (task: Task): TaskTree => ({ task, children: childrenOf(task.id) })
      return tasks.filter((t) => Option.match(t.parent, { onNone: () => true, onSome: (p) => !ids.has(p) })).map(node)
    })

    const thread = Effect.fn("Read.thread")(function*(id: TaskId) {
      const task = yield* board.task(id).pipe(Effect.flatMap((t) => toTask("thread", t)))
      const found = yield* board.thread(id)
      const messages = [found.root, ...found.replies].map((m) =>
        new ThreadMessage({ from: m.author, at: m.at, text: m.text })
      )
      return new Thread({ task, messages })
    })

    return Read.of({ inbox, tree, thread })
  }),
)
