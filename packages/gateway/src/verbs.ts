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
 */
import { Context, Effect, Option, Schema } from "effect"
import {
  Board,
  type BoardError,
  type BoardTask,
  type Caller,
  type Claims,
  Claims as ClaimsService,
  Entries,
  heldBy,
  holderOf,
  mainChannel,
  Note,
  parentOf,
  projectChannel,
  type Read,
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
import { Refused, type VerbError } from "./errors.ts"

/** The protocol's services, as the bot, over the gateway's own board token. */
export type Protocol = Talk | Read | Entries | Claims | Board | Caller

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
    "Ask the role above about a task this token holds, with your recommendation, rather than guess; the task waits (and its claim ends) until answered, then claim gives it back with the answer in its thread. ownerCall: only the owner can decide it (a lead's question).",
  payload: Schema.Struct({ task: TaskIdIn, question: Text, ownerCall: Schema.optionalKey(Schema.Boolean) }),
  success: TaskRef,
  posting: true,
  handler: ({ task, question, ownerCall }) =>
    Effect.gen(function*() {
      return yield* onHeld(task, TalkService.use((t) => t.ask(question, ownerCall === undefined ? {} : { ownerCall })))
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

/**
 * The verb table: every verb a bot may call, by name. Not here, on purpose: request, relay, triage,
 * questions, settings and role edits (the owner's and orchestrator's in main), and anything else
 * that touches main.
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
} as const

export type Verbs = typeof verbs
export type VerbName = keyof Verbs

/** The verbs as a list, in table order. */
export const verbList: ReadonlyArray<Verbs[VerbName]> = Object.values(verbs)
