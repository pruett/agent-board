/**
 * The orchestrator's watch on main, the owner's channel. Each new thread the owner starts there is
 * taken in: labelled for the orchestrator, made a task (the thread itself, by VB), and reacted to
 * with 👀. A later reply of the owner's is already in the task's thread; it wakes the task when it
 * waits on the owner (a question, or a failure). Run by the runner that serves the orchestrator.
 */
import { Context, type Effect } from "effect"
import type { MessageId } from "./Board.ts"
import type { BoardError } from "./errors.ts"

export class Intake extends Context.Service<Intake, {
  /** Take in one thread of the owner's and act on its new replies. Safe to repeat: labels record what is done. */
  thread(root: MessageId): Effect.Effect<void, BoardError>
  /** Every thread in main, once. */
  sweep(): Effect.Effect<void, BoardError>
  /** Sweep, then follow the board's feed, handling each thread in main that changes; never ends. */
  readonly run: Effect.Effect<never>
}>()("@agent-board/protocol/Intake") {}
