/**
 * The orchestrator's watch on main, the owner's channel. Each new thread the owner starts there is
 * taken in: labelled for the orchestrator, made a task (the thread itself, by VB), and reacted to
 * with 👀. A later reply of the owner's is already in the task's thread; it wakes the task when it
 * waits on the owner (a question, or a failure); a plain approval word on an approval ask approves
 * that plan for the owner (`OwnerApproval`). Run by the runner that serves the orchestrator.
 */
import { Context, type Effect } from "effect"
import type { Approved } from "./Approval.ts"
import type { MessageId, TaskId } from "./Board.ts"
import type { BoardError, ProtocolError, StaleVersion } from "./errors.ts"

export class TakeIn extends Context.Service<TakeIn, {
  /** Take in one thread of the owner's and act on its new replies. Safe to repeat: labels record what is done. */
  thread(root: MessageId): Effect.Effect<void, BoardError>
  /** Every thread in main, once. */
  sweep(): Effect.Effect<void, BoardError>
  /** Sweep, then follow the board's feed, handling each thread in main that changes; never ends. */
  readonly run: Effect.Effect<never>
}>()("@agent-board/protocol/TakeIn") {}

/**
 * The owner's plain replies that approve (PRD A1, D1): the whole reply, trimmed, case and trailing
 * punctuation ignored. Anything longer ("yes but use B") is an answer.
 */
export const approvalWords: ReadonlyArray<string> = ["approve", "approved", "yes", "ok", "go", "lgtm"]

/** Whether a reply is exactly one of the approval words. */
export const isApprovalWord = (text: string): boolean =>
  approvalWords.includes(text.trim().replace(/[\p{P}\s]+$/u, "").toLowerCase())

/**
 * Approve a plan for the owner, as `plan approve` does, when the owner's own reply to an approval
 * ask is an approval word: the take-in watch has it where the machine's routes are loaded (the
 * orchestrator's runner). Without it, every reply is an answer.
 */
export class OwnerApproval extends Context.Service<OwnerApproval, {
  approve(project: string, request: TaskId | undefined): Effect.Effect<Approved, ProtocolError | StaleVersion>
}>()("@agent-board/protocol/OwnerApproval") {}
