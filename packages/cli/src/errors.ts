/**
 * How a command ends badly: one sentence on stderr and a non-zero exit. A refusal (the board, the
 * chain or a bad value said no) exits 1; a usage error (bad arguments) exits 2.
 */
import { Runtime, Schema } from "effect"
import type { BoardError, NoCurrentTask, NotAllowed, UnknownSetting } from "@agent-board/protocol"

/** The command was refused; `message` is the sentence printed. */
export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  message: Schema.String,
  /** What refused it, when it came from the protocol: NotAllowed, NoCurrentTask, UnknownSetting, BoardError. */
  reason: Schema.optionalKey(Schema.String),
}) {
  readonly [Runtime.errorExitCode] = 1
}

/** The arguments were wrong; `message` says how. */
export class Usage extends Schema.TaggedError<Usage>()("Usage", { message: Schema.String }) {
  readonly [Runtime.errorExitCode] = 2
}

/** A protocol error as one sentence. */
export const reasonOf = (error: NotAllowed | NoCurrentTask | BoardError | UnknownSetting): string => {
  switch (error._tag) {
    case "NotAllowed":
      return `${error.verb} refused: ${error.reason}`
    case "NoCurrentTask":
      return `${error.verb} refused: ${error.reason}`
    case "UnknownSetting":
      return `${error.key} refused: ${error.reason}`
    case "BoardError":
      return `the board refused ${error.operation}: ${error.reason}`
  }
}

/** Any protocol error as a refusal. */
export const refused = (error: NotAllowed | NoCurrentTask | BoardError | UnknownSetting): Refused =>
  new Refused({ message: reasonOf(error), reason: error._tag })

/** An error as the one JSON object `--json` prints on stderr. */
export const errorJson = (tag: string, reason: string): string => JSON.stringify({ error: { tag, reason } })
