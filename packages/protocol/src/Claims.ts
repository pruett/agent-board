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
  /**
   * The claim's lease ran out with nobody acting on the task: it is ready again, still labelled
   * with this claim. Not so when the session parked it (ask, wait) and it became ready later.
   */
  lapsed: Schema.Boolean,
  /** How many sessions in a row ran past the session limit and were restarted on this task. */
  restarts: Schema.Number,
}) {}

/**
 * The session working on a claimed task, as recorded on the task when it started: which machine's
 * runner started it, on which host, the host's id for it, and where it runs. Never a token.
 */
export class RecordedSession extends Schema.Class<RecordedSession>("@agent-board/protocol/RecordedSession")({
  machine: Schema.String,
  host: Schema.String,
  id: Schema.String,
  where: Schema.String,
  /** When it started, in milliseconds since the epoch. */
  startedAt: Schema.Number,
}) {}

/**
 * A task this machine's runner had a session on, found when a runner starts. `claim` is the claim the
 * session still works under; none when that claim's lease lapsed and nobody has claimed the task since.
 */
export class Orphan extends Schema.Class<Orphan>("@agent-board/protocol/Orphan")({
  task: Task,
  session: RecordedSession,
  claim: Schema.Option(Claim),
}) {}

/** Narrows `next`: only these projects' tasks (absent: every project). The orchestrator's tasks in main are never narrowed. */
export interface NextOptions {
  readonly projects?: ReadonlyArray<string>
  /** Tasks not to claim: the runner's own, whose sessions it still supervises. */
  readonly exclude?: ReadonlyArray<string>
  /**
   * Only tasks routed to one of these agents (`ab.agent`), or to none (open): a runner names the
   * agents it starts locally, so a task for a cloud agent stays for its cloud host or a pull bot.
   * Absent: any task, whatever its agent.
   */
  readonly agents?: ReadonlyArray<string>
}

/** Where a phase task's session works, written on it when its worktree is made (`ab.branch`, `ab.workspace`). */
export interface StartedWorkspace {
  readonly path: string
  readonly branch: string
  /** What the branch was cut from (`origin/HEAD`), when the worktree was made now; written as `ab.base`. */
  readonly base?: string
}

/** How a task failed, beyond its reason. */
export interface FailOptions {
  /** The session ran out its phase's time box (`45m`): the task is labelled `ab.timed-out` with it. */
  readonly timedOut?: string
}

/** The runner's verbs: next, renew, release, state, fail, restart, resetRestarts, started, orphans, reclaim. */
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
  fail(claim: Claim, reason: string, options?: FailOptions): Effect.Effect<void, BoardError>
  /**
   * Give back a task whose session ran past the session limit, so the next session takes it: post
   * `line` in its thread, count one more restart in a row, and release it (ready again). Tried
   * again for the same session, it counts and posts once.
   */
  restart(claim: Claim, line: string): Effect.Effect<void, BoardError>
  /** Start the count of restarts in a row again, once a session parked the task (ask, wait). */
  resetRestarts(task: Task): Effect.Effect<void, BoardError>
  /**
   * Post the one start line in the task's thread (`started · <machine> · <where>`), and record the
   * session on the task so a runner started later can pick it up. With a workspace (a build
   * session's worktree), label the task `ab.branch` and `ab.workspace`, which the next phase's
   * task inherits.
   */
  started(claim: Claim, where: string, session: RecordedSession, workspace?: StartedWorkspace): Effect.Effect<void, BoardError>
  /**
   * The open tasks for these roles with a session recorded on this caller's machine: claimed under
   * the claim the session started with, or ready again because that claim lapsed. Tasks claimed
   * since by anyone else are left out.
   */
  orphans(roles: ReadonlyArray<Role>, options?: NextOptions): Effect.Effect<ReadonlyArray<Orphan>, BoardError>
  /** Claim a ready task again for the session already working on it; the record moves to the new claim. */
  reclaim(task: Task): Effect.Effect<Claim, BoardError>
}>()("@agent-board/protocol/Claims") {}
