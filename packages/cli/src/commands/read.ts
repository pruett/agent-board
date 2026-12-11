/** The reading verbs: inbox, tree, thread. Read only, open to every role. */
import { Console, DateTime, Effect, Option, Schema } from "effect"
import { Argument, Command } from "effect/cli"
import { Approval, Read, TaskId, type TaskTree, Thread } from "@agent-board/protocol"
import { refused } from "../errors.ts"
import { json, printJson, taskJson, taskLine, treeJson } from "../io.ts"
import { asCaller } from "../who.ts"
import { callGateway, remoteOr, treesOf } from "../remote.ts"

const threadCodec = Schema.toCodecJson(Thread)

export const inbox = Command.make(
  "inbox",
  { json },
  Effect.fn(function*({ json }) {
    const { tasks, approvals } = yield* remoteOr(
      (remote) => callGateway(remote, "inbox", {}).pipe(Effect.map((tasks) => ({ tasks, approvals: [] }))),
      asCaller(() =>
        Effect.all({
          tasks: Read.use((r) => r.inbox()),
          // The owner's: the projects whose PRD waits for approval (ask --approval).
          approvals: Approval.use((a) => a.pending()),
        }).pipe(Effect.mapError(refused))
      ),
    )
    if (json) return yield* printJson(tasks.map(taskJson))
    if (tasks.length === 0) return yield* Console.log("nothing waits for you")
    for (const t of tasks) {
      const waiting = approvals.find((p) => p.ask === t.id)
      yield* Console.log(
        waiting === undefined
          ? taskLine(t)
          : `${taskLine(t)}\n  awaiting approval: ${waiting.project} (agent-board plan show ${waiting.project}; agent-board plan approve ${waiting.project})`,
      )
    }
  }),
).pipe(Command.withDescription("The ready tasks addressed to your role"))

const treeLines = (trees: ReadonlyArray<TaskTree>, depth = 0): ReadonlyArray<string> =>
  trees.flatMap((t) => [`${"  ".repeat(depth)}${taskLine(t.task)}`, ...treeLines(t.children, depth + 1)])

export const tree = Command.make(
  "tree",
  { project: Argument.String("project").pipe(Argument.withDescription("The project")), json },
  Effect.fn(function*({ project, json }) {
    const trees = yield* remoteOr(
      (remote) => callGateway(remote, "tree", { project }).pipe(Effect.map(treesOf)),
      asCaller(() => Read.use((r) => r.tree(project)).pipe(Effect.mapError(refused))),
    )
    if (json) return yield* printJson(trees.map(treeJson))
    if (trees.length === 0) return yield* Console.log(`no tasks in ${project}`)
    for (const line of treeLines(trees)) yield* Console.log(line)
  }),
).pipe(Command.withDescription("A project's tasks as a tree: who assigned what, and where each stands"))

export const thread = Command.make(
  "thread",
  { id: Argument.String("id").pipe(Argument.withDescription("The task id"), Argument.withSchema(TaskId)), json },
  Effect.fn(function*({ id, json }) {
    const found = yield* remoteOr(
      (remote) => callGateway(remote, "thread", { task: id }),
      asCaller(() => Read.use((r) => r.thread(id)).pipe(Effect.mapError(refused))),
    )
    if (json) return yield* printJson(Schema.encodeSync(threadCodec)(found))
    const t = found.task
    yield* Console.log(taskLine(t))
    if (Option.isSome(t.result)) yield* Console.log(`result: ${t.result.value}`)
    for (const m of found.messages) {
      yield* Console.log(`\n${m.from} · ${DateTime.formatIso(m.at)} · #${m.id}\n${m.text.trim()}`)
    }
  }),
).pipe(Command.withDescription("One task and its whole thread, oldest first"))

export const readCommands = [inbox, tree, thread] as const
