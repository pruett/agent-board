/**
 * The gateway's verbs, each described once: its name, what it does, its input and output schemas,
 * whether it posts (a tighter rate limit), and its handler. The HTTP API (`POST /v1/<name>`, api.ts)
 * is generated from this table, and so are the MCP tools at `/mcp` (mcp.ts), so a verb changes in
 * one place. The descriptions are what a bot reads to use a verb: they say when to call it and what
 * comes next.
 *
 * A bot never names its role, project or machine: they come from its token (`Session.bot`). It names
 * only the task it acts on, and every call is checked twice: here, that the task is in the token's
 * project and that the bot holds its claim; then by the protocol's own chain rules for its Caller.
 * What a bot posts is untrusted text: capped in size, free of control characters, and stored as
 * plain text, never interpreted.
 *
 * An owner token (no project) calls only what its verbs' `who` allows it: `request`, `plan_list`, `plan_show`, `plan_approve`, `plan_start`,
 * `plan_show`, the rules doc and `get_skill`; a bot token never calls those marked `owner`.
 */
import { Context, DateTime, Effect, Option, Schema } from "effect"
import {
  type Approval,
  Approval as ApprovalService,
  Board,
  type BoardError,
  type BoardTask,
  type Caller,
  type Claims,
  Claims as ClaimsService,
  Doc,
  DocKey,
  type DocVersion,
  type DocWritten,
  Entries,
  type Scope as ScopeType,
  type StaleVersion,
  heldBy,
  holderOf,
  mainChannel,
  Note,
  parentOf,
  projectChannel,
  type Read,
  type PlanRoutes,
  type PlanSummary,
  gateText,
  planText,
  Read as ReadService,
  recordHolder,
  RoleDescription,
  Role,
  Scope,
  Setting,
  type Talk,
  Talk as TalkService,
  Task,
  type TaskId,
  TaskId as TaskIdSchema,
  TaskRef,
  Thread,
  type TaskTree,
  workChannel,
} from "@agent-board/protocol"
import type { ResolvedBot } from "@agent-board/bot-tokens"
import { Conflict, Refused, type VerbError } from "./errors.ts"

/** The protocol's services, as the bot, over the gateway's own board token. */
export type Protocol = Talk | Read | Entries | Claims | Approval | Board | Caller

/** A skill as `get_skill` gives it; where it was found goes only in the log. */
export interface SkillFound {
  readonly name: string
  readonly description: string
  readonly text: string
  readonly source: string
}

/**
 * Where `get_skill` finds skills (docs/design/phases.md, "Access, push and pull"): the phases' skills,
 * then the project's repo's. The CLI's `gateway serve` gives one; without it there are none.
 */
export interface SkillLibrary {
  /** The skill of this name for a token in `project` (none for an owner token), if there is one. */
  readonly find: (name: string, project: string | undefined) => SkillFound | undefined
  /** Every skill name there, for a refusal that says what there is. */
  readonly names: (project: string | undefined) => ReadonlyArray<string>
}

/** No skills: a gateway that was given no library. */
export const noSkills: SkillLibrary = { find: () => undefined, names: () => [] }

/** The call being served: the bot its token stands for, and a way to run the protocol as it. */
export class Session extends Context.Service<Session, {
  readonly bot: ResolvedBot
  /** Run protocol verbs as the bot, with `task` as its current task when given; protocol errors become verb errors. */
  readonly as: <A, E extends BoardError | { readonly _tag: string }>(
    effect: Effect.Effect<A, E, Protocol>,
    task?: TaskId,
  ) => Effect.Effect<A, VerbError>
  /** The task this call is on, for its log line. */
  readonly note: (task: string) => Effect.Effect<void>
  /** Where skills are found. */
  readonly skills: SkillLibrary
  /** The skill this call fetched, for its log line. */
  readonly noteSkill: (skill: string) => Effect.Effect<void>
  /** The routes and pipeline order `plan_show` and `plan_approve` plan with; none: both are refused. */
  readonly planRoutes?: PlanRoutes | undefined
}>()("@agent-board/gateway/Session") {}

// ---------------------------------------------------------------------------------------------
// Input schemas: every field a bot sends is capped, so both front ends enforce the same limits.

/** The most text one post holds: VB's limit on one message. */
export const MESSAGE_LIMIT = 10_000

/** No control characters but tab and newline: what a bot posts is plain text. */
const plain = Schema.makeFilter((s: string) =>
  // deno-lint-ignore no-control-regex
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s) || "must be plain text: no control characters but tab and newline"
)

/** Text a bot posts: 1 to `MESSAGE_LIMIT` characters of plain text. */
export const Text = Schema.String.check(
  Schema.isMinLength(1, { message: "must not be empty" }),
  Schema.isMaxLength(MESSAGE_LIMIT, { message: `must be at most ${MESSAGE_LIMIT} characters` }),
  plain,
)

