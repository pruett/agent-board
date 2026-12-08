/**
 * The owner's answers log: every `answer` this machine sends, one JSON line per step, under the
 * answer's response id. A line `sending` before the board call, then `sent` or `refused`; an id
 * with no `sent` line never reached the board, and `answer --id <id>` sends it again without
 * posting twice (the id is the reply's idempotency key on the board).
 */
import { homedir } from "node:os"
import { Effect, FileSystem, Path } from "effect"

/** A new response id: time-ordered, so the log and the board sort the same way. */
export const newResponseId = (): string => `r-${Bun.randomUUIDv7()}`

/** Where the log lives: `$XDG_STATE_HOME/agent-board/answers.jsonl`, else under `~/.local/state`. */
export const answersLogPath = (env: Record<string, string | undefined> = process.env) =>
  Path.Path.use((path) =>
    Effect.succeed(path.join(env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"), "agent-board", "answers.jsonl"))
  )

export interface AnswerLine {
  readonly id: string
  readonly task: string
  readonly step: "sending" | "sent" | "refused"
  readonly text?: string
  readonly reason?: string
}

/** Append one line; a log that cannot be written never stops the answer. */
export const logAnswer = (line: AnswerLine) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = yield* answersLogPath()
    yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 })
    yield* fs.writeFileString(file, JSON.stringify({ at: new Date().toISOString(), ...line }) + "\n", { flag: "a", mode: 0o600 })
  }).pipe(Effect.ignore)
