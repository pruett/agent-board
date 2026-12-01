/** The read-only verbs over the board: inbox, tree, thread. */
import { Effect, Layer, Option } from "effect"
import { Board, type TaskId } from "./Board.ts"
import { Caller } from "./Caller.ts"
import { projectChannel, workChannel } from "./chain.ts"
import { label, protocolTasks, readyFor, toTask } from "./internal.ts"
import { Read, Task, type TaskTree, Thread, ThreadMessage } from "./Read.ts"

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

    /**
     * The task and its thread, oldest first. The result is the full text its labelled result reply
     * holds (VB keeps a summary when it is long). A question this task waits on through needs (an
     * ask passed up the chain) shows here too: the question and its answer, in full, and nothing
     * else from that thread, so no line points at a task further up that the reader cannot open.
     */
    const thread = Effect.fn("Read.thread")(function*(id: TaskId) {
      const root = yield* board.task(id)
      const task = yield* toTask("thread", root)
      const found = yield* board.thread(id)
      const asked = yield* Effect.forEach(root.needs, (need) =>
        board.task(need).pipe(
          Effect.flatMap((t) => toTask("thread", t)),
          Effect.flatMap((t) =>
            t.kind === "ask"
              ? board.thread(need).pipe(
                Effect.map((th) => [th.root, ...th.replies.filter((m) => m.labels[label.result] !== undefined)]),
              )
              : Effect.succeed([])
          ),
          Effect.orElseSucceed(() => []),
        ))
      const messages = [found.root, ...found.replies, ...asked.flat()]
        .sort((a, b) => a.at.epochMilliseconds - b.at.epochMilliseconds)
        .map((m) => new ThreadMessage({ from: m.author, at: m.at, text: m.text }))
      const full = found.replies.findLast((m) => m.labels[label.result] !== undefined)
      const result = full === undefined
        ? task.result
        : Option.some(full.text.slice(`${full.labels[label.result]}: `.length))
      return new Thread({ task: new Task({ ...task, result }), messages })
    })

    return Read.of({ inbox, tree, thread })
  }),
)