/** A task's id: a short run of letters, digits, - and _. */
export const TaskIdIn = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/, { message: "must be a task id" }),
).pipe(Schema.decodeTo(TaskIdSchema))

/** A project name, as bot tokens carry them. */
const ProjectIn = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/, { message: "must be a project name" }))

/** A response or message id an answer names. */
const IdIn = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.:-]{1,128}$/, { message: "must be an id" }))

/** What a verb that only acts gives back. */
export const Ok = Schema.Struct({ ok: Schema.Literal(true) })
const ok = { ok: true } as const

// ---------------------------------------------------------------------------------------------
// The verb table's shape.

/** One verb, described once. */
export interface VerbSpec<Name extends string, P extends Schema.Top, S extends Schema.Top> {
  readonly name: Name
  /** For API docs and the MCP tool description: what it does, when a bot calls it, what comes next. */
  readonly description: string
  /** Its input: a struct of capped fields. */
  readonly payload: P
  readonly success: S
  /** Posts to the board: counted against the tighter posting rate limit too. */
  readonly posting: boolean
  /**
   * Which tokens may call it: `bots` (a lead's or a contributor's; the default), `owner` (only an
   * owner token), or `any`.
   */
  readonly who?: "bots" | "owner" | "any"
  readonly handler: (input: P["Type"]) => Effect.Effect<S["Type"], VerbError, Session>
}

const verb = <const Name extends string, P extends Schema.Top, S extends Schema.Top>(spec: VerbSpec<Name, P, S>) => spec

// ---------------------------------------------------------------------------------------------
// The checks every verb shares.

const refuse = (reason: string, message: string) => Effect.fail(new Refused({ reason, message }))

/** The channels the bot's token reaches: its project's two (one for a contributor). Never main. */
export const inScope = (bot: ResolvedBot, channel: string): boolean => {
  const { role, project } = bot.caller
  if (channel === mainChannel) return false
  if (Option.isNone(project)) return false
  const mine = role === "lead" ? [projectChannel(project.value), workChannel(project.value)] : [workChannel(project.value)]
  return mine.includes(channel)
}

export const scopeWords = (bot: ResolvedBot) =>
  Option.match(bot.caller.project, { onNone: () => "no project", onSome: (p) => `project ${p}` })

/** The task, when it is in the bot's reach; refused otherwise, as if it were elsewhere. */
const visible = (id: TaskId) =>
  Effect.gen(function*() {
    const session = yield* Session
    yield* session.note(id)
    const outside = refuse("OutOfScope", `#${id} is not a task in ${scopeWords(session.bot)}, which this token works in`)
    // A task the gateway's board token can't see (main) is as missing as one that isn't there.
    const task: BoardTask = yield* session.as(Board.use((b) => b.task(id))).pipe(
      Effect.catchIf((e) => e._tag === "Refused" && e.reason === "OutOfScope", () => outside),
    )
    if (!inScope(session.bot, task.channel)) return yield* outside
    return task
  })

/** The task, when the bot holds its claim (it took it with `claim`); refused otherwise. */
const held = (id: TaskId) =>
  Effect.gen(function*() {
    const session = yield* Session
    yield* visible(id)
    const claim = yield* session.as(heldBy(id, session.bot.tokenId))
    if (Option.isNone(claim)) {
      return yield* refuse("NotHeld", `this token doesn't hold #${id}: take a task with claim first (a claim lapses unless renewed)`)
    }
    return claim.value
  })

/** Run `effect` as the bot on the task it holds. */
const onHeld = <A, E extends BoardError | { readonly _tag: string }>(id: TaskId, effect: Effect.Effect<A, E, Protocol>) =>
  Effect.gen(function*() {
    yield* held(id)
    return yield* (yield* Session).as(effect, id)
  })

/** Run `effect` as the bot, with no current task. */
const asBot = <A, E extends BoardError | { readonly _tag: string }>(effect: Effect.Effect<A, E, Protocol>) =>
  Effect.gen(function*() {
    return yield* (yield* Session).as(effect)
  })

/** The project a project-bound verb works in: the token's; naming another is refused. */
const projectFor = (named: string | undefined, verbName: string) =>
  Effect.gen(function*() {
    const { bot } = yield* Session
    const own = bot.caller.project
    if (Option.isNone(own)) return yield* refuse("NotAllowed", `${verbName}: this token has no project`)
    if (named !== undefined && named !== own.value) {
      return yield* refuse("OutOfScope", `${verbName}: this token works in project ${own.value}, not ${named}`)
    }
    return own.value
  })

const flatten = (trees: ReadonlyArray<TaskTree>): ReadonlyArray<Task> =>
  trees.flatMap((t) => [t.task, ...flatten(t.children)])

