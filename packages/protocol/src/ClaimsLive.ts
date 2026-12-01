/** The runner's side over the board: claim the oldest ready task for its roles, keep it, report on it. */
import { Duration, Effect, Layer, Option } from "effect"
import { Board, BoardClaim } from "./Board.ts"
import { Caller } from "./Caller.ts"
import type { Role } from "./chain.ts"
import { Claim, Claims, ClaimState, type NextOptions } from "./Claims.ts"
import { failAndRaise, label, readyFor, toTask } from "./internal.ts"

/** How long `next` looks before it answers none, and how often it looks again meanwhile. */
export interface ClaimsOptions {
  readonly wait?: Duration.Input
  readonly poll?: Duration.Input
}

/** The codes that mean another runner got there first; `next` moves on to the next task. */
const lost = new Set(["task_claimed", "task_waiting", "task_blocked", "task_finished", "task_assigned"])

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
          for (const ready of yield* readyFor(board, roles, projects)) {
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
        const task = yield* board.task(claim.task.id)
        return new ClaimState({ state: task.state, held: task.state === "claimed" && task.labels[label.claim] === claim.lease && claim.lease.startsWith(`${task.epoch}.`) })
      })

      const fail = Effect.fn("Claims.fail")(function*(claim: Claim, reason: string) {
        yield* failAndRaise(board, claim.task.id, reason)
      })

      const started = Effect.fn("Claims.started")(function*(claim: Claim, where: string) {
        yield* board.reply(claim.task.id, `started · ${caller.machine} · ${where}`)
      })

      return Claims.of({ next, renew, release, state, fail, started })
    }),
  )
