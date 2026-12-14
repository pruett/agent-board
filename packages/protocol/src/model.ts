/** Domain model, channels, labels, caller identity, and shared wire schemas. */
import { Context, Layer, Schema } from "effect"

export const MessageId = Schema.NonEmptyString.pipe(Schema.brand("MessageId"))
export type MessageId = typeof MessageId.Type
export const TaskId = MessageId
export type TaskId = MessageId

export const Labels = Schema.Record(Schema.String, Schema.String)
export type Labels = typeof Labels.Type

export const TaskState = Schema.Literals(["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"])
export type TaskState = typeof TaskState.Type

export const roles = ["owner", "orchestrator", "builder", "verifier", "reviewer"] as const
export const Role = Schema.Literals(roles)
export type Role = typeof Role.Type

export const phases = ["plan", "build", "verify", "review", "learn"] as const
export const Phase = Schema.Literals(phases)
export type Phase = typeof Phase.Type
export const DEFAULT_PIPELINE: ReadonlyArray<string> = phases

export const ProjectName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/, { message: "must be 1-40 lowercase letters, digits or -" }),
)
export const PhaseName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/, { message: "must be 1-40 lowercase letters, digits or -" }),
)
export const AgentName = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/, { message: "must be 1-40 letters, digits, ., _ or -" }),
)

export const mainChannel = "main"
export const orgContextChannel = "context/org"
export const projectChannel = (project: string): string => `p/${project}`
export const workChannel = (project: string): string => `p/${project}/work`
export const projectContextChannel = (project: string): string => `context/${project}`

export const projectOfChannel = (channel: string): string | undefined => {
  const m = /^(?:p|context)\/([^/]+)/.exec(channel)
  return m?.[1] && m[1] !== "org" ? m[1] : undefined
}

export const label = {
  from: "ab.from",
  for: "ab.for",
  project: "ab.project",
  parent: "ab.parent",
  about: "ab.about",
  asking: "ab.asking",
  approval: "ab.approval",
  approved: "ab.approved",
  startedBy: "ab.started-by",
  claim: "ab.claim",
  holder: "ab.holder",
  entry: "ab.entry",
  key: "ab.key",
  closed: "ab.closed",
  repo: "ab.repo",
  reason: "ab.reason",
  phase: "ab.phase",
  agent: "ab.agent",
  row: "ab.row",
  next: "ab.next",
  close: "ab.close",
  prd: "ab.prd",
  ticket: "ab.ticket",
  base: "ab.base",
  branch: "ab.branch",
  pr: "ab.pr",
  head: "ab.head",
  failures: "ab.failures",
  returned: "ab.returned",
  returns: "ab.returns",
} as const

export interface CallerInfo {
  readonly role: Role
  readonly machine: string
  readonly project?: string | undefined
  readonly phase?: string | undefined
  readonly agent?: string | undefined
  readonly task?: TaskId | undefined
}

export class Caller extends Context.Service<Caller, CallerInfo>()("@agent-board/protocol/Caller") {
  static readonly layer = (caller: CallerInfo): Layer.Layer<Caller> => Layer.succeed(Caller, caller)
}

export const TaskRef = Schema.Struct({
  id: TaskId,
  channel: Schema.String,
})
export interface TaskRef extends Schema.Schema.Type<typeof TaskRef> {}

export const Task = Schema.Struct({
  id: TaskId,
  channel: Schema.String,
  text: Schema.String,
  state: TaskState,
  from: Schema.String,
  for: Role,
  project: Schema.optionalKey(Schema.String),
  phase: Schema.optionalKey(Schema.String),
  row: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String),
  pr: Schema.optionalKey(Schema.String),
  head: Schema.optionalKey(Schema.String),
  base: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  result: Schema.optionalKey(Schema.String),
  awaitingApproval: Schema.optionalKey(Schema.Boolean),
  needs: Schema.Array(TaskId),
  createdAt: Schema.String,
})
export interface Task extends Schema.Schema.Type<typeof Task> {}

export const ThreadMessage = Schema.Struct({
  id: MessageId,
  from: Schema.String,
  text: Schema.String,
  at: Schema.String,
})
export interface ThreadMessage extends Schema.Schema.Type<typeof ThreadMessage> {}

