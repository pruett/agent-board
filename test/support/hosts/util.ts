/** Helpers for the host tests. */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Duration, Effect, Schedule } from "effect"

/** A fresh, empty directory under the system temp dir. */
export const tempDir = (prefix: string) => mkdtempSync(join(tmpdir(), `${prefix}-`))

/** Repeats `effect` every 50 ms until `done` holds, for at most `within`. */
export const pollUntil = <A, E, R>(effect: Effect.Effect<A, E, R>, done: (a: A) => boolean, within: Duration.Input = "5 seconds") =>
  effect.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("50 millis") }),
    Effect.timeout(within),
  )

/** Whether a process with this pid exists. */
export const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Whether any live process is left in the group this pid leads (zombies awaiting their parent don't count). */
export const groupAlive = (pid: number) => {
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}
