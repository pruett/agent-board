/** Single verb table driving HTTP `POST /v1/<verb>`, MCP tools, and CLI remote codecs. */
import { Context, Effect, Schema } from "effect"
import {
  AgentName,
  answer,
  appendDoc,
  ApprovedShown,
  approvePlan,
  ask,
  Board,
  Caller,
  type CallerInfo,
  cancel,
  claim,
  closeProject,
  DocChanged,
  DocShown,
  done,
  fail,
  heldBy,
  inbox,
  label,
  listProjects,
  mainChannel,
  newProject,
  pendingApprovals,
  PhaseName,
  type PlanRoutes,
  PlanShown,
  planSummary,
  PlanWaiting,
  ProjectName,
  projectOfChannel,
  ProjectReport,
  projectReport,
  ProjectSummary,
  projectTasks,
  type ProtocolError,
  readDoc,
  readThread,
  remember,
  renew,
  request,
  StartedShown,
  startPlan,
  startProjectReview,
  Task,
  TaskId,
  TaskRef,
  Thread,
  writeDoc,
} from "@agent-board/protocol"
import { Conflict, Refused, Unavailable, type VerbError } from "./errors.ts"

export interface SessionService {
  readonly tokenId: string
  readonly caller: CallerInfo
  readonly routes: PlanRoutes
  readonly noteTask: (id: string) => void
  readonly run: <A>(effect: Effect.Effect<A, ProtocolError, Board | Caller>, task?: TaskId) => Effect.Effect<A, VerbError>
}

export class Session extends Context.Service<Session, SessionService>()("@agent-board/gateway/Session") {}

const PlainText = Schema.String.check(
  Schema.isMinLength(1, { message: "must not be empty" }),
  Schema.isMaxLength(10_000, { message: "at most 10,000 characters" }),
  Schema.makeFilter((s: string) => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s) || "must not contain control characters"),
)
const ShortText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
const ProjectOpt = Schema.optionalKey(ProjectName)
const PhaseOpt = Schema.optionalKey(PhaseName)
const AgentOpt = Schema.optionalKey(AgentName)
const Version = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Empty = Schema.Struct({})
const Ok = Schema.Struct({ ok: Schema.Literal(true) })
const ClaimResult = Schema.Struct({ task: Schema.NullOr(Task) })

export const mapProtocolError = (e: ProtocolError): VerbError => {
  switch (e._tag) {
    case "Protocol.NotAllowed":
      return new Refused({ reason: "NotAllowed", message: e.message })
    case "Protocol.NoCurrentTask":
      return new Refused({ reason: "NoCurrentTask", message: e.message })
    case "Protocol.StaleVersion":
      return new Conflict({ code: "stale_version", message: e.message })
    case "Protocol.BoardError":
      if (e.status === 403 || e.status === 404) return new Refused({ reason: "OutOfScope", message: "task or channel is outside this token's scope" })
      if (e.status === 409) return new Conflict({ ...(e.code ? { code: e.code } : {}), message: e.reason })
      return new Unavailable({ message: e.reason })
  }
}

const ownProject = Effect.fnUntraced(function*(session: SessionService, requested?: string): Effect.fn.Return<string, Refused> {
  if (session.caller.role === "owner") {
    if (!requested) return yield* new Refused({ reason: "NotAllowed", message: "owner tokens must pass project" })
    return requested
  }
  const mine = session.caller.project
  if (!mine) return yield* new Refused({ reason: "OutOfScope", message: "token has no project" })
  if (requested && requested !== mine) {
    return yield* new Refused({ reason: "OutOfScope", message: `project ${requested} is outside token project ${mine}` })
  }
  return mine
})

const resolvePhase = Effect.fnUntraced(function*(session: SessionService, requested?: string): Effect.fn.Return<string | undefined, Refused> {
  if (session.caller.phase) {
    if (requested && requested !== session.caller.phase) {
      return yield* new Refused({ reason: "OutOfScope", message: `phase ${requested} is outside token phase ${session.caller.phase}` })
    }
    return session.caller.phase
  }
  return requested
})

const resolveAgent = Effect.fnUntraced(function*(session: SessionService, requested?: string): Effect.fn.Return<string | undefined, Refused> {
  if (session.caller.agent) {
    if (requested && requested !== session.caller.agent) {
      return yield* new Refused({ reason: "OutOfScope", message: `agent ${requested} is outside token agent ${session.caller.agent}` })
    }
    return session.caller.agent
  }
  return requested
})