// ---------------------------------------------------------------------------------------------
// The verbs.

const inbox = verb({
  name: "inbox",
  description: "The open tasks addressed to this token's role in its project, oldest first. Start here: it only reads. To work on one, call claim.",
  payload: Schema.Struct({}),
  success: Schema.Array(Task),
  posting: false,
  handler: () =>
    Effect.gen(function*() {
      const { bot } = yield* Session
      const tasks = yield* asBot(ReadService.use((r) => r.inbox()))
      return tasks.filter((t) => inScope(bot, t.channel))
    }),
})

const thread = verb({
  name: "thread",
  description: "One task in this token's project and its thread, oldest first: its brief, then what was said since. Read a task you claimed before working on it.",
  payload: Schema.Struct({ task: TaskIdIn }),
  success: Thread,
  posting: false,
  handler: ({ task }) => visible(task).pipe(Effect.andThen(asBot(ReadService.use((r) => r.thread(task))))),
})

const tree = verb({
  name: "tree",
  description: "Every task in this token's project, oldest first; each names its parent.",
  payload: Schema.Struct({ project: Schema.optionalKey(ProjectIn) }),
  success: Schema.Array(Task),
  posting: false,
  handler: ({ project }) =>
    Effect.gen(function*() {
      const p = yield* projectFor(project, "tree")
      return flatten(yield* asBot(ReadService.use((r) => r.tree(p))))
    }),
})

const claim = verb({
  name: "claim",
  description:
    "Take the oldest ready task addressed to this token's role in its project, held for this token; task is null when nothing is ready. The board picks the task, as its runner does for a local session: you don't choose one. Then read it with thread, do the work, renew while working (the claim lapses otherwise), and end it with exactly one of done, fail or ask.",
  payload: Schema.Struct({}),
  success: Schema.Struct({ task: Schema.NullOr(Task) }),
  posting: false,
  handler: () =>
    Effect.gen(function*() {
      const session = yield* Session
      const { bot } = session
      // Tasks addressed to the role that are out of the token's reach (main, for the orchestrator) are never claimed.
      const ready = yield* asBot(ReadService.use((r) => r.inbox()))
      const exclude = ready.filter((t) => !inScope(bot, t.channel)).map((t) => t.id)
      const projects = Option.match(bot.caller.project, { onNone: () => undefined, onSome: (p) => [p] })
      const won = yield* asBot(ClaimsService.use((c) => c.next([bot.caller.role], { ...(projects ? { projects } : {}), exclude })))
      if (Option.isNone(won)) return { task: null }
      yield* session.note(won.value.task.id)
      yield* asBot(recordHolder(won.value, bot.tokenId))
      return { task: won.value.task }
    }),
})

const renew = verb({
  name: "renew",
  description: "Keep holding a task this token claimed; call it well inside the claim's lease.",
  payload: Schema.Struct({ task: TaskIdIn }),
  success: Ok,
  posting: false,
  handler: ({ task }) =>
    Effect.gen(function*() {
      const c = yield* held(task)
      yield* asBot(ClaimsService.use((claims) => claims.renew(c)))
      return ok
    }),
})

const done = verb({
  name: "done",
  description: "Close a task this token holds (claimed with claim) with its result: what was done, where (branch, pull request), how to check it. Ends the task; call claim for the next.",
  payload: Schema.Struct({ task: TaskIdIn, result: Text }),
  success: Ok,
  posting: true,
  handler: ({ task, result }) => onHeld(task, TalkService.use((t) => t.done(result))).pipe(Effect.as(ok)),
})

const fail = verb({
  name: "fail",
  description: "Close a task this token holds as failed, with the reason and what would unblock it; the role above hears of it. Use it when the task can't be done, not for a question: that is ask.",
  payload: Schema.Struct({ task: TaskIdIn, reason: Text }),
  success: Ok,
  posting: true,
  handler: ({ task, reason }) => onHeld(task, TalkService.use((t) => t.fail(reason))).pipe(Effect.as(ok)),
})

const ask = verb({
  name: "ask",
  description:
    "Ask the role above about a task this token holds, with your recommendation, rather than guess; the task waits (and its claim ends) until answered, then claim gives it back with the answer in its thread. ownerCall: only the owner can decide it (a lead's question). approval: the plan phase asks the owner to approve the project's saved PRD (an owner call); the owner answers with plan_approve. default: the answer to take if nobody answers in time; a question waiting on the owner gets it 2 hours after asking inside the owner's working day, else at the next workday start (not with approval).",
  payload: Schema.Struct({
    task: TaskIdIn,
    question: Text,
    ownerCall: Schema.optionalKey(Schema.Boolean),
    approval: Schema.optionalKey(Schema.Boolean),
    default: Schema.optionalKey(Text),
  }),
  success: TaskRef,
  posting: true,
  handler: ({ task, question, ownerCall, approval, default: byDefault }) =>
    Effect.gen(function*() {
      // An approval ask is an owner call, as `agent-board ask --approval` makes it.
      const options = {
        ...(ownerCall || approval ? { ownerCall: true } : {}),
        ...(approval ? { approval: true } : {}),
        ...(byDefault === undefined ? {} : { default: byDefault }),
      }
      return yield* onHeld(task, TalkService.use((t) => t.ask(question, options)))
    }),
})

