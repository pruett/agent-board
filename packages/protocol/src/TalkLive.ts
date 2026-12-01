/**
 * The talking verbs over the board. Each checks the chain first and refuses before touching VB;
 * the caller's role and current task decide every channel, label and recipient.
 */
import { Effect, Layer, Option } from "effect"
import { Board, type TaskId } from "./Board.ts"
import { Caller } from "./Caller.ts"
import { channelAbove, channelBelow, childrenOf, mainChannel, parentOf, refusal, type Verb } from "./chain.ts"
import { NoCurrentTask, NotAllowed } from "./errors.ts"
import { aboutOf, allProjects, failAndRaise, label, protocolTasks, taskLabels, toTask } from "./internal.ts"
import { type Assignment, Talk } from "./Talk.ts"
import { TaskRef } from "./Read.ts"

/** Talk over Board, for the Caller. */
export const TalkLive: Layer.Layer<Talk, never, Board | Caller> = Layer.effect(
  Talk,
  Effect.gen(function*() {
    const board = yield* Board
    const caller = yield* Caller
    const role = caller.role

    const allowed = (verb: Verb) =>
      Option.match(refusal(role, verb), {
        onNone: () => Effect.void,
        onSome: (reason) => Effect.fail(new NotAllowed({ role, verb, reason })),
      })
    const refuse = (verb: Verb, reason: string) => Effect.fail(new NotAllowed({ role, verb, reason }))
    const current = (verb: Verb) =>
      Option.match(caller.task, {
        onNone: () =>
          Effect.fail(new NoCurrentTask({ role, verb, reason: `${verb} acts on your current task, and this session has none (no BOARD_TASK)` })),
        onSome: (task) => Effect.succeed(task),
      })
    const ref = (t: { readonly id: TaskId; readonly channel: string }) => new TaskRef({ id: t.id, channel: t.channel })

    const request = Effect.fn("Talk.request")(function*(text: string) {
      yield* allowed("request")
      const made = yield* board.createTask({
        channel: mainChannel,
        text,
        labels: taskLabels({ for: "orchestrator", from: role, kind: "request", project: Option.none(), parent: Option.none() }),
      })
      return ref(made)
    })

    const assign = Effect.fn("Talk.assign")(function*(input: Assignment) {
      yield* allowed("assign")
      const parent = yield* current("assign")
      if (!childrenOf(role).includes(input.to)) {
        return yield* refuse("assign", `${role === "lead" ? "a lead" : "the orchestrator"} assigns to ${childrenOf(role).join(", ")}, not ${input.to}`)
      }
      const project = Option.fromNullishOr(input.project).pipe(Option.orElse(() => caller.project))
      const channel = channelBelow(role, Option.getOrUndefined(project))
      if (Option.isNone(channel)) {
        return yield* refuse("assign", `${role === "lead" ? "a lead" : "the orchestrator"} assigns within a project: name one`)
      }
      const made = yield* board.createTask({
        channel: channel.value,
        text: input.brief,
        labels: taskLabels({ for: input.to, from: role, kind: "assign", project, parent: Option.some(parent) }),
        ...(input.after ? { needs: input.after } : {}),
      })
      return ref(made)
    })

    const ask = Effect.fn("Talk.ask")(function*(question: string) {
      yield* allowed("ask")
      const task = yield* current("ask")
      const mine = yield* board.task(task)
      const parent = Option.getOrThrow(parentOf(role))
      const channel = channelAbove(role, Option.getOrUndefined(caller.project)).pipe(Option.getOrElse(() => mine.channel))
      const made = yield* board.createTask({
        channel,
        text: question,
        labels: taskLabels({
          for: parent,
          from: role,
          kind: "ask",
          project: caller.project,
          parent: Option.some(task),
          about: task,
        }),
      })
      yield* board.block(task, question)
      yield* board.reply(task, `ask #${made.id} → ${parent}: ${question}`)
      return ref(made)
    })

    const answer = Effect.fn("Talk.answer")(function*(id: TaskId, text: string) {
      yield* allowed("answer")
      const root = yield* board.task(id)
      const question = yield* toTask("answer", root)
      if (question.kind !== "ask" && question.kind !== "failed") {
        return yield* refuse("answer", `#${id} is ${question.kind === "assign" ? "an assignment" : "a request"}, not a question`)
      }
      if (question.for !== role) return yield* refuse("answer", `#${id} is a question for the ${question.for}`)
      const about = aboutOf(root)
      if (root.state === "ready") yield* board.claim(id)
      yield* board.complete(id, text)
      if (Option.isSome(about)) {
        yield* board.reply(about.value, `answer: ${text}`)
        if (question.kind === "failed") yield* board.reopen(about.value)
        else yield* board.unblock(about.value)
      }
    })

    const done = Effect.fn("Talk.done")(function*(result: string) {
      yield* allowed("done")
      const task = yield* current("done")
      yield* board.complete(task, result)
      yield* board.reply(task, `done: ${result}`)
    })

    const fail = Effect.fn("Talk.fail")(function*(reason: string) {
      yield* allowed("fail")
      const task = yield* current("fail")
      yield* failAndRaise(board, task, reason)
    })

    const wait = Effect.fn("Talk.wait")(function*() {
      yield* allowed("wait")
      const task = yield* current("wait")
      const below = channelBelow(role, Option.getOrUndefined(caller.project)).pipe(Option.getOrElse(() => allProjects))
      const children = yield* board.listTasks(below, { state: "all", labels: { [label.parent]: task } }).pipe(
        Effect.flatMap((all) => protocolTasks("wait", all)),
        Effect.map((all) => all.filter((t) => t.kind === "assign" && t.state !== "completed" && t.state !== "canceled")),
      )
      if (children.length === 0) {
        return yield* refuse("wait", `nothing to wait for: no open task was assigned from #${task}; assign one, or finish with done`)
      }
      const needs = children.map((t) => t.id)
      yield* board.block(task, `waiting on ${needs.map((n) => `#${n}`).join(" ")}`)
      yield* board.setNeeds(task, needs)
      yield* board.unblock(task)
    })

    const cancel = Effect.fn("Talk.cancel")(function*(id: TaskId, reason: string) {
      yield* allowed("cancel")
      const child = yield* board.task(id).pipe(Effect.flatMap((t) => toTask("cancel", t)))
      if (child.kind !== "assign" || child.from !== role) {
        return yield* refuse("cancel", `#${id} was not assigned by ${role === "lead" ? "a lead" : "the orchestrator"}`)
      }
      yield* board.cancel(id, reason)
      if (Option.isSome(child.parent)) {
        const parent = yield* board.task(child.parent.value)
        if (parent.needs.includes(id)) yield* board.setNeeds(parent.id, parent.needs.filter((n) => n !== id))
      }
    })

    return Talk.of({ request, assign, ask, answer, done, fail, wait, cancel })
  }),
)
