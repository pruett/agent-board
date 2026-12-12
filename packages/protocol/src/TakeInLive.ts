/** The orchestrator's watch on main, over Board. See TakeIn.ts. */
import { Clock, Duration, Effect, Layer, Option, Schedule } from "effect"
import { Board, type Labels, type Message, type MessageId, TaskId } from "./Board.ts"
import { mainChannel } from "./chain.ts"
import type { BoardError } from "./errors.ts"
import { isApprovalWord, OwnerApproval, TakeIn } from "./TakeIn.ts"
import { Classifier, type Proposal, proposalLine, proposalValue } from "./Intent.ts"
import { askingIds, askingValue, label, MESSAGE_MAX, taskLabels } from "./internal.ts"

/** How long a new request waits for a classifier's proposal before it is taken in without one. */
const PROPOSE_WITHIN = Duration.seconds(15)

/** How long one poll of the feed waits for an event; VB answers by 25 s at most. */
const POLL = Duration.seconds(25)

/** A full sweep of main this often, in case an event was missed. */
const SWEEP_EVERY = Duration.minutes(5)

/** Between failed calls: 1 s, doubling, at most a minute apart, forever. */
const backoff = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")]).pipe(Schedule.jittered)

/** The reaction that says the orchestrator has seen a message. */
export const SEEN = "eyes"

/** Text cut to fit one message. */
const fit = (text: string, max = MESSAGE_MAX) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)

/** The labels that make a thread of the owner's in main the orchestrator's task. */
const requestLabels: Labels = taskLabels({
  for: "orchestrator",
  from: "owner",
  kind: "request",
  project: Option.none(),
  parent: Option.none(),
})

