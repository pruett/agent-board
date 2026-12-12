/**
 * The one human gate (docs/design/phases.md, "The one human gate"): the plan saves a project's PRD
 * and asks once for approval (`ask --owner-call --approval`); the owner reads the plan summary the
 * board makes from the PRD (`plan show`) and approves it (`approve`), optionally changing a row's
 * agent. Approving labels the project approved and starts one build task per Tasks row; nothing
 * builds before. Only the owner approves, whatever `strict` says.
 *
 * Every call may name a request (its task id in main): then the plan is that request's PRD
 * (`prd:<request>`) and approving labels the request's root approved in that project
 * (`ab.approved.<project>` = the version, one label per project) instead of the project's note, so each request is
 * approved once per project, on its own (docs/adr/0001-per-request-prd.md). An approval ask records
 * which PRD it is about (`ab.request`), so approving one PRD answers only the asks about it.
 */
import { Context, Effect, Option } from "effect"
import { type MessageId, TaskId } from "./Board.ts"
import { type OpenProject, openProject } from "./Doc.ts"
import { Entries } from "./Entries.ts"
import type { ProtocolError, StaleVersion } from "./errors.ts"
import type { PlanRoutes, PlanSummary } from "./PlanSummary.ts"

/** One row's agent changed at approval: `--agent T2=grok-cloud`. */
export interface AgentOverride {
  readonly row: string
  readonly agent: string
}

/** What approving did. */
export interface Approved {
  readonly project: string
  /** The request whose PRD was approved; absent for the project's PRD. */
  readonly request?: TaskId
  /** The PRD version approved: a new one when an override changed the Tasks. */
  readonly version: number
  /** The build task made for each row, in the order made. */
  readonly tasks: ReadonlyArray<{ readonly row: string; readonly id: TaskId; readonly agent: string | undefined }>
  /** The approval asks the owner's approval answered (the plan's tasks, woken by the owner's reply). */
  readonly answered: ReadonlyArray<TaskId>
}

/** What `plan start` did: a `Gate: none` plan's build started without the owner's approval. */
export interface Started {
  readonly project: string
  /** The request whose own PRD was started; absent for the project's PRD. */
  readonly request?: TaskId
  /** The PRD version started from. */
  readonly version: number
  /** One build task per Tasks row, as `approve` makes them. */
  readonly tasks: ReadonlyArray<{ readonly row: string; readonly id: TaskId; readonly agent: string | undefined }>
  /** The owner's notice in the request's thread in main, naming the task and how to stop it. */
  readonly notice: MessageId
}

/** A project's PRD waiting on the owner: the thread in main, and the task that asked. */
export interface PendingApproval {
  readonly project: string
  readonly thread: MessageId
  readonly ask: TaskId
  /** The request whose PRD the ask is about (`ab.request` on the ask); absent for the project's PRD. */
  readonly request?: TaskId
}

export class Approval extends Context.Service<Approval, {
  /** The plan summary for a project (or one request in it), made from its current PRD. Open to every role (it only reads). */
  summary(project: string, plan: PlanRoutes, request?: TaskId): Effect.Effect<PlanSummary, ProtocolError>
  /**
   * Owner only: approve the project's PRD, or with `request` that request's. Each override edits that
   * row's agent in the PRD first (a new version); then the project (the request) is labelled approved,
   * one build task is made per Tasks row (after the rows its `after` names), and the approval ask is
   * answered. Refused when the PRD has problems (see `planSummary`) or it is approved already.
   */
  approve(
    project: string,
    plan: PlanRoutes,
    overrides?: ReadonlyArray<AgentOverride>,
    request?: TaskId,
  ): Effect.Effect<Approved, ProtocolError | StaleVersion>
  /**
   * The orchestrator (the plan) or the owner: start a PRD's build without the owner's approval
   * (`plan start`, PRD A4, D2, D3). Only when the PRD's `Gate:` line is `none`; a Gate naming a
   * reserved action (deploy, secrets, spending, delete-remote, prod-write) is refused: "ask the
   * owner: agent-board ask --approval"; a missing or unknown one is refused with how to fix the line. Makes the build tasks as `approve`
   * does (then verify and review, as for any row), each labelled `ab.started-by` with the caller's
   * role, and replies in the request's thread in main (for the project's PRD, the thread the calling
   * task serves) naming the tasks and `agent-board cancel <task>`. It does not label the PRD
   * approved: "approved" stays the owner's word. Run again at the same PRD version, it gives the
   * same tasks and posts no second notice. At a later PRD version, or after an approve, rows that
   * have a build task keep it and only the other rows get one; refused when every row has its task.
   */
  start(project: string, plan: PlanRoutes, request?: TaskId): Effect.Effect<Started, ProtocolError>
  /** Owner only: the projects waiting on the owner's approval, oldest thread first; none for anyone else. */
  pending(): Effect.Effect<ReadonlyArray<PendingApproval>, ProtocolError>
  /**
   * The owner or the orchestrator (the close intent): hand the project to its review now, the
   * project-level review task that asks the owner once to merge every PR and closes the project
   * (Closing.ts), `project review`. Started once: a second call, or one after every row's review started it, gives
   * the same task. Refused for a project with no approved tasks.
   */
  reviewProject(project: string): Effect.Effect<TaskId, ProtocolError>
}>()("@agent-board/protocol/Approval") {}

/** What a phase prompt fills from the board: the project's PRD and its version, the org rules doc, the open projects. */
export interface PhaseDocs {
  readonly prd?: { readonly text: string; readonly version: number }
  readonly rules?: string
  readonly openProjects: ReadonlyArray<OpenProject>
}

/**
 * The board documents a phase prompt needs (runner/prompt.ts `PhasePromptInput`): the PRD when there
 * is a project (the request's own, `prd:<request>`, for a task carrying `ab.request`; else the
 * project's), the org rules doc, and each open project as `name: goal · ticket`. A document that
 * can't be read is left out, never a reason to fail.
 */
export const phaseDocs = (project: Option.Option<string>, request?: string): Effect.Effect<PhaseDocs, never, Entries> =>
  Effect.gen(function*() {
    const entries = yield* Entries
    const prd = Option.isNone(project)
      ? undefined
      : yield* entries.doc(request === undefined ? { project: project.value } : { project: project.value, request: TaskId.make(request) }).pipe(
        Effect.option,
        Effect.map(Option.getOrUndefined),
      )
    const rules = yield* entries.doc("org").pipe(Effect.option, Effect.map(Option.getOrUndefined))
    const names = yield* entries.projects().pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>))
    const openProjects = yield* Effect.forEach(names, (name) =>
      entries.doc({ project: name }).pipe(
        Effect.map((d) => openProject(name, d.text)),
        Effect.orElseSucceed((): OpenProject => ({ name })),
      ))
    return {
      ...(prd === undefined || prd.version === 0 ? {} : { prd: { text: prd.text, version: prd.version } }),
      ...(rules === undefined || rules.version === 0 || rules.text.trim() === "" ? {} : { rules: rules.text }),
      openProjects,
    }
  })
