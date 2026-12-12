/**
 * Reading the board as the chain sees it: what waits for me, a project's task breakdown, one
 * task's history. Read only.
 */
import { Context, type Effect, Schema, type Stream } from "effect"
import { MessageId, TaskId, TaskState } from "./Board.ts"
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
  /** The message's id: what an agent names to pass on the owner's reply (answer --response). */
  id: MessageId,
  from: Schema.String,
  at: Schema.DateTimeUtc,
  text: Schema.String,
}) {}

/** A task's whole record: the task and every message in its thread, oldest first. */
export class Thread extends Schema.Class<Thread>("@agent-board/protocol/Thread")({
  task: Task,
  messages: Schema.Array(ThreadMessage),
  /** The tasks assigned from this one, oldest first, each with where it stands and its result. */
  assigned: Schema.optionalKey(Schema.Array(Task)),
  /** A phase task's phase (`ab.phase`), when it is one. */
  phase: Schema.optionalKey(Schema.String),
  /** The git branch made for the task (`ab.branch`), when one was. */
  branch: Schema.optionalKey(Schema.String),
  /** Where the task's session works (`ab.workspace`), when set. */
  workspace: Schema.optionalKey(Schema.String),
  /** The project's ticket a build task's branch is named for (`ab.ticket`), when set. */
  ticket: Schema.optionalKey(Schema.String),
  /** The `[agents]` entry a phase task is routed to (`ab.agent`); absent when open for any bot. */
  agent: Schema.optionalKey(Schema.String),
  /** A phase task's PRD Tasks row (`ab.row`); absent on a project-level one (the project's review, learn). */
  row: Schema.optionalKey(Schema.String),
  /** The request whose PRD the task works from (`ab.request`); absent for the project's PRD. */
  request: Schema.optionalKey(Schema.String),
  /** A closing review: how its PRs merge (`ab.merge`, `auto` or `owner`); absent on other tasks and older reviews (the owner is asked). */
  merge: Schema.optionalKey(Schema.String),
  /** What its branch is cut from (`ab.base`), when known. */
  base: Schema.optionalKey(Schema.String),
  /** The row's PR (`ab.pr`) and its head commit (`ab.head`), as build's or a later phase's `done` named them. */
  pr: Schema.optionalKey(Schema.String),
  head: Schema.optionalKey(Schema.String),
  /** A build task verify or review sent back: that task's findings (its full failure result). */
  returned: Schema.optionalKey(Schema.String),
  /** A review task: the verify task's result it follows, the proof. */
  proof: Schema.optionalKey(Schema.String),
}) {}

/** One Tasks row of a project, as `report` reads it: its latest phase task and what happened on the way. */
export class RowReport extends Schema.Class<RowReport>("@agent-board/protocol/RowReport")({
  row: Schema.String,
  /** The request whose PRD the row is of (`ab.request`); absent for the project's PRD. */
  request: Schema.optionalKey(Schema.String),
  /** The row's latest phase task, its phase and where it stands. */
  task: TaskId,
  phase: Schema.String,
  state: TaskState,
  pr: Schema.optionalKey(Schema.String),
  head: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  workspace: Schema.optionalKey(Schema.String),
  /** Failures across the row's phase tasks (`ab.failures`), time-outs among them, and send-backs to build. */
  failures: Schema.Number,
  timedOut: Schema.Number,
  returns: Schema.Number,
}) {}

/** A project-level phase task (the project's review, learn): its id, phase and where it stands. */
export class ClosingTask extends Schema.Class<ClosingTask>("@agent-board/protocol/ClosingTask")({
  task: TaskId,
  phase: Schema.String,
  state: TaskState,
}) {}

/**
 * A project read whole (`agent-board report --project`): one line per Tasks row, its project-level
 * tasks, and its misses, one line each: a failure, a time-out, a send-back to build, or a question
 * a phase task asked, with the task and its words.
 */
export class ProjectReport extends Schema.Class<ProjectReport>("@agent-board/protocol/ProjectReport")({
  project: Schema.String,
  /** The request it is scoped to (`report --project <p> --request <r>`): only that request's tasks; absent, the whole project. */
  request: Schema.optionalKey(Schema.String),
  rows: Schema.Array(RowReport),
  closing: Schema.Array(ClosingTask),
  misses: Schema.Array(Schema.String),
}) {}

/** A question waiting on the owner: the task it holds up, the thread in main to answer in, and the question. */
export class OwnerQuestion extends Schema.Class<OwnerQuestion>("@agent-board/protocol/OwnerQuestion")({
  /** The task blocked on the answer (the orchestrator's request, or a question passed up to it). */
  task: Task,
  /** The owner's thread in main where the question was asked and the answer goes. */
  thread: TaskId,
  question: Schema.String,
  at: Schema.DateTimeUtc,
}) {}

/** Something changed on the board: in this channel, to this task when it concerns one, at this time. */
export class BoardChange extends Schema.Class<BoardChange>("@agent-board/protocol/BoardChange")({
  channel: Schema.String,
  /** The task the event concerns, when it concerns one. */
  task: Schema.Option(TaskId),
  at: Schema.DateTimeUtc,
}) {}

/** The read-only verbs: inbox, tree, thread, requests, watch. */
export class Read extends Context.Service<Read, {
  /**
   * The open tasks addressed to the caller's role, in the channels it can see. For the owner: the
   * tasks blocked on the owner's answer, each named in its thread in main (`ab.asking`).
   */
  inbox(): Effect.Effect<ReadonlyArray<Task>, BoardError>
  /** A project's tasks as a tree, from the orchestrator's assignment down. */
  tree(project: string): Effect.Effect<ReadonlyArray<TaskTree>, BoardError>
  /** One task and its thread. */
  thread(id: TaskId): Effect.Effect<Thread, BoardError>
  /**
   * Owner only: the orchestrator's tasks for the owner's threads, newest first; open ones and the
   * closed ones from the last `days` (default 7). Any other role gets an empty list.
   */
  requests(days?: number): Effect.Effect<ReadonlyArray<Task>, BoardError>
  /** A project's rows, project-level tasks and misses, from its phase tasks. Read only, open to every role. */
  report(project: string, request?: string): Effect.Effect<ProjectReport, BoardError>
  /** Owner only: the questions waiting on the owner, oldest first, with each one's text. Any other role gets none. */
  questions(): Effect.Effect<ReadonlyArray<OwnerQuestion>, BoardError>
  /**
   * Every change the caller may see, from now on; ends only when the scope closes. Reconnects
   * itself: a failed poll is retried with backoff from where the feed left off. A refusal (4xx)
   * fails the stream.
   */
  watch(): Stream.Stream<BoardChange, BoardError>
}>()("@agent-board/protocol/Read") {}