export const Thread = Schema.Struct({
  task: Task,
  messages: Schema.Array(ThreadMessage),
  returned: Schema.optionalKey(Schema.String),
  proof: Schema.optionalKey(Schema.String),
})
export interface Thread extends Schema.Schema.Type<typeof Thread> {}

export const DocShown = Schema.Struct({
  doc: Schema.String,
  version: Schema.Number,
  text: Schema.String,
  at: Schema.optionalKey(Schema.String),
  by: Schema.optionalKey(Schema.String),
})
export interface DocShown extends Schema.Schema.Type<typeof DocShown> {}

export const DocChanged = Schema.Struct({
  doc: Schema.String,
  from: Schema.Number,
  version: Schema.Number,
  notified: Schema.Number,
})
export interface DocChanged extends Schema.Schema.Type<typeof DocChanged> {}

export const DecisionShown = Schema.Struct({
  text: Schema.String,
  default: Schema.optionalKey(Schema.String),
  blocking: Schema.Boolean,
})
export interface DecisionShown extends Schema.Schema.Type<typeof DecisionShown> {}

export const SwarmRowShown = Schema.Struct({
  id: Schema.String,
  what: Schema.String,
  files: Schema.Array(Schema.String),
  after: Schema.Array(Schema.String),
  agents: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
})
export interface SwarmRowShown extends Schema.Schema.Type<typeof SwarmRowShown> {}

export const PlanShown = Schema.Struct({
  project: Schema.String,
  version: Schema.Number,
  goal: Schema.optionalKey(Schema.String),
  gate: Schema.String,
  gateProblems: Schema.Array(Schema.String),
  decisions: Schema.Array(DecisionShown),
  phases: Schema.Array(Schema.String),
  swarm: Schema.Array(SwarmRowShown),
  problems: Schema.Array(Schema.String),
  text: Schema.String,
})
export interface PlanShown extends Schema.Schema.Type<typeof PlanShown> {}

export const PlanWaiting = Schema.Struct({
  project: Schema.String,
  ask: TaskId,
  thread: MessageId,
})
export interface PlanWaiting extends Schema.Schema.Type<typeof PlanWaiting> {}

const StartedRow = Schema.Struct({
  row: Schema.String,
  id: TaskId,
  agent: Schema.optionalKey(Schema.String),
})

export const ApprovedShown = Schema.Struct({
  project: Schema.String,
  version: Schema.Number,
  tasks: Schema.Array(StartedRow),
  answered: Schema.Array(TaskId),
})
export interface ApprovedShown extends Schema.Schema.Type<typeof ApprovedShown> {}

export const StartedShown = Schema.Struct({
  project: Schema.String,
  version: Schema.Number,
  tasks: Schema.Array(StartedRow),
})
export interface StartedShown extends Schema.Schema.Type<typeof StartedShown> {}

export const RowReport = Schema.Struct({
  row: Schema.String,
  task: TaskId,
  phase: Schema.String,
  state: TaskState,
  agent: Schema.optionalKey(Schema.String),
  pr: Schema.optionalKey(Schema.String),
  head: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  failures: Schema.Number,
  returns: Schema.Number,
})
export interface RowReport extends Schema.Schema.Type<typeof RowReport> {}

export const ClosingTask = Schema.Struct({
  task: TaskId,
  phase: Schema.String,
  state: TaskState,
})
export interface ClosingTask extends Schema.Schema.Type<typeof ClosingTask> {}

export const ProjectReport = Schema.Struct({
  project: Schema.String,
  rows: Schema.Array(RowReport),
  closing: Schema.Array(ClosingTask),
  misses: Schema.Array(Schema.String),
})
export interface ProjectReport extends Schema.Schema.Type<typeof ProjectReport> {}

export const ProjectSummary = Schema.Struct({
  name: Schema.String,
  repo: Schema.optionalKey(Schema.String),
  goal: Schema.optionalKey(Schema.String),
  approved: Schema.optionalKey(Schema.Number),
})
export interface ProjectSummary extends Schema.Schema.Type<typeof ProjectSummary> {}

export const Claim = Schema.Struct({
  task: Task,
  lease: Schema.String,
})
export interface Claim extends Schema.Schema.Type<typeof Claim> {}
