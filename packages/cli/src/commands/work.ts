/** Work & read commands: inbox, thread, tasks, report, request, claim, renew, release, done, fail, ask, answer, cancel, remember. */
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import {
  answer as doAnswer,
  ask as doAsk,
  cancel as doCancel,
  claim as doClaim,
  done as doDone,
  fail as doFail,
  inbox as readInbox,
  projectReport,
  projectTasks,
  readThread,
  release as doRelease,
  remember as doRemember,
  renew as doRenew,
  request as doRequest,
  TaskId,
} from "@agent-board/protocol"
import { directLayer, loadCaller, loadConnection } from "../config.ts"
import { Refused, refused, Usage } from "../errors.ts"
import { fileFlag, formatReport, formatThread, jsonFlag, printJson, projectFlag, resolveText, taskFlag, taskLine, textArg } from "../io.ts"
import { runVerb } from "../remote.ts"

const resolveTaskId = Effect.fnUntraced(function*(flag: Option.Option<string>): Effect.fn.Return<TaskId, Usage | Refused> {
  if (Option.isSome(flag)) return TaskId.make(flag.value)
  const caller = yield* loadCaller()
  if (caller.task) return caller.task
  return yield* new Usage({ message: "missing task ID: pass --task <id> or set AGENT_BOARD_TASK" })
})

const resolveOptionalProject = Effect.fnUntraced(function*(arg: Option.Option<string>, flag: Option.Option<string>): Effect.fn.Return<string | undefined, Refused> {
  const explicit = Option.getOrUndefined(arg) ?? Option.getOrUndefined(flag)
  if (explicit) return explicit
  return (yield* loadCaller()).project
})

const resolveProject = Effect.fnUntraced(function*(arg: Option.Option<string>, flag: Option.Option<string>): Effect.fn.Return<string, Usage | Refused> {
  const project = yield* resolveOptionalProject(arg, flag)
  if (!project) return yield* new Usage({ message: "missing project name (pass <project> or --project)" })
  return project
})

const phaseFilterFlag = Flag.String("phase").pipe(Flag.withDescription("Filter by SDLC phase (e.g. build, verify, review)"), Flag.optional)
const agentFilterFlag = Flag.String("agent").pipe(Flag.withDescription("Filter by routed agent name"), Flag.optional)

export const inboxCmd = Command.make(
  "inbox",
  { project: projectFlag, phase: phaseFilterFlag, agent: agentFilterFlag, json: jsonFlag },
  Effect.fn(function*({ project, phase, agent, json }) {
    const p = Option.getOrUndefined(project)
    const ph = Option.getOrUndefined(phase)
    const ag = Option.getOrUndefined(agent)
    const items = yield* runVerb(
      "inbox",
      { ...(ph ? { phase: ph } : {}), ...(ag ? { agent: ag } : {}) },
      readInbox({ ...(p ? { project: p } : {}), ...(ph ? { phases: [ph] } : {}), ...(ag ? { agents: [ag] } : {}) }),
    )
    if (json) return yield* printJson(items)
    if (items.length === 0) return yield* Console.log("Inbox is empty.")
    for (const t of items) yield* Console.log(taskLine(t))
  }),
).pipe(Command.withDescription("List open tasks for your role (or items needing owner attention)"))

export const threadCmd = Command.make("thread", { id: Argument.String("id"), json: jsonFlag }, Effect.fn(function*({ id, json }) {
  const taskId = TaskId.make(id)
  const th = yield* runVerb("thread", { task: taskId }, readThread(taskId))
  if (json) return yield* printJson(th)
  yield* Console.log(formatThread(th))
})).pipe(Command.withDescription("Read a task and its full message thread"))

export const tasksCmd = Command.make(
  "tasks",
  {
    project: Argument.String("project").pipe(Argument.optional),
    projectOpt: projectFlag,
    all: Flag.Boolean("all").pipe(Flag.withDescription("Include completed/failed/canceled tasks"), Flag.withDefault(false)),
    json: jsonFlag,
  },
  Effect.fn(function*({ project, projectOpt, all, json }) {
    const conn = yield* loadConnection()
    const p = yield* resolveOptionalProject(project, projectOpt)
    if (conn.mode === "direct" && !p) return yield* new Usage({ message: "missing project name (pass <project> or --project)" })
    const items = yield* runVerb("tasks", { ...(p ? { project: p } : {}), ...(all ? { all: true } : {}) }, projectTasks(p!, all ? "all" : "open"))
    if (json) return yield* printJson(items)
    if (items.length === 0) return yield* Console.log("No tasks.")
    for (const t of items) yield* Console.log(taskLine(t))
  }),
).pipe(Command.withDescription("List tasks in a project"), Command.withAlias("tree"))