const wait = verb({
  name: "wait",
  description: "Park a task this token holds until every open task assigned from it completes; its claim ends.",
  payload: Schema.Struct({ task: TaskIdIn }),
  success: Ok,
  posting: false,
  handler: ({ task }) => onHeld(task, TalkService.use((t) => t.wait())).pipe(Effect.as(ok)),
})

const assign = verb({
  name: "assign",
  description:
    "From a task this token holds, assign work one level down (a lead: implementer, reviewer or researcher) in its project; after: tasks it runs after.",
  payload: Schema.Struct({
    task: TaskIdIn,
    to: Role,
    brief: Text,
    after: Schema.optionalKey(Schema.Array(TaskIdIn).check(Schema.isMaxLength(20, { message: "at most 20 tasks" }))),
    project: Schema.optionalKey(ProjectIn),
  }),
  success: TaskRef,
  posting: true,
  handler: ({ task, to, brief, after, project }) =>
    Effect.gen(function*() {
      const p = yield* projectFor(project, "assign")
      for (const a of after ?? []) yield* visible(a)
      return yield* onHeld(
        task,
        TalkService.use((t) => t.assign({ to, brief, project: p, ...(after === undefined ? {} : { after }) })),
      )
    }),
})

const answer = verb({
  name: "answer",
  description:
    "Answer a question asked of this token's role in its project; the asker's task goes on. response: on an owner-call question, the message id of the owner's reply it passes on.",
  payload: Schema.Struct({ ask: TaskIdIn, text: Text, response: Schema.optionalKey(IdIn) }),
  success: Ok,
  posting: true,
  handler: ({ ask: id, text, response }) =>
    Effect.gen(function*() {
      const session = yield* Session
      const task = yield* visible(id)
      // A question someone has claimed is theirs to answer: a runner's session, or another bot.
      if (task.state === "claimed" && !Option.contains(holderOf(task), session.bot.tokenId)) {
        return yield* refuse("NotHeld", `#${id} is claimed by someone else, who answers it`)
      }
      yield* asBot(TalkService.use((t) => t.answer(id, text, response)))
      return ok
    }),
})

const cancel = verb({
  name: "cancel",
  description: "Cancel a task this token's role assigned in its project, with the reason.",
  payload: Schema.Struct({ task: TaskIdIn, reason: Text }),
  success: Ok,
  posting: true,
  handler: ({ task, reason }) => visible(task).pipe(Effect.andThen(asBot(TalkService.use((t) => t.cancel(task, reason)))), Effect.as(ok)),
})

/** Whether `role` sits above `of` in the chain: its parent, or its parent's, up to the owner. */
export const isAbove = (role: Role, of: Role): boolean => {
  for (let up = parentOf(of); Option.isSome(up); up = parentOf(up.value)) {
    if (up.value === role) return true
  }
  return false
}

const remember = verb({
  name: "remember",
  description:
    "A note for later sessions in this token's project, aimed at one role: this token's own role unless `role` names one below it, never a role above. Answers where it went: the project and the role.",
  payload: Schema.Struct({ text: Text, role: Schema.optionalKey(Role), project: Schema.optionalKey(ProjectIn) }),
  success: Schema.Struct({ ok: Schema.Literal(true), project: Schema.String, role: Role }),
  posting: true,
  handler: ({ text, role, project: named }) =>
    Effect.gen(function*() {
      const { bot } = yield* Session
      const project = bot.caller.project
      // Notes go into later sessions' prompts: a bot's text never becomes instructions for a role above it, nor org-wide.
      if (Option.isNone(project)) {
        return yield* refuse("OutOfScope", "remember: a bot's notes are for its own project; this token has none, and org-wide notes are the owner's")
      }
      yield* projectFor(named, "remember")
      if (role !== undefined && isAbove(role, bot.caller.role)) {
        return yield* refuse("NotAllowed", `remember: a ${bot.caller.role}'s note can't be aimed at the ${role}, a role above it`)
      }
      // No role: the bot's own, never "every role", which would reach the lead and the orchestrator too.
      const aimed = role ?? bot.caller.role
      yield* asBot(Entries.use((e) => e.remember({ project: project.value }, text, aimed)))
      return { ok: true as const, project: project.value, role: aimed }
    }),
})

