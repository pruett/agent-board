/** The runner's side over the board: claim the oldest ready task for its roles, keep it, report on it. */
import { Duration, Effect, Layer, Option } from "effect"
import { Board, BoardClaim } from "./Board.ts"
import { Caller } from "./Caller.ts"
import type { Role } from "./chain.ts"
import { Claim, Claims, ClaimState, type FailOptions, type NextOptions, Orphan, RecordedSession, type StartedWorkspace } from "./Claims.ts"
import { addressedIn, failAndRaise, finishWait, label, readyFor, toTask } from "./internal.ts"
import type { Task } from "./Read.ts"

/** How long `next` looks before it answers none, and how often it looks again meanwhile. */
export interface ClaimsOptions {
  readonly wait?: Duration.Input
  readonly poll?: Duration.Input
}

/** The codes that mean another runner got there first; `next` moves on to the next task. */
const lost = new Set(["task_claimed", "task_waiting", "task_blocked", "task_finished", "task_assigned"])

/** The restarts in a row a task's labels count; 0 when none or unreadable. */
const restartsOf = (labels: Readonly<Record<string, string>>): number => {
  const n = Number(labels[label.restarts] ?? "0")
  return Number.isInteger(n) && n > 0 ? n : 0
}

/** Claims over Board, for the Caller's machine. */
export const ClaimsLive = (options: ClaimsOptions = {}): Layer.Layer<Claims, never, Board | Caller> =>
  Layer.effect(
    Claims,
    Effect.gen(function*() {
      const board = yield* Board
      const caller = yield* Caller
      const wait = Duration.fromInputUnsafe(options.wait ?? Duration.seconds(20))
      const poll = Duration.fromInputUnsafe(options.poll ?? Duration.millis(500))

      const asBoardClaim = (claim: Claim) =>
        board.task(claim.task.id).pipe(Effect.map((task) => new BoardClaim({ task, lease: claim.lease })))

      const next = Effect.fn("Claims.next")(function*(roles: ReadonlyArray<Role>, opts?: NextOptions) {
        const projects = Option.fromNullishOr(opts?.projects)
        const deadline = Date.now() + Duration.toMillis(wait)
        while (true) {
          const exclude = new Set(opts?.exclude ?? [])
          for (const ready of yield* readyFor(board, roles, projects)) {
            if (exclude.has(ready.id)) continue
            // A task routed to an agent this caller doesn't run is left for whoever runs it.
            const agent = ready.labels[label.agent]
            if (opts?.agents !== undefined && agent !== undefined && !opts.agents.includes(agent)) continue
            const task = yield* toTask("next", ready).pipe(Effect.option)
            if (Option.isNone(task)) continue
            const won = yield* board.claim(ready.id).pipe(
              Effect.map(Option.some),
              Effect.catchIf((e) => e.code !== undefined && lost.has(e.code), () => Effect.succeedNone),
            )
            if (Option.isSome(won)) {
              const claimed = yield* toTask("next", won.value.task)
              return Option.some(new Claim({ task: claimed, lease: won.value.lease }))
            }
          }
          const left = deadline - Date.now()
          if (left <= 0) return Option.none<Claim>()
          yield* Effect.sleep(Duration.millis(Math.min(left, Duration.toMillis(poll))))
        }
      })

      const renew = Effect.fn("Claims.renew")(function*(claim: Claim) {
        yield* board.renew(yield* asBoardClaim(claim))
      })

      const release = Effect.fn("Claims.release")(function*(claim: Claim) {
        yield* board.release(yield* asBoardClaim(claim))
      })

      const state = Effect.fn("Claims.state")(function*(claim: Claim) {
        // A wait its session was stopped in the middle of is finished here (see finishWait).
        const task = yield* board.task(claim.task.id).pipe(Effect.flatMap((t) => finishWait(board, t)))
        const ours = task.labels[label.claim] === claim.lease && claim.lease.startsWith(`${task.epoch}.`)
        return new ClaimState({
          state: task.state,
          held: task.state === "claimed" && ours,
          lapsed: task.state === "ready" && ours,
          restarts: restartsOf(task.labels),
        })
      })

      const fail = Effect.fn("Claims.fail")(function*(claim: Claim, reason: string, options?: FailOptions) {
        if (options?.timedOut !== undefined) yield* board.addLabels(claim.task.id, { [label.timedOut]: options.timedOut })
        yield* failAndRaise(board, claim.task.id, reason)
      })

      const restart = Effect.fn("Claims.restart")(function*(claim: Claim, line: string) {
        const task = yield* board.task(claim.task.id)
        const session = task.labels[label.sessionAt] ?? claim.lease
        if (task.labels[label.restartedSession] !== session) {
          yield* board.addLabels(task.id, {
            [label.restarts]: String(restartsOf(task.labels) + 1),
            [label.restartedSession]: session,
          })
          yield* board.reply(task.id, line)
        }
        // The stopped session is no longer the task's: a runner started later must not adopt it.
        yield* board.removeLabels(task.id, [label.sessionClaim])
        yield* board.release(new BoardClaim({ task, lease: claim.lease }))
      })

      const resetRestarts = Effect.fn("Claims.resetRestarts")(function*(task: Task) {
        yield* board.removeLabels(task.id, [label.restarts, label.restartedSession])
      })

      const started = Effect.fn("Claims.started")(function*(
        claim: Claim,
        where: string,
        session: RecordedSession,
        workspace?: StartedWorkspace,
      ) {
        yield* board.addLabels(claim.task.id, {
          ...(workspace === undefined ? {} : { [label.branch]: workspace.branch, [label.workspace]: workspace.path }),
          ...(workspace?.base === undefined ? {} : { [label.base]: workspace.base }),
          [label.sessionMachine]: session.machine,
          [label.sessionHost]: session.host,
          [label.sessionId]: session.id,
          [label.sessionWhere]: session.where.slice(0, 256),
          [label.sessionAt]: String(session.startedAt),
          [label.sessionClaim]: claim.lease,
        })
        yield* board.reply(claim.task.id, `started · ${caller.machine} · ${where}`)
      })

      const orphans = Effect.fn("Claims.orphans")(function*(roles: ReadonlyArray<Role>, opts?: NextOptions) {
        const projects = Option.fromNullishOr(opts?.projects)
        const channels = roles.flatMap((role) => addressedIn(role, projects).map((channel) => ({ role, channel })))
        const lists = yield* Effect.forEach(channels, ({ role, channel }) =>
          board.listTasks(channel, { state: "open", labels: { [label.for]: role, [label.sessionMachine]: caller.machine } }))
        const seen = new Set<string>()
        const found: Array<Orphan> = []
        for (const t of lists.flat()) {
          if (seen.has(t.id)) continue
          seen.add(t.id)
          const l = t.labels
          const lease = l[label.sessionClaim]
          const host = l[label.sessionHost]
          const id = l[label.sessionId]
          if (lease === undefined || host === undefined || id === undefined) continue
          const epoch = Number(lease.split(".")[0])
          const task = yield* toTask("orphans", t).pipe(Effect.option)
          if (Option.isNone(task)) continue
          const session = new RecordedSession({
            machine: caller.machine,
            host,
            id,
            where: l[label.sessionWhere] ?? "",
            startedAt: Number(l[label.sessionAt] ?? "0"),
          })
          if (t.state === "claimed" && l[label.claim] === lease && t.epoch === epoch) {
            found.push(new Orphan({ task: task.value, session, claim: Option.some(new Claim({ task: task.value, lease })) }))
          } else if (t.state === "ready" && l[label.claim] === lease && t.epoch === epoch) {
            found.push(new Orphan({ task: task.value, session, claim: Option.none() }))
          }
        }
        return found
      })

      const reclaim = Effect.fn("Claims.reclaim")(function*(task: Task) {
        const won = yield* board.claim(task.id)
        yield* board.addLabels(task.id, { [label.sessionClaim]: won.lease })
        const claimed = yield* toTask("reclaim", won.task)
        return new Claim({ task: claimed, lease: won.lease })
      })

      return Claims.of({ next, renew, release, state, fail, restart, resetRestarts, started, orphans, reclaim })
    }),
  )
