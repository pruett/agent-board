/**
 * A claim held by someone other than a runner: a bot working through the gateway has no runner, so
 * the gateway claims the task for it and records who holds the claim (the bot token's id) on the
 * task. Every later write on the task (done, fail, ask, wait, renew) is the holder's only while the
 * task is still claimed under that same claim; a lapsed claim, or the task claimed again since, is
 * no longer held.
 */
import { Effect, Option } from "effect"
import { Board, type BoardTask, type TaskId } from "./Board.ts"
import { Claim } from "./Claims.ts"
import type { BoardError } from "./errors.ts"
import { label, toTask } from "./internal.ts"

/** The holder and lease recorded on a task, when one is. */
const recorded = (task: BoardTask): Option.Option<{ readonly holder: string; readonly lease: string }> => {
  const value = task.labels[label.holder]
  if (value === undefined) return Option.none()
  const [holder = "", lease = ""] = value.split(" ")
  return holder === "" || lease === "" ? Option.none() : Option.some({ holder, lease })
}

/** Record `holder` as the one holding `claim`. */
export const recordHolder = (claim: Claim, holder: string): Effect.Effect<void, BoardError, Board> =>
  Board.use((board) => board.addLabels(claim.task.id, { [label.holder]: `${holder} ${claim.lease}` }))

/**
 * The claim `holder` holds on the task now: the task is claimed, under the claim recorded for this
 * holder, at the task's current epoch. None otherwise (another holder, a runner's claim, a lapsed
 * or finished one).
 */
export const heldBy = (id: TaskId, holder: string): Effect.Effect<Option.Option<Claim>, BoardError, Board> =>
  Effect.gen(function*() {
    const board = yield* Board
    const task = yield* board.task(id)
    const mine = recorded(task)
    if (Option.isNone(mine) || mine.value.holder !== holder || task.state !== "claimed") return Option.none()
    const lease = mine.value.lease
    if (task.labels[label.claim] !== lease || !lease.startsWith(`${task.epoch}.`)) return Option.none()
    return Option.some(new Claim({ task: yield* toTask("held", task), lease }))
  })

/** Who holds the task's claim now, by `recordHolder`, when the task is claimed under it. */
export const holderOf = (task: BoardTask): Option.Option<string> =>
  recorded(task).pipe(
    Option.filter(({ lease }) => task.state === "claimed" && task.labels[label.claim] === lease && lease.startsWith(`${task.epoch}.`)),
    Option.map(({ holder }) => holder),
  )