/** One context entry and the scope it came from, as `context show --json` prints it. */
export const ContextEntry = Schema.Union([
  Schema.Struct({ ...Setting.fields, from: Scope }),
  Schema.Struct({ ...Note.fields, from: Scope }),
  Schema.Struct({ ...RoleDescription.fields, from: Scope }),
  Schema.Struct({ ...Doc.fields, from: Scope }),
])

const context = verb({
  name: "context",
  description:
    "The settings and notes in this token's project's context, as later sessions there get them. Only reads; add a note with remember.",
  payload: Schema.Struct({ project: Schema.optionalKey(ProjectIn) }),
  success: Schema.Array(ContextEntry),
  posting: false,
  handler: ({ project }) =>
    Effect.gen(function*() {
      const p = yield* projectFor(project, "context")
      return yield* asBot(Entries.use((e) => e.show({ project: p })))
    }),
})

// ---------------------------------------------------------------------------------------------
// Board documents: the project's PRD and the org rules doc. Every write names the version it read.

/** A version a bot read: 0 before the first write. */
const VersionIn = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0, { message: "must be a version: 0 or more" }))

/** Why a document changes, as running tasks are told: one line of plain text. */
const Reason = Schema.String.check(
  Schema.isMinLength(1, { message: "must not be empty" }),
  Schema.isMaxLength(300, { message: "must be at most 300 characters" }),
  plain,
)

/** A section's name: a few words. */
const SectionIn = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9 _-]{0,39}$/, { message: "must be a section name, like Log or Decisions" }))

/** A document as `prd_show` and `rules_show` give it. */
export const DocShown = Schema.Struct({
  /** The PRD's project; absent for the rules doc. */
  project: Schema.optionalKey(Schema.String),
  /** The request whose own PRD it is; absent for the project's PRD and the rules doc. */
  request: Schema.optionalKey(Schema.String),
  doc: DocKey,
  version: Schema.Number,
  text: Schema.String,
  at: Schema.NullOr(Schema.String),
  by: Schema.NullOr(Schema.String),
})

/** What a document write did: the version replaced, the new one, the running tasks told. */
export const DocChanged = Schema.Struct({
  /** The PRD's project; absent for the rules doc. */
  project: Schema.optionalKey(Schema.String),
  /** The request whose own PRD it is; absent for the project's PRD and the rules doc. */
  request: Schema.optionalKey(Schema.String),
  doc: DocKey,
  from: Schema.Number,
  version: Schema.Number,
  notified: Schema.Array(Schema.String),
})

const projectOf = (scope: ScopeType) =>
  scope === "org" ? {} : { project: scope.project, ...(scope.request === undefined ? {} : { request: scope.request as string }) }

/** A project's PRD scope, or one request's in it. */
const prdScope = (project: string, request: TaskId | undefined): ScopeType =>
  request === undefined ? { project } : { project, request }

const shown = (scope: ScopeType) => (d: DocVersion): typeof DocShown.Type => ({
  ...projectOf(scope),
  doc: d.key,
  version: d.version,
  text: d.text,
  at: Option.match(d.at, { onNone: () => null, onSome: DateTime.formatIso }),
  by: Option.getOrNull(d.by),
})

const changed = (scope: ScopeType) => (w: DocWritten): typeof DocChanged.Type => ({
  ...projectOf(scope),
  doc: w.key,
  from: w.from,
  version: w.to,
  notified: [...w.notified],
})

/** A stale write is a conflict the bot fixes by re-reading. */
const staleIsConflict = <A, E>(effect: Effect.Effect<A, E | StaleVersion, Protocol>) =>
  effect.pipe(
    Effect.catchIf(
      (e): e is StaleVersion => (e as { readonly _tag?: string })._tag === "StaleVersion",
      (e) => Effect.fail(new Conflict({ code: "stale_version", message: e.reason })),
    ),
  )

const docRead = (scope: ScopeType) => asBot(Entries.use((e) => e.doc(scope))).pipe(Effect.map(shown(scope)))

const prd_show = verb({
  name: "prd_show",
  description:
    "A project's PRD: its text and version (0 when there is none yet). A bot reads its own project's (project may be left out): the PRD is the project's only memory, so read it before working and pass its version to prd_update or prd_append. An owner token names any project, to review the whole PRD (Acceptance, Scope, Verify plan, Design) before plan_approve. request: a request's task id, for that request's own PRD in the project instead of the project's.",
  payload: Schema.Struct({ project: Schema.optionalKey(ProjectIn), request: Schema.optionalKey(TaskIdIn) }),
  success: DocShown,
  posting: false,
  who: "any",
  handler: ({ project, request }) =>
    Effect.gen(function*() {
      const { bot } = yield* Session
      if (bot.caller.role === "owner") {
        if (project === undefined) return yield* refuse("NotAllowed", "prd_show: an owner token names the project (plan_list lists the ones waiting on you)")
        return yield* docRead(prdScope(project, request))
      }
      const p = yield* projectFor(project, "prd_show")
      return yield* docRead(prdScope(p, request))
    }),
})

