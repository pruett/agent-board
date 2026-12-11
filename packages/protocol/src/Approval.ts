/**
 * The one human gate (docs/design/phases.md, "The one human gate"): the plan saves a project's PRD
 * and asks once for approval (`ask --owner-call --approval`); the owner reads the release request the
 * board makes from the PRD (`release show`) and approves it (`approve`), optionally changing a row's
 * agent. Approving labels the project approved and starts one build task per Tasks row; nothing
 * builds before. Only the owner approves, whatever `strict` says.
 */
import { Context, Effect, Option } from "effect"
import type { MessageId, TaskId } from "./Board.ts"
import { type OpenProject, openProject } from "./Doc.ts"
import { Entries } from "./Entries.ts"
import type { ProtocolError, StaleVersion } from "./errors.ts"
import type { ReleasePlan, ReleaseRequest } from "./Release.ts"

/** One row's agent changed at approval: `--agent T2=grok-cloud`. */
export interface AgentOverride {
  readonly row: string
  readonly agent: string
}

/** What approving did. */
export interface Approved {
  readonly project: string
  /** The PRD version approved: a new one when an override changed the Tasks. */
  readonly version: number
  /** The build task made for each row, in the order made. */
  readonly tasks: ReadonlyArray<{ readonly row: string; readonly id: TaskId; readonly agent: string | undefined }>
  /** The approval asks the owner's approval answered (the plan's tasks, woken by the owner's reply). */
  readonly answered: ReadonlyArray<TaskId>
}

/** A project's PRD waiting on the owner: the thread in main, and the task that asked. */
export interface PendingApproval {
  readonly project: string
  readonly thread: MessageId
  readonly ask: TaskId
}

export class Approval extends Context.Service<Approval, {
  /** The release request for a project, made from its current PRD. Open to every role (it only reads). */
  release(project: string, plan: ReleasePlan): Effect.Effect<ReleaseRequest, ProtocolError>
  /**
   * Owner only: approve the project's PRD. Each override edits that row's agent in the PRD first (a
   * new version); then the project is labelled approved, one build task is made per Tasks row (after
   * the rows its `after` names), and the approval ask is answered. Refused when the PRD has problems
   * (see `releaseRequest`) or the project is approved already.
   */
  approve(project: string, plan: ReleasePlan, overrides?: ReadonlyArray<AgentOverride>): Effect.Effect<Approved, ProtocolError | StaleVersion>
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
 * The board documents a phase prompt needs (runner/prompt.ts `PhasePromptInput`): the project's PRD
 * when there is a project, the org rules doc, and each open project as `name: goal · ticket`. A
 * document that can't be read is left out, never a reason to fail.
 */
export const phaseDocs = (project: Option.Option<string>): Effect.Effect<PhaseDocs, never, Entries> =>
  Effect.gen(function*() {
    const entries = yield* Entries
    const prd = Option.isNone(project)
      ? undefined
      : yield* entries.doc({ project: project.value }).pipe(Effect.option, Effect.map(Option.getOrUndefined))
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