const ensureTaskInScope = Effect.fnUntraced(function*(session: SessionService, id: TaskId): Effect.fn.Return<void, VerbError> {
  session.noteTask(id)
  if (session.caller.role === "owner") return
  const t = yield* session.run(Board.use((b) => b.task(id)))
  const project = t.labels[label.project] ?? projectOfChannel(t.channel)
  if (t.channel === mainChannel || project !== session.caller.project) {
    return yield* new Refused({ reason: "OutOfScope", message: `#${id} is not in project ${session.caller.project}` })
  }
})

const ensureHeld = Effect.fnUntraced(function*(session: SessionService, id: TaskId): Effect.fn.Return<void, VerbError> {
  yield* ensureTaskInScope(session, id)
  const held = yield* session.run(heldBy(id, session.tokenId))
  if (!held) return yield* new Refused({ reason: "NotHeld", message: `#${id} is not held by this token` })
})

const parseOverride = Effect.fnUntraced(function*(s: string): Effect.fn.Return<{ readonly row: string; readonly agent: string }, Refused> {
  const eq = s.indexOf("=")
  if (eq <= 0 || eq === s.length - 1) return yield* new Refused({ reason: "NotAllowed", message: `bad agent override "${s}": use ROW=AGENT` })
  return { row: s.slice(0, eq), agent: s.slice(eq + 1) }
})

export type Who = "bots" | "owner" | "any"

export interface VerbSpec<I extends Schema.Top = Schema.Top, O extends Schema.Top = Schema.Top> {
  readonly description: string
  readonly payload: I
  readonly success: O
  readonly who: Who
  readonly posts: boolean
  readonly readOnly: boolean
  readonly run: (input: I["Type"]) => Effect.Effect<O["Type"], VerbError, Session>
}

const verb = <I extends Schema.Top, O extends Schema.Top>(spec: VerbSpec<I, O>): VerbSpec<I, O> => spec