const prd_update = verb({
  name: "prd_update",
  description:
    "Replace this token's project's PRD with text, on the version you read with prd_show; if someone wrote since, it is refused (Conflict, stale_version): read it again and retry. Running tasks in the project are told \"PRD v3 → v4: <reason>\". request: a request's task id, to write that request's own PRD instead of the project's.",
  payload: Schema.Struct({ project: Schema.optionalKey(ProjectIn), request: Schema.optionalKey(TaskIdIn), text: Text, version: VersionIn, reason: Reason }),
  success: DocChanged,
  posting: true,
  handler: ({ project, request, text, version, reason }) =>
    Effect.gen(function*() {
      const scope = prdScope(yield* projectFor(project, "prd_update"), request)
      return changed(scope)(yield* asBot(staleIsConflict(Entries.use((e) => e.docUpdate(scope, text, version, reason)))))
    }),
})

const prd_append = verb({
  name: "prd_append",
  description:
    "Add text at the end of one section of this token's project's PRD (Log, Decisions, Research notes, …; made if missing), on the version you read with prd_show; a stale version is refused as for prd_update. request: as for prd_update.",
  payload: Schema.Struct({ project: Schema.optionalKey(ProjectIn), request: Schema.optionalKey(TaskIdIn), section: SectionIn, text: Text, version: VersionIn }),
  success: DocChanged,
  posting: true,
  handler: ({ project, request, section, text, version }) =>
    Effect.gen(function*() {
      const scope = prdScope(yield* projectFor(project, "prd_append"), request)
      return changed(scope)(yield* asBot(staleIsConflict(Entries.use((e) => e.docAppend(scope, section, text, version)))))
    }),
})

const rules_show = verb({
  name: "rules_show",
  description: "The org rules doc: the standing rules every agent works by, with its version (0 when there is none yet).",
  payload: Schema.Struct({}),
  success: DocShown,
  posting: false,
  who: "any",
  handler: () => docRead("org"),
})

const rules_update = verb({
  name: "rules_update",
  description:
    "The owner's: replace the org rules doc with text, on the version you read with rules_show; a stale version is refused (Conflict, stale_version). Only an owner token may; running tasks in every project are told.",
  payload: Schema.Struct({ text: Text, version: VersionIn, reason: Reason }),
  success: DocChanged,
  posting: true,
  who: "owner",
  handler: ({ text, version, reason }) =>
    asBot(staleIsConflict(Entries.use((e) => e.docUpdate("org", text, version, reason)))).pipe(Effect.map(changed("org"))),
})

// ---------------------------------------------------------------------------------------------
// The owner's request, and skills.

const request = verb({
  name: "request",
  description:
    "The owner's: file a request, as `agent-board request` does: a new thread in main from the owner, which Jev classifies and the orchestrator takes up. Only an owner token may; answers the thread's id.",
  payload: Schema.Struct({ text: Text }),
  success: TaskRef,
  posting: true,
  who: "owner",
  handler: ({ text }) =>
    Effect.gen(function*() {
      const session = yield* Session
      const ref = yield* asBot(TalkService.use((t) => t.request(text)))
      yield* session.note(ref.id)
      return ref
    }),
})

// ---------------------------------------------------------------------------------------------
// The one human gate: the plan summary and the owner's approval (docs/design/phases.md).

/** A plan summary as `plan_show` gives it (and `plan show --json` prints): the text, then each part. */
export const PlanShown = Schema.Struct({
  project: Schema.String,
  /** The request whose own PRD the plan is; absent for the project's PRD. */
  request: Schema.optionalKey(Schema.String),
  version: Schema.Number,
  goal: Schema.NullOr(Schema.String),
  decisions: Schema.Array(Schema.Struct({ text: Schema.String, default: Schema.optionalKey(Schema.String), blocking: Schema.Boolean })),
  phases: Schema.Array(Schema.String),
  swarm: Schema.Array(Schema.Struct({
    task: Schema.String,
    what: Schema.String,
    files: Schema.Array(Schema.String),
    after: Schema.Array(Schema.String),
    area: Schema.optionalKey(Schema.String),
    agents: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  })),
  problems: Schema.Array(Schema.String),
  /** The PRD's `Gate:` line: `none`, the reserved actions it names, `missing`, or what it says. */
  gate: Schema.String,
  /** A missing or unknown Gate: what keeps plan_start from starting it (plan_approve does not read it). */
  gateProblems: Schema.Array(Schema.String),
  /** The plan summary as `plan show` prints it. */
  text: Schema.String,
})