export const TakeInLive: Layer.Layer<TakeIn, never, Board> = Layer.effect(
  TakeIn,
  Effect.gen(function*() {
    const board = yield* Board
    const classifier = yield* Effect.serviceOption(Classifier)
    const ownerApproval = yield* Effect.serviceOption(OwnerApproval)

    /** A classifier's proposal for a new request; none without a classifier, or when it is slow. */
    const propose = (text: string) =>
      Option.match(classifier, {
        onNone: () => Effect.succeed(Option.none<Proposal>()),
        onSome: (c) => c.propose(text).pipe(Effect.timeoutOption(PROPOSE_WITHIN), Effect.map(Option.flatten)),
      })

    /**
     * Take a thread of the owner's in: label it for the orchestrator, make it a task (VB turns the
     * thread itself into one), and react 👀. Labels go first, so no runner claims it unlabelled. A
     * classifier's proposal goes in before the task is made, so the orchestrator's first prompt has it.
     */
    const takeIn = (root: Message) =>
      Effect.gen(function*() {
        const proposal = yield* propose(root.text)
        yield* board.addLabels(root.id, {
          ...requestLabels,
          // Every new thread of the owner's is the plan phase (docs/design/phases.md): the
          // orchestrator's session gets the plan prompt.
          [label.phase]: "plan",
          ...Option.match(proposal, { onNone: () => ({}), onSome: (p) => ({ [label.proposed]: proposalValue(p) }) }),
        })
        if (Option.isSome(proposal)) {
          yield* board.reply(root.id, proposalLine(proposal.value), {
            [label.from]: "orchestrator",
            [label.proposed]: proposalValue(proposal.value),
          })
        }
        const task = yield* board.makeTask(root.id)
        yield* board.react(root.id, SEEN)
        return task
      })

    /**
     * An approval word in the owner's reply to an approval ask (PRD A1): approve that plan for the
     * owner, as `plan approve` would, and say so in the thread. Approve answers the ask itself, with
     * a reply of the owner's naming it, which wakes the plan task on the watch's next pass. True when
     * approved; false when the reply is no approval (it stays an answer) or approve refused, said in
     * the thread (the reply then goes on as an answer, so the plan sees it).
     */
    const approveByReply = (root: Message, messages: ReadonlyArray<Message>, asking: string, reply: Message) =>
      Effect.gen(function*() {
        if (Option.isNone(ownerApproval) || reply.labels[label.from] === "default" || !isApprovalWord(reply.text)) return false
        // The task's latest ask is the one waiting (ApprovalLive's `waiting`); an approval ask names its project.
        const ask = messages.findLast((m) => m.labels[label.kind] === "ask" && m.labels[label.about] === asking)
        const project = ask?.labels[label.approval]
        if (ask === undefined || project === undefined) return false
        const request = ask.labels[label.request]
        const what = request === undefined ? project : `request #${request} in ${project}`
        const said = `the owner's reply ${reply.id} ("${fit(reply.text.trim(), 40)}")`
        return yield* ownerApproval.value.approve(project, request === undefined ? undefined : TaskId.make(request)).pipe(
          Effect.flatMap((done) =>
            board.reply(root.id, fit(`✅ approved ${what} at PRD v${done.version} on ${said}, as plan approve would`), {
              [label.from]: "orchestrator",
            }).pipe(Effect.as(true))
          ),
          Effect.catchTags({
            NotAllowed: (e) => refused(root, `could not approve ${what} on ${said}: ${e.reason}; it goes to the plan as an answer`),
            NoCurrentTask: (e) => refused(root, `could not approve ${what} on ${said}: ${e.reason}; it goes to the plan as an answer`),
            StaleVersion: () => refused(root, `could not approve ${what} on ${said}: the PRD changed meanwhile; it goes to the plan as an answer`),
          }),
        )
      })

    /** A line in the thread that approve was refused; the reply then goes on as an answer. */
    const refused = (root: Message, text: string) =>
      board.reply(root.id, fit(`⚠️ ${text}`), { [label.from]: "orchestrator" }).pipe(Effect.as(false))

    /**
     * A reply of the owner's is already in the thread, where the orchestrator reads it. It only has
     * to wake what waits on the owner: one task that asked (`ab.asking`), the one the reply names
     * (`ab.answers`) or else the oldest, which gets the reply as its answer, ending with the reply's
     * message id, when it is not the thread's own task (a question passed up from a lead); or a failed request, which opens again.
     * A reply naming a question already answered wakes nothing. Each reply is marked so it is acted
     * on once. An approval word on an approval ask approves instead (`approveByReply`) and wakes
     * nothing itself. Returns the questions still waiting.
     */
    const wake = (root: Message, pending: ReadonlyArray<string>, reply: Message, messages: ReadonlyArray<Message> = []) =>
      Effect.gen(function*() {
        const named = reply.labels[label.answers]
        const asking = named !== undefined ? (pending.includes(named) ? named : undefined) : pending[0]
        if (asking !== undefined && (yield* approveByReply(root, messages, asking, reply))) {
          yield* board.react(reply.id, SEEN)
          yield* board.addLabels(reply.id, { [label.relayed]: asking })
          return pending
        }
        const rest = asking === undefined ? pending : pending.filter((p) => p !== asking)
        if (asking !== undefined) {
          const asker = yield* board.task(TaskId.make(asking))
          if (asker.id !== root.id) {
            // Ends with the reply's message id: what an agent names to pass on an owner-call answer (answer --response).
            const byDefault = reply.labels[label.from] === "default"
            const cite = byDefault ? ` (default reply ${reply.id}: nobody answered by its due time)` : ` (owner's reply ${reply.id})`
            yield* board.reply(asker.id, fit(`answer: ${reply.text}`, MESSAGE_MAX - cite.length) + cite, {
              [label.from]: byDefault ? "default" : "owner",
            })
          }
          if (asker.state === "blocked") yield* board.unblock(asker.id)
          yield* rest.length === 0
            ? board.removeLabels(root.id, [label.asking])
            : board.addLabels(root.id, { [label.asking]: askingValue(rest) })
        } else if (named === undefined) {
          const task = yield* board.task(TaskId.make(root.id))
          if (task.state === "failed") yield* board.reopen(task.id)
        }
        yield* board.react(reply.id, SEEN)
        yield* board.addLabels(reply.id, { [label.relayed]: asking ?? named ?? root.id })
        return rest
      })

    const thread = Effect.fn("TakeIn.thread")(function*(id: MessageId) {
      const found = yield* board.thread(id)
      const root = found.root
      if (root.channel !== mainChannel || Option.isSome(root.re)) return
      const from = root.labels[label.from]
      const owners = from === undefined || from === "owner"
      // A thread an agent started is never taken in; one that asks the owner (a project-level
      // phase task's owner call) is still read for the owner's answer.
      if (!owners && root.labels[label.asking] === undefined) return
      if (owners && root.labels[label.for] === undefined) {
        yield* takeIn(root)
        // Replies already there are part of the request the orchestrator reads.
        yield* Effect.forEach(found.replies, (r) => board.addLabels(r.id, { [label.relayed]: root.id }), { discard: true })
        return
      }
      let pending = askingIds(root.labels[label.asking])
      for (const reply of found.replies) {
        const by = reply.labels[label.from]
        if ((by !== undefined && by !== "owner" && by !== "default") || reply.labels[label.relayed] !== undefined) continue
        pending = yield* wake(root, pending, reply, [root, ...found.replies])
      }
      // A question with a default still waiting at its due time takes the default, as a reply that
      // says nobody typed it (`ab.from` default); it wakes the asker as the owner's reply would.
      const now = yield* Clock.currentTimeMillis
      for (const id of pending) {
        const asked = [root, ...found.replies].findLast((m) => m.labels[label.about] === id && m.labels[label.default] !== undefined)
        const due = Number(asked?.labels[label.due])
        if (asked === undefined || !Number.isFinite(due) || due > now) continue
        const posted = yield* board.reply(root.id, asked.labels[label.default]!, { [label.from]: "default", [label.answers]: id }, `default-${id}`)
        pending = yield* wake(root, pending, posted)
      }
      // A question whose task was cancelled, finished or let go some other way no longer waits on the owner.
      const still = yield* Effect.filter(pending, (id) =>
        board.task(TaskId.make(id)).pipe(Effect.map((t) => t.state === "blocked"), Effect.orElseSucceed(() => false)))
      if (still.length !== pending.length) {
        yield* still.length === 0
          ? board.removeLabels(root.id, [label.asking])
          : board.addLabels(root.id, { [label.asking]: askingValue(still) })
      }
    })

    /** One thread, logging a failure instead of stopping the watch; the next sweep tries again. */
    const safely = (id: MessageId) =>
      thread(id).pipe(Effect.catch((e: BoardError) => Effect.logWarning("take-in failed", { thread: id, reason: e.reason })))

    const sweep = Effect.fn("TakeIn.sweep")(function*() {
      const threads = yield* board.threads(mainChannel)
      yield* Effect.forEach(threads, (t) => safely(t.root.id), { discard: true })
    })

    const follow = (cursor: string): Effect.Effect<never> =>
      board.events(Option.some(cursor), POLL).pipe(
        Effect.retry(backoff),
        Effect.orDie, // the backoff never ends
        Effect.flatMap(({ events, cursor: next }) => {
          const roots = [...new Set(events.filter((e) => e.channel === mainChannel).map((e) => e.root))]
          return Effect.forEach(roots, safely, { discard: true }).pipe(Effect.andThen(Effect.suspend(() => follow(next))))
        }),
      )

    const run = Effect.gen(function*() {
      // Every board has main, where the owner talks, even before anyone posts.
      yield* board.createChannel(mainChannel).pipe(Effect.retry(backoff))
      // Where the feed stands now, then everything already in main, then whatever comes after.
      const start = yield* board.events(Option.none(), Duration.zero).pipe(Effect.retry(backoff))
      yield* sweep().pipe(Effect.retry(backoff))
      yield* Effect.forkScoped(
        sweep().pipe(Effect.retry(backoff), Effect.repeat(Schedule.spaced(SWEEP_EVERY)), Effect.ignore),
      )
      return yield* follow(start.cursor)
    }).pipe(Effect.scoped, Effect.annotateLogs({ watching: mainChannel }), Effect.orDie)

    return TakeIn.of({ thread, sweep, run })
  }),
)
