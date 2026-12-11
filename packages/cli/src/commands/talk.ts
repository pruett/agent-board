/** The talking verbs: request, assign, wait, ask, answer, relay, done, fail, cancel, triage. */
import { Console, Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import {
  decodeIntentJson,
  Intent,
  intentLine,
  meaningsOf,
  type ProtocolError,
  roles,
  Talk,
  TaskId,
  type TaskRef,
} from "@agent-board/protocol"
import { Refused, refused } from "../errors.ts"
import { file, json, printJson, resolveText, taskJson, taskLine, textArg } from "../io.ts"
import { asCaller } from "../who.ts"
import { loadMachineAgents } from "../agentsConfig.ts"
import { logAnswer, newResponseId } from "../answers.ts"
import { callGateway, remoteMode, remoteOr, remoteTask } from "../remote.ts"

const taskId = (name: string, description: string) =>
  Argument.String(name).pipe(Argument.withDescription(description), Argument.withSchema(TaskId))

/** The task a verb acts on, for a standing session; a per-task session's is in AGENT_BOARD_TASK. */
const task = Flag.String("task").pipe(
  Flag.withDescription("The task this acts on (a standing session names it; default AGENT_BOARD_TASK)"),
  Flag.withSchema(TaskId),
  Flag.optional,
)

/** Run a Talk call as the caller, on `on` when given; a protocol refusal becomes a printed reason. */
const talk = <A>(f: (talk: Talk["Service"]) => Effect.Effect<A, ProtocolError>, on: Option.Option<TaskId> = Option.none()) =>
  asCaller(() => Talk.use(f).pipe(Effect.mapError(refused)), { task: on })

/**
 * A verb on the caller's task: through the gateway in remote mode (the task from --task or
 * AGENT_BOARD_TASK, held with claim), else as the caller on the board.
 */
const onTask = <A>(
  verb: string,
  on: Option.Option<TaskId>,
  remote: (r: import("../remote.ts").RemoteConfig, task: TaskId) => Effect.Effect<A, Refused>,
  local: (t: Talk["Service"]) => Effect.Effect<A, ProtocolError>,
) => remoteOr((r) => remoteTask(verb, on).pipe(Effect.flatMap((id) => remote(r, id))), talk(local, on))

const printRef = (verb: string, ref: TaskRef, asJson: boolean) =>
  asJson ? printJson({ id: ref.id, channel: ref.channel }) : Console.log(`${verb} #${ref.id} in ${ref.channel}`)

const printDone = (message: string, asJson: boolean) => (asJson ? printJson({ ok: true }) : Console.log(message))

export const request = Command.make(
  "request",
  { text: textArg("text", "What you want done"), file, json },
  Effect.fn(function*({ text, file, json }) {
    const body = yield* resolveText("request", text, file)
    const ref = yield* talk((t) => t.request(body))
    yield* printRef("request", ref, json)
  }),
).pipe(Command.withDescription("Owner, or the orchestrator for the owner: start a thread in main; the orchestrator reacts 👀 and replies with its task"))

export const assign = Command.make(
  "assign",
  {
    role: Argument.Literals("role", roles).pipe(Argument.withDescription("The role below you to assign to")),
    brief: textArg("brief", "The task: what to do and how to know it is done"),
    after: Flag.String("after").pipe(
      Flag.withDescription("A task that must complete first; repeat for several"),
      Flag.withSchema(TaskId),
      Flag.atLeast(0),
    ),
    project: Flag.String("project").pipe(
      Flag.withDescription("The project to assign in (the orchestrator names it; a lead's is its own)"),
      Flag.optional,
    ),
    task,
    file,
    json,
  },
  Effect.fn(function*({ role, brief, after, project, task, file, json }) {
    const body = yield* resolveText("brief", brief, file)
    const extra = {
      ...(after.length > 0 ? { after } : {}),
      ...(Option.isSome(project) ? { project: project.value } : {}),
    }
    const ref = yield* onTask(
      "assign",
      task,
      (r, id) => callGateway(r, "assign", { task: id, to: role, brief: body, ...extra }),
      (t) => t.assign({ to: role, brief: body, ...extra }),
    )
    yield* printRef(`assign ${role}`, ref, json)
  }),
).pipe(Command.withDescription("Orchestrator or lead: give a task to the role below you, from your current task"))

export const wait = Command.make(
  "wait",
  { task, json },
  Effect.fn(function*({ task, json }) {
    yield* onTask("wait", task, (r, id) => callGateway(r, "wait", { task: id }), (t) => t.wait().pipe(Effect.as({ ok: true as const })))
    yield* printDone("waiting: your task is parked until the tasks you assigned complete; stop work on it now", json)
  }),
).pipe(Command.withDescription("Orchestrator or lead: park your task until what you assigned completes"))

export const ask = Command.make(
  "ask",
  {
    question: textArg("question", "Your question, with your recommendation"),
    ownerCall: Flag.Boolean("owner-call").pipe(
      Flag.withDescription("Only the owner can answer this (label ab.owner-call): an agent's answer must name the owner's reply, by message id, with --response"),
      Flag.withDefault(false),
    ),
    approval: Flag.Boolean("approval").pipe(
      Flag.withDescription("Plan phase: ask the owner to approve the project's saved PRD (an owner call); the owner sees it in inbox and answers with agent-board approve <project>, which starts the build"),
      Flag.withDefault(false),
    ),
    default: Flag.String("default").pipe(
      Flag.withDescription("The answer to take if nobody answers in time (label ab.default): a question waiting on the owner is answered with it 2 hours after asking inside the owner's working day ([owner] workday in config.toml, 09:00-18:00 local when unset), else at the next workday start. Not with --approval"),
      Flag.optional,
    ),
    task,
    file,
    json,
  },
  Effect.fn(function*({ question, ownerCall, approval, default: byDefault, task, file, json }) {
    const body = yield* resolveText("question", question, file)
    const options = {
      ...(ownerCall || approval ? { ownerCall: true } : {}),
      ...(approval ? { approval } : {}),
      ...(Option.isSome(byDefault) ? { default: byDefault.value } : {}),
    }
    const ref = yield* onTask(
      "ask",
      task,
      (r, id) => callGateway(r, "ask", { task: id, question: body, ...options }),
      (t) => t.ask(body, options),
    )
    if (json) yield* printJson({ id: ref.id, channel: ref.channel })
    else yield* Console.log(`ask #${ref.id} in ${ref.channel}: your task waits for the answer; stop work on it now`)
  }),
).pipe(Command.withDescription("Ask the role above you; your task waits for the answer"))

export const answer = Command.make(
  "answer",
  {
    id: taskId("id", "The question's task id (owner: the thread in main, or the task waiting on you)"),
    text: textArg("text", "Your answer"),
    response: Flag.String("response").pipe(
      Flag.withDescription("Owner: this answer's response id; the reply carries it and posts once under it, so a retry with the same id never posts twice (default: a new one). Agent: the owner's reply in main this answer passes on, by its message id (the \"owner's reply\" on the answer line; its response id also works); needed for an owner-call ask"),
      Flag.optional,
    ),
    file,
    json,
  },
  Effect.fn(function*({ id, text, response, file, json }) {
    const body = yield* resolveText("answer", text, file)
    const owner = Option.getOrUndefined(response)
    const printAgent = json
      ? printJson({ ok: true, task: id, ...(owner === undefined ? {} : { response: owner }) })
      : Console.log(`answered #${id}${owner === undefined ? "" : ` (owner's reply ${owner})`}`)
    // A bot is never the owner: its answer passes on the owner's reply, as an agent's does.
    yield* remoteOr(
      (r) => callGateway(r, "answer", { ask: id, text: body, ...(owner === undefined ? {} : { response: owner }) }).pipe(Effect.andThen(printAgent)),
      asCaller((who) =>
      who.caller.role === "owner"
        ? Effect.gen(function*() {
          const rid = Option.getOrElse(response, newResponseId)
          yield* logAnswer({ id: rid, task: id, step: "sending", text: body })
          yield* Talk.use((t) => t.answer(id, body, rid)).pipe(
            Effect.mapError(refused),
            Effect.tapError((e) => logAnswer({ id: rid, task: id, step: "refused", reason: e.message })),
          )
          yield* logAnswer({ id: rid, task: id, step: "sent" })
          yield* json ? printJson({ ok: true, task: id, response: rid }) : Console.log(`answered #${id} (response ${rid})`)
        })
        // An agent's --response names the owner's reply it passes on (an owner-call ask needs one); no log.
        : Talk.use((t) => t.answer(id, body, owner)).pipe(Effect.mapError(refused), Effect.andThen(printAgent))
      ),
    )
  }),
).pipe(Command.withDescription("Answer a question addressed to your role; the asker's task is ready again. Owner: a reply in your thread in main; give the waiting task's id (from inbox) to answer that question when several wait in one thread. Every owner answer gets a response id (--response to give one), logged in ~/.local/state/agent-board/answers.jsonl. An agent answering an owner-call ask gives --response: the message id of the owner's reply in main"))

export const relay = Command.make(
  "relay",
  {
    id: taskId("id", "The task waiting on the owner's answer (from inbox)"),
    text: textArg("text", "The owner's answer, in their words"),
    file,
    json,
  },
  Effect.fn(function*({ id, text, file, json }) {
    const body = yield* resolveText("answer", text, file)
    yield* talk((t) => t.relay(id, body))
    yield* printDone(`relayed the owner's answer to #${id}`, json)
  }),
).pipe(Command.withDescription("Orchestrator: record an answer the owner gave you in your session as their reply in the question's thread; the waiting task goes on"))

export const done = Command.make(
  "done",
  { result: textArg("result", "The result: what you did and how to check it"), task, file, json },
  Effect.fn(function*({ result, task, file, json }) {
    const body = yield* resolveText("result", result, file)
    yield* onTask("done", task, (r, id) => callGateway(r, "done", { task: id, result: body }), (t) => t.done(body).pipe(Effect.as({ ok: true as const })))
    yield* printDone("done: your task is closed; stop work on it now", json)
  }),
).pipe(Command.withDescription("Close your current task with its result"))

export const fail = Command.make(
  "fail",
  { reason: textArg("reason", "Why the task cannot be done"), task, file, json },
  Effect.fn(function*({ reason, task, file, json }) {
    const body = yield* resolveText("reason", reason, file)
    yield* onTask("fail", task, (r, id) => callGateway(r, "fail", { task: id, reason: body }), (t) => t.fail(body).pipe(Effect.as({ ok: true as const })))
    yield* printDone("failed: your task is closed and your parent hears of it; stop work on it now", json)
  }),
).pipe(Command.withDescription("Close your current task as failed, with the reason"))

export const cancel = Command.make(
  "cancel",
  { id: taskId("id", "A task you assigned"), reason: textArg("reason", "Why it is no longer needed"), file, json },
  Effect.fn(function*({ id, reason, file, json }) {
    const body = yield* resolveText("reason", reason, file)
    yield* remoteOr((r) => callGateway(r, "cancel", { task: id, reason: body }), talk((t) => t.cancel(id, body)))
    yield* printDone(`canceled #${id}`, json)
  }),
).pipe(Command.withDescription("Orchestrator or lead: cancel a task you assigned"))

export const triage = Command.make(
  "triage",
  {
    intent: textArg("intent", 'What the owner wants, as JSON: {"intent":"work","summary":"…","projects":["api"]}'),
    schema: Flag.Boolean("schema").pipe(Flag.withDescription("Print the JSON Schema an intent must fit, and what each intent means"), Flag.withDefault(false)),
    task,
    file,
    json,
  },
  Effect.fn(function*({ intent, schema, task, file, json }) {
    if (schema) {
      // The machine's config.toml [intents]: the meanings Jev is given too.
      const agents = yield* loadMachineAgents()
      if (agents.phases === undefined) return yield* new Refused({ message: agents.phasesError ?? "no intents loaded" })
      const meanings = meaningsOf(agents.phases.intents)
      return yield* printJson({ meanings, schema: Schema.toJsonSchemaDocument(Intent, { onExcessProperty: "error" }).schema })
    }
    const body = yield* resolveText("intent", intent, file)
    const decoded = yield* decodeIntentJson(body).pipe(
      Effect.mapError((e) =>
        new Refused({ message: `triage refused: the intent does not fit the schema (agent-board triage --schema): ${e.message}` })
      ),
    )
    yield* talk((t) => t.triage(decoded), task)
    yield* printDone(intentLine(decoded), json)
  }),
).pipe(Command.withDescription("Orchestrator: record what the owner wants from a request; you assign from it only when it is work or change, in the projects it names"))

/** Remote mode only: on a machine with the board, the runner claims and renews for its sessions. */
const remoteOnly = (verb: string) =>
  Effect.gen(function*() {
    const remote = yield* remoteMode()
    if (Option.isNone(remote)) {
      return yield* new Refused({
        reason: "RemoteOnly",
        message: `${verb} is for a cloud bot in remote mode (AGENT_BOARD_URL, or [remote] in config.toml); on this machine the runner ${verb}s tasks for its sessions`,
      })
    }
    return remote.value
  })

export const claim = Command.make(
  "claim",
  { json },
  Effect.fn(function*({ json }) {
    const remote = yield* remoteOnly("claim")
    const { task } = yield* callGateway(remote, "claim", {})
    if (json) return yield* printJson({ task: task === null ? null : taskJson(task) })
    if (task === null) return yield* Console.log("nothing is ready for you")
    yield* Console.log(`claimed ${taskLine(task)}`)
    yield* Console.log(`read it with agent-board thread ${task.id}; renew it while you work (agent-board renew --task ${task.id}); end it with done, fail or ask --task ${task.id}`)
  }),
).pipe(Command.withDescription("Remote mode: take the oldest ready task for your role in your project, held for your token; the board picks it"))

export const renew = Command.make(
  "renew",
  { task, json },
  Effect.fn(function*({ task, json }) {
    const remote = yield* remoteOnly("renew")
    const id = yield* remoteTask("renew", task)
    yield* callGateway(remote, "renew", { task: id })
    yield* printDone(`renewed #${id}: you still hold it`, json)
  }),
).pipe(Command.withDescription("Remote mode: keep holding a task you claimed; its claim lapses unless renewed"))

export const talkCommands = [request, assign, wait, ask, answer, relay, done, fail, cancel, triage, claim, renew] as const