export const reportCmd = Command.make(
  "report",
  { project: Argument.String("project").pipe(Argument.optional), projectOpt: projectFlag, json: jsonFlag },
  Effect.fn(function*({ project, projectOpt, json }) {
    const p = yield* resolveProject(project, projectOpt)
    const r = yield* runVerb("report", { project: p }, projectReport(p))
    if (json) return yield* printJson(r)
    yield* Console.log(formatReport(r))
  }),
).pipe(Command.withDescription("Show project SDLC status, PRs, and misses"))

export const requestCmd = Command.make(
  "request",
  { text: textArg, file: fileFlag, project: projectFlag, json: jsonFlag },
  Effect.fn(function*({ text, file, project, json }) {
    const body = yield* resolveText(text, file, "request")
    const p = Option.getOrUndefined(project)
    const ref = yield* runVerb("request", { text: body, ...(p ? { project: p } : {}) }, doRequest(body, p))
    if (json) return yield* printJson(ref)
    yield* Console.log(`Filed plan task #${ref.id} in ${ref.channel}`)
  }),
).pipe(Command.withDescription("File a new owner request (creates a ready plan task in main)"))

export const claimCmd = Command.make(
  "claim",
  { project: projectFlag, phase: phaseFilterFlag, agent: agentFilterFlag, json: jsonFlag },
  Effect.fn(function*({ project, phase, agent, json }) {
    const p = Option.getOrUndefined(project)
    const ph = Option.getOrUndefined(phase)
    const ag = Option.getOrUndefined(agent)
    const res = yield* runVerb(
      "claim",
      { ...(ph ? { phase: ph } : {}), ...(ag ? { agent: ag } : {}) },
      doClaim({
        ...(p ? { project: p } : {}),
        ...(ph ? { phases: [ph] } : {}),
        ...(ag ? { agents: [ag] } : {}),
      }).pipe(Effect.map((c) => ({ task: c ? c.task : null }))),
    )
    if (json) return yield* printJson(res)
    if (!res.task) return yield* Console.log("No ready tasks to claim.")
    yield* Console.log(`Claimed ${taskLine(res.task)}`)
  }),
).pipe(Command.withDescription("Claim the oldest ready task for your role"))

export const renewCmd = Command.make("renew", { task: taskFlag, json: jsonFlag }, Effect.fn(function*({ task, json }) {
  const id = yield* resolveTaskId(task)
  yield* runVerb("renew", { task: id }, doRenew(id).pipe(Effect.as({ ok: true as const })))
  if (json) return yield* printJson({ ok: true, task: id })
  yield* Console.log(`Renewed lease on #${id}`)
})).pipe(Command.withDescription("Extend claim lease on a held task"))

export const releaseCmd = Command.make("release", { task: taskFlag, json: jsonFlag }, Effect.fn(function*({ task, json }) {
  const id = yield* resolveTaskId(task)
  const conn = yield* loadConnection()
  if (conn.mode === "remote") return yield* new Refused({ message: "release works in direct mode only (in remote mode, let the lease expire or fail/ask)" })
  const caller = yield* loadCaller()
  yield* doRelease(id).pipe(Effect.provide(directLayer(conn, caller)), Effect.mapError(refused))
  if (json) return yield* printJson({ ok: true, task: id })
  yield* Console.log(`Released #${id}`)
})).pipe(Command.withDescription("Release a claimed task back to ready"))

export const doneCmd = Command.make(
  "done",
  { text: textArg, file: fileFlag, task: taskFlag, json: jsonFlag },
  Effect.fn(function*({ text, file, task, json }) {
    const id = yield* resolveTaskId(task)
    const result = yield* resolveText(text, file, "result")
    yield* runVerb("done", { task: id, result }, doDone(result, id).pipe(Effect.as({ ok: true as const })))
    if (json) return yield* printJson({ ok: true, task: id })
    yield* Console.log(`Completed #${id}`)
  }),
).pipe(Command.withDescription("Complete a held task (auto-chains next SDLC phase)"))

