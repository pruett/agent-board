/** Typed errors raised by the protocol. */
import { Schema } from "effect"

export class NotAllowed extends Schema.TaggedError<NotAllowed>()("Protocol.NotAllowed", {
  message: Schema.String,
}) {}

export class NoCurrentTask extends Schema.TaggedError<NoCurrentTask>()("Protocol.NoCurrentTask", {
  message: Schema.String,
}) {}

export class StaleVersion extends Schema.TaggedError<StaleVersion>()("Protocol.StaleVersion", {
  doc: Schema.String,
  expected: Schema.Number,
  current: Schema.Number,
  message: Schema.String,
}) {}

export class BoardError extends Schema.TaggedError<BoardError>()("Protocol.BoardError", {
  operation: Schema.String,
  reason: Schema.String,
  code: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return this.code ? `${this.operation} failed (${this.code}): ${this.reason}` : `${this.operation} failed: ${this.reason}`
  }
}

export type ProtocolError = NotAllowed | NoCurrentTask | StaleVersion | BoardError