/** A plan summary in `PlanShown`'s shape. */
export const planShown = (r: PlanSummary): typeof PlanShown.Type => ({
  project: r.project,
  ...(r.request === undefined ? {} : { request: r.request as string }),
  version: r.version,
  goal: r.goal ?? null,
  decisions: r.decisions.map((d) => ({ text: d.text, ...(d.default === undefined ? {} : { default: d.default }), blocking: d.blocking })),
  phases: [...r.phases],
  swarm: r.swarm.map(({ row, agents }) => ({
    task: row.id,
    what: row.what,
    files: [...row.files],
    after: [...row.after],
    ...(row.area === undefined ? {} : { area: row.area }),
    agents: Object.fromEntries(Object.entries(agents).map(([phase, agent]) => [phase, agent ?? null])),
  })),
  problems: [...r.problems],
  gate: gateText(r.gate),
  gateProblems: [...r.gateProblems],
  text: planText(r),
})

/** What `plan_approve` did, as `plan approve --json` prints it. */
export const ApprovedShown = Schema.Struct({
  project: Schema.String,
  /** The request whose own PRD was approved; absent for the project's PRD. */
  request: Schema.optionalKey(Schema.String),
  version: Schema.Number,
  tasks: Schema.Array(Schema.Struct({ row: Schema.String, id: Schema.String, agent: Schema.NullOr(Schema.String) })),
  answered: Schema.Array(Schema.String),
})

/** The plan the gateway was given, or a refusal saying it has none. */
const planned = Effect.gen(function*() {
  const { planRoutes } = yield* Session
  if (planRoutes === undefined) {
    return yield* refuse("NotAllowed", "this gateway has no plan routes ([routes] and [pipeline] in config.toml); serve it with agent-board gateway serve")
  }
  return planRoutes
})

/** A row and its agent, as `approve --agent T2=grok-cloud` names them. */
const OverrideIn = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{1,32}=[A-Za-z0-9_.-]{1,64}$/, { message: "must be <row>=<agent>, like T2=grok-cloud" }),
)

const plan_show = verb({
  name: "plan_show",
  description:
    "The owner's: a project's plan summary, made by the board from its PRD: the goal, open decisions with defaults, and who builds, verifies and reviews each task. Read it before plan_approve; prd_show has the whole PRD. request: a request's task id, for that request's own plan in the project. Only an owner token may.",
  payload: Schema.Struct({ project: ProjectIn, request: Schema.optionalKey(TaskIdIn) }),
  success: PlanShown,
  posting: false,
  who: "owner",
  handler: ({ project, request }) =>
    Effect.gen(function*() {
      const plan = yield* planned
      return planShown(yield* asBot(ApprovalService.use((a) => a.summary(project, plan, request))))
    }),
})

/** One project whose PRD waits for the owner's approval, as `plan_list` gives it. */
export const PlanWaiting = Schema.Struct({
  project: Schema.String,
  ask: Schema.String,
  thread: Schema.String,
  /** The request whose own PRD waits; absent for the project's PRD. */
  request: Schema.optionalKey(Schema.String),
})

const plan_list = verb({
  name: "plan_list",
  description:
    "The owner's: the projects whose PRD waits for your approval, oldest first (empty when none): each project, the plan task that asked (ask), its thread in main, and request when the ask is about that request's own PRD. Call it to learn a plan is ready; then prd_show and plan_show for the project (with request, when given), and plan_approve once the owner says so. Only an owner token may.",
  payload: Schema.Struct({}),
  success: Schema.Array(PlanWaiting),
  posting: false,
  who: "owner",
  handler: () =>
    asBot(ApprovalService.use((a) => a.pending())).pipe(
      Effect.map((all) =>
        all.map((p) => ({ project: p.project, ask: p.ask, thread: p.thread, ...(p.request === undefined ? {} : { request: p.request }) }))
      ),
    ),
})

const plan_approve = verb({
  name: "plan_approve",
  description:
    "The owner's: approve a project's plan, as `agent-board plan approve` does. The board labels it approved and starts one build task per row of its Tasks (each then verified and reviewed). agents: change a row's agent first, as <row>=<agent> (T2=grok-cloud), which writes a new PRD version. request: a request's task id, to approve that request's own PRD (approved once per request in each project, whatever else is approved). Only an owner token may; refused when the PRD has problems (see plan_show) or is approved already.",
  payload: Schema.Struct({
    project: ProjectIn,
    request: Schema.optionalKey(TaskIdIn),
    agents: Schema.optionalKey(Schema.Array(OverrideIn).check(Schema.isMaxLength(50, { message: "at most 50 overrides" }))),
  }),
  success: ApprovedShown,
  posting: true,
  who: "owner",
  handler: ({ project, request, agents }) =>
    Effect.gen(function*() {
      const plan = yield* planned
      const overrides = (agents ?? []).map((a) => {
        const [row, agent] = a.split("=") as [string, string]
        return { row, agent }
      })
      const done = yield* asBot(staleIsConflict(ApprovalService.use((a) => a.approve(project, plan, overrides, request))))
      return {
        project: done.project,
        ...(done.request === undefined ? {} : { request: done.request as string }),
        version: done.version,
        tasks: done.tasks.map((t) => ({ row: t.row, id: t.id, agent: t.agent ?? null })),
        answered: [...done.answered],
      }
    }),
})

