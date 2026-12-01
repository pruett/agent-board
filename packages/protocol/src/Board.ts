/**
 * The single seam to Board (VB): the only board operations the verbs need, as one narrow service.
 * Interface and domain types only; the implementation over `@vercel/board` comes later and is the
 * only code allowed to import that package.
 */
import { Context, type Duration, type Effect, type Option, Schema } from "effect"
import type { BoardError } from "./errors.ts"

/** The id of one message on the board. */
export const MessageId = Schema.String.pipe(Schema.brand("MessageId"))
export type MessageId = typeof MessageId.Type

/** The id of a task, which is the id of its root message; a thread is read by the same id. */
export const TaskId = MessageId
export type TaskId = MessageId

/** Labels on a message or task, as key to value (`msg=task` is `{ msg: "task" }`). */
export const Labels = Schema.Record(Schema.String, Schema.String)
export type Labels = typeof Labels.Type

/** Where a task is in its life on the board. */
export const TaskState = Schema.Literals(["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"])
export type TaskState = typeof TaskState.Type

/** A task as the board holds it: its root message plus state, needs and result. */
export class BoardTask extends Schema.Class<BoardTask>("@agent-board/protocol/BoardTask")({
  id: TaskId,
  channel: Schema.String,
  text: Schema.String,
  labels: Labels,
  state: TaskState,
  /** Tasks this one waits on; it becomes ready when all are completed. */
  needs: Schema.Array(TaskId),
  /** The result it was completed with, or the reason it failed. */
  result: Schema.Option(Schema.String),
  /** Who created it, as the board names them. */
  author: Schema.String,
  createdAt: Schema.DateTimeUtc,
}) {}

/** One message, a root or a reply, as the board holds it. */
export class Message extends Schema.Class<Message>("@agent-board/protocol/Message")({
  id: MessageId,
  channel: Schema.String,
  /** The thread root it replies to; none for a root. */
  re: Schema.Option(MessageId),
  author: Schema.String,
  text: Schema.String,
  labels: Labels,
  at: Schema.DateTimeUtc,
}) {}

/** A thread: its root and every reply, oldest first. */
export class BoardThread extends Schema.Class<BoardThread>("@agent-board/protocol/BoardThread")({
  root: Message,
  replies: Schema.Array(Message),
}) {}

/** A claim the board granted: the task and an opaque lease to renew or release it by. */
export class BoardClaim extends Schema.Class<BoardClaim>("@agent-board/protocol/BoardClaim")({
  task: BoardTask,
  lease: Schema.String,
}) {}

/** What to make a task from. */
export interface CreateTask {
  readonly channel: string
  readonly text: string
  readonly labels: Labels
  /** Tasks it waits on before it is ready. */
  readonly needs?: ReadonlyArray<TaskId>
}

/** Which tasks to list in a channel; every field narrows. */
export interface TaskFilter {
  readonly state?: TaskState
  readonly labels?: Labels
}

/** The board operations the verbs need, and nothing else. */
export class Board extends Context.Service<Board, {
  /** Create a task; it is ready at once unless it has needs. */
  createTask(input: CreateTask): Effect.Effect<BoardTask, BoardError>
  /** Claim one task by id; it must be ready. */
  claim(id: TaskId): Effect.Effect<BoardClaim, BoardError>
  /** Claim the oldest ready task in a channel with all these labels, waiting up to `wait`; none on timeout. */
  claimNext(channel: string, labels: Labels, wait: Duration.Duration): Effect.Effect<Option.Option<BoardClaim>, BoardError>
  /** Extend a claim's lease. */
  renew(claim: BoardClaim): Effect.Effect<void, BoardError>
  /** Give a claimed task back; it is ready again. */
  release(claim: BoardClaim): Effect.Effect<void, BoardError>
  /** Close a task with its result. */
  complete(id: TaskId, result: string): Effect.Effect<void, BoardError>
  /** Close a task as failed, with the reason. */
  fail(id: TaskId, reason: string): Effect.Effect<void, BoardError>
  /** Park a task; this ends its claim. */
  block(id: TaskId): Effect.Effect<void, BoardError>
  /** Let a parked task go: ready, or waiting while it has open needs. */
  unblock(id: TaskId): Effect.Effect<void, BoardError>
  /** Replace the tasks a task waits on. */
  setNeeds(id: TaskId, needs: ReadonlyArray<TaskId>): Effect.Effect<void, BoardError>
  /** Make a closed task ready again. */
  reopen(id: TaskId): Effect.Effect<void, BoardError>
  /** Close a task without a result. */
  cancel(id: TaskId): Effect.Effect<void, BoardError>
  /** Post a root message in a channel. */
  post(channel: string, text: string, labels?: Labels): Effect.Effect<Message, BoardError>
  /** Reply in a thread. */
  reply(thread: MessageId, text: string): Effect.Effect<Message, BoardError>
  /** Replace a message's labels. */
  setLabels(message: MessageId, labels: Labels): Effect.Effect<void, BoardError>
  /** The tasks in a channel matching the filter, oldest first. */
  listTasks(channel: string, filter?: TaskFilter): Effect.Effect<ReadonlyArray<BoardTask>, BoardError>
  /** A thread by its root. */
  thread(root: MessageId): Effect.Effect<BoardThread, BoardError>
}>()("@agent-board/protocol/Board") {}
