/**
 * The talking verbs. Each is one function and one CLI subcommand; the caller's role decides the
 * channel and the recipient, and a refused verb fails with NotAllowed.
 */
import { Context, type Effect } from "effect"
import type { TaskId } from "./Board.ts"
import type { Role } from "./chain.ts"
import type { ProtocolError } from "./errors.ts"
import type { Intent } from "./Intent.ts"
import type { TaskRef } from "./Read.ts"

/** What to assign: to which role below me, the brief, and the tasks it runs after. */
export interface Assignment {
  readonly to: Role
  readonly brief: string
  /** Tasks that must complete before this one is ready. */
  readonly after?: ReadonlyArray<TaskId>
  /** The project to assign in; the caller's project when left out. The orchestrator names it. */
  readonly project?: string
}

/** How to ask. */
export interface AskOptions {
  /** Only the owner can answer it (`ab.owner-call`). */
  readonly ownerCall?: boolean
  /**
   * The plan asks the owner to approve the project's PRD (`ab.approval` on the thread in main);
   * an owner call. The owner answers with `approve`, which starts the build.
   */
  readonly approval?: boolean
  /**
   * The answer the question takes when nobody gives one by its due time (`ab.default`, `ab.due`):
   * 2 hours after asking inside the owner's working day, else the next workday start (Workday.ts).
   * Only a question waiting on the owner in main is answered with it, by the take-in sweep; on any
   * other question it is a label the answerer reads. Not with `approval`.
   */
  readonly default?: string
}

/**
 * The talking verbs: request, assign, ask, answer, relay, done, fail, wait, cancel.
 *
 * Phase tasks (labelled `ab.phase`, made by `approve`): `done` makes the next phase's task (build →
 * verify → review, per `ab.next`); `ask` starts a short plan run with intent `change` in the
 * project, not a lead's answer; `fail` runs the task again once, and on a second failure starts that
 * plan `change` too, which reopens it when answered.
 */
export class Talk extends Context.Service<Talk, {
  /** Owner only: a task for the orchestrator, in main. */
  request(text: string): Effect.Effect<TaskRef, ProtocolError>
  /** Orchestrator or lead: a task one level down, from my current task. */
  assign(input: Assignment): Effect.Effect<TaskRef, ProtocolError>
  /**
   * Any agent: a question for my parent; my current task waits until it is answered. `ownerCall`:
   * only the owner can answer it (`ab.owner-call`), so an agent's answer must name the owner's reply.
   */
  ask(question: string, options?: AskOptions): Effect.Effect<TaskRef, ProtocolError>
  /**
   * Whoever was asked: close the question; the asker's task is ready again. The owner may give a
   * `response` id: their reply carries it (`ab.response`) and posts once under it, however often it is sent.
   * An agent answering an owner-call ask must give `response`: the owner's reply in main that the
   * answer passes on, by its message id (or its `ab.response`). Refused unless that message is the
   * owner's, in the ask's thread in main, and answers this question (or one raised about it on the
   * way up); the ask records the reply's message id.
   */
  answer(ask: TaskId, text: string, response?: string): Effect.Effect<void, ProtocolError>
  /**
   * Orchestrator: the owner answered a question waiting on them (`ask`, the task it holds up) in my
   * session rather than in the thread; post their words as their reply there, so the task goes on.
   */
  relay(ask: TaskId, text: string): Effect.Effect<void, ProtocolError>
  /** Close my current task with its result. The one thing an agent posts about its work. */
  done(result: string): Effect.Effect<void, ProtocolError>
  /** Close my current task as failed, with the reason; my parent hears of it. */
  fail(reason: string): Effect.Effect<void, ProtocolError>
  /** Park my current task until every open task I assigned from it has completed; this ends my session. */
  wait(): Effect.Effect<void, ProtocolError>
  /** Cancel a task I assigned, with the reason. */
  cancel(task: TaskId, reason: string): Effect.Effect<void, ProtocolError>
  /**
   * Orchestrator: record what the owner wants from my current task, a request. Its intent decides
   * whether I may assign from it, and in which projects; triaging again replaces it.
   */
  triage(intent: Intent): Effect.Effect<void, ProtocolError>
}>()("@agent-board/protocol/Talk") {}