export const verbs = {
  inbox: verb({
    description: "List open tasks addressed to your role (optionally filtered by phase/agent, or questions/approvals waiting on the owner).",
    payload: Schema.Struct({ phase: PhaseOpt, agent: AgentOpt }),
    success: Schema.Array(Task),
    who: "any",
    posts: false,
    readOnly: true,
    run: ({ phase, agent }) =>
      Session.use((s) =>
        Effect.gen(function*() {
          const p = yield* resolvePhase(s, phase)
          const a = yield* resolveAgent(s, agent)
          return yield* s.run(inbox({ ...(p ? { phases: [p] } : {}), ...(a ? { agents: [a] } : {}) }))
        }),
      ),
  }),

  thread: verb({
    description: "Read one task and its full message thread, including verify proof or send-back findings.",
    payload: Schema.Struct({ task: TaskId }),
    success: Thread,
    who: "any",
    posts: false,
    readOnly: true,
    run: ({ task }) => Session.use((s) => ensureTaskInScope(s, task).pipe(Effect.andThen(s.run(readThread(task))))),
  }),

  tasks: verb({
    description: "List tasks in a project (default: open; pass all: true for completed/failed too).",
    payload: Schema.Struct({ project: ProjectOpt, all: Schema.optionalKey(Schema.Boolean) }),
    success: Schema.Array(Task),
    who: "any",
    posts: false,
    readOnly: true,
    run: ({ project, all }) =>
      Session.use((s) => ownProject(s, project).pipe(Effect.flatMap((p) => s.run(projectTasks(p, all ? "all" : "open"))))),
  }),

  report: verb({
    description: "Read the project's SDLC status report (rows, PRs, closing tasks, and misses).",
    payload: Schema.Struct({ project: ProjectOpt }),
    success: ProjectReport,
    who: "any",
    posts: false,
    readOnly: true,
    run: ({ project }) => Session.use((s) => ownProject(s, project).pipe(Effect.flatMap((p) => s.run(projectReport(p))))),
  }),

  claim: verb({
    description: "Claim the oldest ready task for your role in your project (optionally filtered by phase/agent; token bounds always apply).",
    payload: Schema.Struct({ phase: PhaseOpt, agent: AgentOpt }),
    success: ClaimResult,
    who: "bots",
    posts: false,
    readOnly: false,
    run: ({ phase, agent }) =>
      Session.use((s) =>
        Effect.gen(function*() {
          const project = yield* ownProject(s)
          const p = yield* resolvePhase(s, phase)
          const a = yield* resolveAgent(s, agent)
          const c = yield* s.run(
            claim({
              project,
              ...(p ? { phases: [p] } : {}),
              ...(a ? { agents: [a] } : {}),
              holder: s.tokenId,
            }),
          )
          if (c) s.noteTask(c.task.id)
          return { task: c ? c.task : null }
        }),
      ),
  }),

  renew: verb({
    description: "Extend your claim lease on a held task.",
    payload: Schema.Struct({ task: TaskId }),
    success: Ok,
    who: "bots",
    posts: false,
    readOnly: false,
    run: ({ task }) => Session.use((s) => ensureHeld(s, task).pipe(Effect.andThen(s.run(renew(task, s.tokenId), task)), Effect.as({ ok: true as const }))),
  }),

  done: verb({
    description: "Complete a held task with its result (include PR URL and head SHA on build tasks).",
    payload: Schema.Struct({ task: TaskId, result: PlainText }),
    success: Ok,
    who: "bots",
    posts: true,
    readOnly: false,
    run: ({ task, result }) =>
      Session.use((s) => ensureHeld(s, task).pipe(Effect.andThen(s.run(done(result, task), task)), Effect.as({ ok: true as const }))),
  }),

  fail: verb({
    description: "Fail a held task with the reason (verify/review failures automatically send back to build).",
    payload: Schema.Struct({ task: TaskId, reason: PlainText }),
    success: Ok,
    who: "bots",
    posts: true,
    readOnly: false,
    run: ({ task, reason }) =>
      Session.use((s) => ensureHeld(s, task).pipe(Effect.andThen(s.run(fail(reason, task), task)), Effect.as({ ok: true as const }))),
  }),

  ask: verb({
    description: "Block a held task with a question (escalates to plan, or to owner with ownerCall/approval).",
    payload: Schema.Struct({
      task: TaskId,
      question: PlainText,
      ownerCall: Schema.optionalKey(Schema.Boolean),
      approval: Schema.optionalKey(Schema.Boolean),
    }),
    success: TaskRef,
    who: "bots",
    posts: true,
    readOnly: false,
    run: ({ task, question, ownerCall, approval }) =>
      Session.use((s) =>
        ensureHeld(s, task).pipe(
          Effect.andThen(s.run(ask(question, { task, ownerCall, approval, project: s.caller.project }), task)),
        ),
      ),
  }),

  answer: verb({
    description: "Answer a waiting question and unblock the asking task.",
    payload: Schema.Struct({ ask: TaskId, text: PlainText }),
    success: Ok,
    who: "any",
    posts: true,
    readOnly: false,
    run: ({ ask: askId, text }) =>
      Session.use((s) => ensureTaskInScope(s, askId).pipe(Effect.andThen(s.run(answer(askId, text))), Effect.as({ ok: true as const }))),
  }),

  cancel: verb({
    description: "Cancel an open task in scope.",
    payload: Schema.Struct({ task: TaskId, reason: PlainText }),
    success: Ok,
    who: "any",
    posts: true,
    readOnly: false,
    run: ({ task, reason }) =>
      Session.use((s) => ensureTaskInScope(s, task).pipe(Effect.andThen(s.run(cancel(task, reason))), Effect.as({ ok: true as const }))),
  }),

  remember: verb({
    description: "Append a bullet to the project PRD Log (or org rules Log for owner).",
    payload: Schema.Struct({ text: PlainText, project: ProjectOpt }),
    success: DocChanged,
    who: "any",
    posts: true,
    readOnly: false,
    run: ({ text, project }) =>
      Session.use((s) =>
        s.caller.role === "owner"
          ? s.run(remember(text, project))
          : ownProject(s, project).pipe(Effect.flatMap((p) => s.run(remember(text, p)))),
      ),
  }),

  prd_show: verb({
    description: "Read the project's PRD document and its current version.",
    payload: Schema.Struct({ project: ProjectOpt }),
    success: DocShown,
    who: "any",
    posts: false,
    readOnly: true,
    run: ({ project }) => Session.use((s) => ownProject(s, project).pipe(Effect.flatMap((p) => s.run(readDoc({ project: p }))))),
  }),

  prd_update: verb({
    description: "Replace the project's PRD at expected version (409 stale_version if outdated).",
    payload: Schema.Struct({ project: ProjectOpt, text: PlainText, version: Version, reason: ShortText }),
    success: DocChanged,
    who: "any",
    posts: true,
    readOnly: false,
    run: ({ project, text, version, reason }) =>
      Session.use((s) => ownProject(s, project).pipe(Effect.flatMap((p) => s.run(writeDoc({ project: p }, text, version, reason))))),
  }),

  prd_append: verb({
    description: "Append text to one section of the project's PRD at expected version.",
    payload: Schema.Struct({ project: ProjectOpt, section: ShortText, text: PlainText, version: Version }),
    success: DocChanged,
    who: "any",
    posts: true,
    readOnly: false,
    run: ({ project, section, text, version }) =>
      Session.use((s) => ownProject(s, project).pipe(Effect.flatMap((p) => s.run(appendDoc({ project: p }, section, text, version))))),
  }),

  rules_show: verb({
    description: "Read the org rules document and its version.",
    payload: Empty,
    success: DocShown,
    who: "any",
    posts: false,
    readOnly: true,
    run: () => Session.use((s) => s.run(readDoc("org"))),
  }),

  rules_update: verb({
    description: "Rewrite the org rules document (owner only).",
    payload: Schema.Struct({ text: PlainText, version: Version, reason: ShortText }),
    success: DocChanged,
    who: "owner",
    posts: true,
    readOnly: false,
    run: ({ text, version, reason }) => Session.use((s) => s.run(writeDoc("org", text, version, reason))),
  }),

  request: verb({
    description: "File a new owner request in main (creates a ready plan task; owner only).",
    payload: Schema.Struct({ text: PlainText, project: ProjectOpt }),
    success: TaskRef,
    who: "owner",
    posts: true,
    readOnly: false,
    run: ({ text, project }) => Session.use((s) => s.run(request(text, project))),
  }),

  plan_list: verb({
    description: "List projects waiting for owner plan approval (owner only).",
    payload: Empty,
    success: Schema.Array(PlanWaiting),
    who: "owner",
    posts: false,
    readOnly: true,
    run: () => Session.use((s) => s.run(pendingApprovals())),
  }),

  plan_show: verb({
    description: "Compute the plan summary, open decisions, and swarm table from a project's PRD.",
    payload: Schema.Struct({ project: ProjectName }),
    success: PlanShown,
    who: "owner",
    posts: false,
    readOnly: true,
    run: ({ project }) => Session.use((s) => s.run(planSummary(project, s.routes))),
  }),

  plan_approve: verb({
    description: "Approve a project's PRD and start its build tasks (owner only).",
    payload: Schema.Struct({ project: ProjectName, agents: Schema.optionalKey(Schema.Array(ShortText)) }),
    success: ApprovedShown,
    who: "owner",
    posts: true,
    readOnly: false,
    run: ({ project, agents }) =>
      Session.use((s) =>
        Effect.forEach(agents ?? [], parseOverride).pipe(
          Effect.flatMap((overrides) => s.run(approvePlan(project, s.routes, overrides))),
        ),
      ),
  }),

  plan_start: verb({
    description: "Start unstarted build rows for a Gate: none PRD without owner approval.",
    payload: Schema.Struct({ project: ProjectName }),
    success: StartedShown,
    who: "owner",
    posts: true,
    readOnly: false,
    run: ({ project }) => Session.use((s) => s.run(startPlan(project, s.routes))),
  }),

  project_list: verb({
    description: "List open projects (owner only).",
    payload: Empty,
    success: Schema.Array(ProjectSummary),
    who: "owner",
    posts: false,
    readOnly: true,
    run: () => Session.use((s) => s.run(listProjects())),
  }),

  project_new: verb({
    description: "Create or reopen a project and its channels (owner only).",
    payload: Schema.Struct({ project: ProjectName, repo: Schema.optionalKey(ShortText) }),
    success: ProjectSummary,
    who: "owner",
    posts: true,
    readOnly: false,
    run: ({ project, repo }) => Session.use((s) => s.run(newProject(project, repo))),
  }),

  project_close: verb({
    description: "Cancel open tasks and close a project (owner only).",
    payload: Schema.Struct({ project: ProjectName, reason: PlainText }),
    success: Schema.Struct({ project: Schema.String, canceled: Schema.Number }),
    who: "owner",
    posts: true,
    readOnly: false,
    run: ({ project, reason }) => Session.use((s) => s.run(closeProject(project, reason))),
  }),

  project_review: verb({
    description: "Start the project's closing review task (owner only).",
    payload: Schema.Struct({ project: ProjectName }),
    success: Schema.Struct({ task: Schema.NullOr(TaskId) }),
    who: "owner",
    posts: true,
    readOnly: false,
    run: ({ project }) => Session.use((s) => s.run(startProjectReview(project, false)).pipe(Effect.map((t) => ({ task: t ?? null })))),
  }),
} as const

export type VerbName = keyof typeof verbs
export const verbNames = Object.keys(verbs) as ReadonlyArray<VerbName>
export const isVerbName = (s: string): s is VerbName => Object.hasOwn(verbs, s)
export const verbList = verbNames.map((name) => ({ name, ...verbs[name] }))
