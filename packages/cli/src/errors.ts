/** CLI error types and JSON error formatter. */
import { Schema } from "effect"
import type { ProtocolError } from "@agent-board/protocol"

export class Refused extends Schema.TaggedError<Refused>()("Cli.Refused", {
  message: Schema.String,
  reason: Schema.optionalKey(Schema.String),
}) {}

export class Usage extends Schema.TaggedError<Usage>()("Cli.Usage", {
  message: Schema.String,
}) {}

export const refused = (e: ProtocolError): Refused => {
  switch (e._tag) {
    case "Protocol.NotAllowed":
      return new Refused({ reason: "NotAllowed", message: e.message })
    case "Protocol.NoCurrentTask":
      return new Refused({ reason: "NoCurrentTask", message: e.message })
    case "Protocol.StaleVersion":
      return new Refused({ reason: "StaleVersion", message: e.message })
    case "Protocol.BoardError":
      return new Refused({ reason: e.code ?? "BoardError", message: e.message })
  }
}

export const errorJson = (tag: string, reason: string): string => JSON.stringify({ error: { tag, reason } })