/** What `plan_start` did, as `plan start --json` prints it. */
export const StartedShown = Schema.Struct({
  project: Schema.String,
  /** The request whose own PRD was started; absent for the project's PRD. */
  request: Schema.optionalKey(Schema.String),
  version: Schema.Number,
  tasks: Schema.Array(Schema.Struct({ row: Schema.String, id: Schema.String, agent: Schema.NullOr(Schema.String) })),
  /** The owner's notice in the request's thread in main. */
  notice: Schema.String,
})

const plan_start = verb({
  name: "plan_start",
  description:
    "The orchestrator's (the plan's) or the owner's: start a PRD's build without the owner's approval, as `agent-board plan start` does. Only when the PRD's `Gate:` line is `none`: the board makes one build task per Tasks row as plan_approve does (each then verified and reviewed), labelled ab.started-by, and tells the owner in the request's thread in main how to stop them (agent-board cancel <task>). It does not approve the PRD. A Gate naming deploy, secrets, spending, delete-remote or prod-write, or a missing or unknown Gate, is refused: ask the owner with approval instead (the owner answers with plan_approve). Refused too for a lead or contributor, and once approved. request: a request's task id, for that request's own PRD; without it, the project's PRD, whose notice goes to the thread the calling task serves.",
  payload: Schema.Struct({ project: ProjectIn, request: Schema.optionalKey(TaskIdIn) }),
  success: StartedShown,
  posting: true,
  who: "any",
  handler: ({ project, request }) =>
    Effect.gen(function*() {
      const plan = yield* planned
      const done = yield* asBot(ApprovalService.use((a) => a.start(project, plan, request)))
      return {
        project: done.project,
        ...(done.request === undefined ? {} : { request: done.request as string }),
        version: done.version,
        tasks: done.tasks.map((t) => ({ row: t.row, id: t.id, agent: t.agent ?? null })),
        notice: done.notice as string,
      }
    }),
})

/** A skill's name: its folder's. */
const SkillNameIn = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, { message: "must be a skill name" }))

/** A skill as `get_skill` gives it. */
export const SkillShown = Schema.Struct({ name: Schema.String, description: Schema.String, text: Schema.String })

const get_skill = verb({
  name: "get_skill",
  description:
    "A skill's full text (its SKILL.md), by the name your prompt's skills list gives: the phase's skills, then your project's repo's. Read it when its case comes up and follow it. task: the task you fetch it for, logged with the skill.",
  payload: Schema.Struct({ name: SkillNameIn, task: Schema.optionalKey(TaskIdIn) }),
  success: SkillShown,
  posting: false,
  who: "any",
  handler: ({ name, task }) =>
    Effect.gen(function*() {
      const session = yield* Session
      yield* session.noteSkill(name)
      if (task !== undefined) {
        // A bot's task must be in its reach; an owner token's is only noted.
        if (session.bot.caller.role === "owner") yield* session.note(task)
        else yield* visible(task)
      }
      const project = Option.getOrUndefined(session.bot.caller.project)
      const found = session.skills.find(name, project)
      if (found === undefined) {
        const there = session.skills.names(project)
        return yield* refuse(
          "NotFound",
          `no skill ${name}${there.length === 0 ? "; there are none" : `; there are: ${there.join(", ")}`}`,
        )
      }
      return { name: found.name, description: found.description, text: found.text }
    }),
})

/**
 * The verb table: every verb a token may call, by name, each with who may (`who`). Not here, on
 * purpose: relay, triage, questions, settings and role edits (the orchestrator's in main), and
 * anything else that reads main. `request` is there for an owner token only.
 */
export const verbs = {
  inbox,
  thread,
  tree,
  claim,
  renew,
  done,
  fail,
  ask,
  wait,
  assign,
  answer,
  cancel,
  remember,
  context,
  prd_show,
  prd_update,
  prd_append,
  rules_show,
  rules_update,
  request,
  plan_list,
  plan_show,
  plan_approve,
  plan_start,
  get_skill,
} as const

export type Verbs = typeof verbs
export type VerbName = keyof Verbs

/** The verbs as a list, in table order. */
export const verbList: ReadonlyArray<Verbs[VerbName]> = Object.values(verbs)
