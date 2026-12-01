/**
 * Reading the board as the chain sees it: what waits for me, a project's task breakdown, one
 * task's history. Read only.
 */
import { Context, type Effect, Schema } from "effect"
import { TaskId, TaskState } from "./Board.ts"
import { Role } from "./chain.ts"
import type { BoardError } from "./errors.ts"

/** Why a task exists: the owner's request, an assignment, a question going up, or a child's failure raised to its parent. */
export const TaskKind = Schema.Literals(["request", "assign", "ask", "failed"])
export type TaskKind = typeof TaskKind.Type

/** Enough to name a task: its id and the channel it is in. */
export class TaskRef extends Schema.Class<TaskRef>("@agent-board/protocol/TaskRef")({
  id: TaskId,
  channel: Schema.String,
}) {}

/** A task in the chain's terms: who it is for, who made it, what it says, and where it stands. */
export class Task extends Schema.Class<Task>("@agent-board/protocol/Task")({
  id: TaskId,
  channel: Schema.String,
  for: Role,
  from: Role,
  kind: TaskKind,
  project: Schema.Option(Schema.String),
  /** The task it was assigned or asked from, if any. */
  parent: Schema.Option(TaskId),
  state: TaskState,
  brief: Schema.String,
  result: Schema.Option(Schema.String),
}) {}

/** A task and the tasks assigned from it, all the way down. */
export interface TaskTree {
  readonly task: Task
  readonly children: ReadonlyArray<TaskTree>
}

/** One line of a task's thread: who said it, when, and what. */
export class ThreadMessage extends Schema.Class<ThreadMessage>("@agent-board/protocol/ThreadMessage")({
  from: Schema.String,
  at: Schema.DateTimeUtc,
  text: Schema.String,
}) {}

/** A task's whole record: the task and every message in its thread, oldest first. */
export class Thread extends Schema.Class<Thread>("@agent-board/protocol/Thread")({
  task: Task,
  messages: Schema.Array(ThreadMessage),
}) {}

/** The read-only verbs: inbox, tree, thread. */
export class Read extends Context.Service<Read, {
  /** The open tasks addressed to the caller's role, in the channels it can see. */
  inbox(): Effect.Effect<ReadonlyArray<Task>, BoardError>
  /** A project's tasks as a tree, from the orchestrator's assignment down. */
  tree(project: string): Effect.Effect<ReadonlyArray<TaskTree>, BoardError>
  /** One task and its thread. */
  thread(id: TaskId): Effect.Effect<Thread, BoardError>
}>()("@agent-board/protocol/Read") {}
