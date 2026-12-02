/** The talking verbs: request, assign, wait, ask, answer, done, fail, cancel. */
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { type ProtocolError, roles, Talk, TaskId, type TaskRef } from "@agent-board/protocol"
import { refused } from "../errors.ts"
import { file, json, printJson, resolveText, textArg } from "../io.ts"
import { asCaller } from "../who.ts"

const taskId = (name: string, description: string) =>
  Argument.String(name).pipe(Argument.withDescription(description), Argument.withSchema(TaskId))

/** Run a Talk call as the caller; a protocol refusal becomes a printed reason. */
const talk = <A>(f: (talk: Talk["Service"]) => Effect.Effect<A, ProtocolError>) =>
  asCaller(() => Talk.use(f).pipe(Effect.mapError(refused)))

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
).pipe(Command.withDescription("Owner: start a thread in main; the orchestrator reacts 👀 and replies with its task"))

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
    file,
    json,
  },
  Effect.fn(function*({ role, brief, after, project, file, json }) {
    const body = yield* resolveText("brief", brief, file)
    const ref = yield* talk((t) =>
      t.assign({
        to: role,
        brief: body,
        ...(after.length > 0 ? { after } : {}),
        ...(Option.isSome(project) ? { project: project.value } : {}),
      })
    )
    yield* printRef(`assign ${role}`, ref, json)
  }),
).pipe(Command.withDescription("Orchestrator or lead: give a task to the role below you, from your current task"))

export const wait = Command.make(
  "wait",
  { json },
  Effect.fn(function*({ json }) {
    yield* talk((t) => t.wait())
    yield* printDone("waiting: your task is parked until the tasks you assigned complete; end your session now", json)
  }),
).pipe(Command.withDescription("Orchestrator or lead: park your task until what you assigned completes; ends your session"))

export const ask = Command.make(
  "ask",
  { question: textArg("question", "Your question, with your recommendation"), file, json },
  Effect.fn(function*({ question, file, json }) {
    const body = yield* resolveText("question", question, file)
    const ref = yield* talk((t) => t.ask(body))
    if (json) yield* printJson({ id: ref.id, channel: ref.channel })
    else yield* Console.log(`ask #${ref.id} in ${ref.channel}: your task waits for the answer; end your session now`)
  }),
).pipe(Command.withDescription("Ask the role above you; your task waits for the answer; ends your session"))

export const answer = Command.make(
  "answer",
  { id: taskId("id", "The question's task id (owner: the thread in main, or the task waiting on you)"), text: textArg("text", "Your answer"), file, json },
  Effect.fn(function*({ id, text, file, json }) {
    const body = yield* resolveText("answer", text, file)
    yield* talk((t) => t.answer(id, body))
    yield* printDone(`answered #${id}`, json)
  }),
).pipe(Command.withDescription("Answer a question addressed to your role; the asker's task is ready again. Owner: a reply in your thread in main"))

export const done = Command.make(
  "done",
  { result: textArg("result", "The result: what you did and how to check it"), file, json },
  Effect.fn(function*({ result, file, json }) {
    const body = yield* resolveText("result", result, file)
    yield* talk((t) => t.done(body))
    yield* printDone("done: your task is closed; end your session now", json)
  }),
).pipe(Command.withDescription("Close your current task with its result; ends your session"))

export const fail = Command.make(
  "fail",
  { reason: textArg("reason", "Why the task cannot be done"), file, json },
  Effect.fn(function*({ reason, file, json }) {
    const body = yield* resolveText("reason", reason, file)
    yield* talk((t) => t.fail(body))
    yield* printDone("failed: your task is closed and your parent hears of it; end your session now", json)
  }),
).pipe(Command.withDescription("Close your current task as failed, with the reason; ends your session"))

export const cancel = Command.make(
  "cancel",
  { id: taskId("id", "A task you assigned"), reason: textArg("reason", "Why it is no longer needed"), file, json },
  Effect.fn(function*({ id, reason, file, json }) {
    const body = yield* resolveText("reason", reason, file)
    yield* talk((t) => t.cancel(id, body))
    yield* printDone(`canceled #${id}`, json)
  }),
).pipe(Command.withDescription("Orchestrator or lead: cancel a task you assigned"))

export const talkCommands = [request, assign, wait, ask, answer, done, fail, cancel] as const
