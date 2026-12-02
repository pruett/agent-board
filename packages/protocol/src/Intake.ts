/**
 * The orchestrator's watch on main, the owner's channel. Each new thread the owner starts there is
 * taken in: reacted to with 👀, made a task in the orchestrator's channel, and answered with a
 * reply naming that task. Each later reply of the owner's in the thread is passed on: to the task
 * blocked on the owner's answer, else to the thread's task, else (that task being over) to a new
 * task that follows it. Run by the runner that serves the orchestrator; no agent session needed.
 */
import { Context, type Effect } from "effect"
import type { MessageId } from "./Board.ts"
import type { BoardError } from "./errors.ts"

export class Intake extends Context.Service<Intake, {
  /** Take in one thread of the owner's and pass on its new replies. Safe to repeat: labels record what is done. */
  thread(root: MessageId): Effect.Effect<void, BoardError>
  /** Every thread in main, once. */
  sweep(): Effect.Effect<void, BoardError>
  /** Sweep, then follow the board's feed, handling each thread in main that changes; never ends. */
  readonly run: Effect.Effect<never>
}>()("@agent-board/protocol/Intake") {}
