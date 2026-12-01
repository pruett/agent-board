/**
 * The runner's side of the board: claim a ready task for a role, keep the lease, report on the
 * session. Wraps the board's task claim; nothing else may claim.
 */
import { Context, type Effect, type Option, Schema } from "effect"
import { TaskState } from "./Board.ts"
import type { Role } from "./chain.ts"
import type { BoardError } from "./errors.ts"
import { Task } from "./Read.ts"

/** A task a runner holds, with the lease that holds it. */
export class Claim extends Schema.Class<Claim>("@agent-board/protocol/Claim")({
  task: Task,
  lease: Schema.String,
}) {}

/** Where a claimed task stands now, and whether this claim still holds it. */
export class ClaimState extends Schema.Class<ClaimState>("@agent-board/protocol/ClaimState")({
  state: TaskState,
  held: Schema.Boolean,
}) {}

/** Narrows `next`: only these projects' tasks (absent: every project). The orchestrator's tasks in main are never narrowed. */
export interface NextOptions {
  readonly projects?: ReadonlyArray<string>
}

/** The runner's verbs: next, renew, release, state, fail, started. */
export class Claims extends Context.Service<Claims, {
  /** The oldest ready task for any of these roles; waits a while, then none. */
  next(roles: ReadonlyArray<Role>, options?: NextOptions): Effect.Effect<Option.Option<Claim>, BoardError>
  /** Keep the lease while the session runs. */
  renew(claim: Claim): Effect.Effect<void, BoardError>
  /** Give the task back; it is ready again. */
  release(claim: Claim): Effect.Effect<void, BoardError>
  /** The task's current state and whether this claim still holds it. */
  state(claim: Claim): Effect.Effect<ClaimState, BoardError>
  /** Give up a task whose session died; its parent hears of it. */
  fail(claim: Claim, reason: string): Effect.Effect<void, BoardError>
  /** Post the one start line in the task's thread: where the session is running. */
  started(claim: Claim, where: string): Effect.Effect<void, BoardError>
}>()("@agent-board/protocol/Claims") {}