export const failCmd = Command.make(
  "fail",
  { text: textArg, file: fileFlag, task: taskFlag, json: jsonFlag },
  Effect.fn(function*({ text, file, task, json }) {
    const id = yield* resolveTaskId(task)
    const reason = yield* resolveText(text, file, "reason")
    yield* runVerb("fail", { task: id, reason }, doFail(reason, id).pipe(Effect.as({ ok: true as const })))
    if (json) return yield* printJson({ ok: true, task: id })
    yield* Console.log(`Failed #${id}`)
  }),
).pipe(Command.withDescription("Fail a held task (sends verify/review back to build, or escalates to plan)"))

export const askCmd = Command.make(
  "ask",
  {
    text: textArg,
    file: fileFlag,
    task: taskFlag,
    project: projectFlag,
    ownerCall: Flag.Boolean("owner-call").pipe(Flag.withDescription("Escalate directly to owner in main"), Flag.withDefault(false)),
    approval: Flag.Boolean("approval").pipe(Flag.withDescription("Ask owner for plan approval"), Flag.withDefault(false)),
    json: jsonFlag,
  },
  Effect.fn(function*({ text, file, task, project, ownerCall, approval, json }) {
    const id = yield* resolveTaskId(task)
    const question = yield* resolveText(text, file, "question")
    const p = Option.getOrUndefined(project)
    const ref = yield* runVerb(
      "ask",
      { task: id, question, ...(ownerCall ? { ownerCall: true } : {}), ...(approval ? { approval: true } : {}) },
      doAsk(question, { task: id, ownerCall, approval, ...(p ? { project: p } : {}) }),
    )
    if (json) return yield* printJson(ref)
    yield* Console.log(`Asked #${ref.id} in ${ref.channel} (task #${id} blocked)`)
  }),
).pipe(Command.withDescription("Block a task with a question for plan or the owner"))

export const answerCmd = Command.make(
  "answer",
  { id: Argument.String("id"), text: textArg, file: fileFlag, json: jsonFlag },
  Effect.fn(function*({ id, text, file, json }) {
    const askId = TaskId.make(id)
    const body = yield* resolveText(text, file, "answer")
    yield* runVerb("answer", { ask: askId, text: body }, doAnswer(askId, body).pipe(Effect.as({ ok: true as const })))
    if (json) return yield* printJson({ ok: true, ask: askId })
    yield* Console.log(`Answered #${askId}`)
  }),
).pipe(Command.withDescription("Answer a waiting question and unblock its task"))

export const cancelCmd = Command.make(
  "cancel",
  { id: Argument.String("id"), text: textArg, file: fileFlag, json: jsonFlag },
  Effect.fn(function*({ id, text, file, json }) {
    const taskId = TaskId.make(id)
    const reason = yield* resolveText(text, file, "reason")
    yield* runVerb("cancel", { task: taskId, reason }, doCancel(taskId, reason).pipe(Effect.as({ ok: true as const })))
    if (json) return yield* printJson({ ok: true, task: taskId })
    yield* Console.log(`Canceled #${taskId}`)
  }),
).pipe(Command.withDescription("Cancel an open task"))

export const rememberCmd = Command.make(
  "remember",
  { text: textArg, file: fileFlag, project: projectFlag, json: jsonFlag },
  Effect.fn(function*({ text, file, project, json }) {
    const body = yield* resolveText(text, file, "note")
    const p = Option.getOrUndefined(project)
    const changed = yield* runVerb("remember", { text: body, ...(p ? { project: p } : {}) }, doRemember(body, p))
    if (json) return yield* printJson(changed)
    yield* Console.log(`Appended to ${changed.doc} Log (v${changed.from} -> v${changed.version})`)
  }),
).pipe(Command.withDescription("Append a bullet to the project PRD Log (or org rules Log)"))

export const workCommands = [
  inboxCmd,
  threadCmd,
  tasksCmd,
  reportCmd,
  requestCmd,
  claimCmd,
  renewCmd,
  releaseCmd,
  doneCmd,
  failCmd,
  askCmd,
  answerCmd,
  cancelCmd,
  rememberCmd,
] as const
