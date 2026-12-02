/** The orchestrator's watch on main, over Board. See Intake.ts. */
import { Duration, Effect, Layer, Option, Schedule } from "effect"
import { Board, type Labels, type Message, type MessageId, TaskId } from "./Board.ts"
import { mainChannel, orchestratorChannel } from "./chain.ts"
import type { BoardError } from "./errors.ts"
import { Intake } from "./Intake.ts"
import { label, MESSAGE_MAX, taskLabels, toOwner } from "./internal.ts"

/** How long one poll of the feed waits for an event; VB answers by 25 s at most. */
const POLL = Duration.seconds(25)

/** A full sweep of main this often, in case an event was missed. */
const SWEEP_EVERY = Duration.minutes(5)

/** Between failed calls: 1 s, doubling, at most a minute apart, forever. */
const backoff = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")]).pipe(Schedule.jittered)

const closed = new Set(["completed", "failed", "canceled"])

/** The reaction that says the orchestrator has seen a message. */
export const SEEN = "eyes"

/** Text cut to fit one message. */
const fit = (text: string) => (text.length <= MESSAGE_MAX ? text : `${text.slice(0, MESSAGE_MAX - 1)}…`)

/** The labels of a task made for a thread of the owner's in main. */
const requestLabels = (root: MessageId): Labels => ({
  ...taskLabels({ for: "orchestrator", from: "owner", kind: "request", project: Option.none(), parent: Option.none() }),
  [label.source]: root,
})

export const IntakeLive: Layer.Layer<Intake, never, Board> = Layer.effect(
  Intake,
  Effect.gen(function*() {
    const board = yield* Board

    /** A task in the orchestrator's channel for this thread, acknowledged with 👀 and a reply. */
    const open = (root: MessageId, text: string, seen: MessageId, follows?: TaskId) =>
      Effect.gen(function*() {
        const made = yield* board.createTask({
          channel: orchestratorChannel,
          text: fit(follows === undefined ? text : `Follow-up to #${follows}: ${text}`),
          labels: requestLabels(root),
        })
        yield* board.react(seen, SEEN)
        yield* toOwner(board, root, `#${made.id} in #${orchestratorChannel}${follows === undefined ? "" : `, following #${follows}`}`)
        yield* board.addLabels(root, { [label.task]: made.id })
        return made.id
      })

    /** The first time: a task for the thread, unless one was made before a crash cut this short. */
    const takeIn = (root: Message) =>
      Effect.gen(function*() {
        const made = yield* board.listTasks(orchestratorChannel, { state: "all", labels: { [label.source]: root.id } })
        const existing = made.at(-1)
        if (existing === undefined) return yield* open(root.id, root.text, root.id)
        yield* board.react(root.id, SEEN)
        yield* board.addLabels(root.id, { [label.task]: existing.id })
        return existing.id
      })

    /** Pass one reply of the owner's on, and mark it so it is passed on once. */
    const relay = (root: MessageId, labels: Record<string, string>, reply: Message) =>
      Effect.gen(function*() {
        const asking = labels[label.asking]
        const target = asking ?? labels[label.task]
        if (target === undefined) return
        const task = yield* board.task(TaskId.make(target))
        let to = task.id
        if (closed.has(task.state)) {
          to = yield* open(root, reply.text, reply.id, task.id)
          labels[label.task] = to
        } else {
          // The answer to a question reads as every answer does; anything else as the owner's word.
          const said = asking === target ? `answer: ${reply.text}` : `owner: ${reply.text}`
          yield* board.reply(task.id, fit(said), { [label.from]: "owner" })
          yield* board.react(reply.id, SEEN)
          if (asking === target && task.state === "blocked") yield* board.unblock(task.id)
        }
        if (asking !== undefined) {
          yield* board.removeLabels(root, [label.asking])
          delete labels[label.asking]
        }
        yield* board.addLabels(reply.id, { [label.relayed]: to })
      })

    const thread = Effect.fn("Intake.thread")(function*(id: MessageId) {
      const found = yield* board.thread(id)
      const root = found.root
      if (root.channel !== mainChannel || Option.isSome(root.re) || root.labels[label.from] === "orchestrator") return
      // A request from before threads (a task in main itself) is left as it was.
      if (root.labels[label.kind] !== undefined) return
      const labels: Record<string, string> = { ...root.labels }
      if (labels[label.task] === undefined) labels[label.task] = yield* takeIn(root)
      for (const reply of found.replies) {
        if (reply.labels[label.from] === "orchestrator" || reply.labels[label.relayed] !== undefined) continue
        yield* relay(root.id, labels, reply)
      }
    })

    /** One thread, logging a failure instead of stopping the watch; the next sweep tries again. */
    const safely = (id: MessageId) =>
      thread(id).pipe(Effect.catch((e: BoardError) => Effect.logWarning("intake failed", { thread: id, reason: e.reason })))

    const sweep = Effect.fn("Intake.sweep")(function*() {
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
      // Every board has main, where the owner talks, and the orchestrator's channel, even before anyone posts.
      yield* Effect.forEach([mainChannel, orchestratorChannel], (c) => board.createChannel(c), { discard: true }).pipe(
        Effect.retry(backoff),
      )
      // Where the feed stands now, then everything already in main, then whatever comes after.
      const start = yield* board.events(Option.none(), Duration.zero).pipe(Effect.retry(backoff))
      yield* sweep().pipe(Effect.retry(backoff))
      yield* Effect.forkScoped(
        sweep().pipe(Effect.retry(backoff), Effect.repeat(Schedule.spaced(SWEEP_EVERY)), Effect.ignore),
      )
      return yield* follow(start.cursor)
    }).pipe(Effect.scoped, Effect.annotateLogs({ watching: mainChannel }), Effect.orDie)

    return Intake.of({ thread, sweep, run })
  }),
)
