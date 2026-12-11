/**
 * The errors a verb can end with. Every field is plain text a CLI can print as the reason.
 */
import { Schema } from "effect"

/** The caller's role may not use this verb; `reason` says why in one line. */
export class NotAllowed extends Schema.TaggedError<NotAllowed>()("NotAllowed", {
  role: Schema.String,
  verb: Schema.String,
  reason: Schema.String,
}) {}

/** The verb acts on the caller's current task, and the caller has none (no AGENT_BOARD_TASK in a session). */
export class NoCurrentTask extends Schema.TaggedError<NoCurrentTask>()("NoCurrentTask", {
  role: Schema.String,
  verb: Schema.String,
  reason: Schema.String,
}) {}

/** The setting key is not one of ours, or its value has the wrong shape. */
export class UnknownSetting extends Schema.TaggedError<UnknownSetting>()("UnknownSetting", {
  key: Schema.String,
  reason: Schema.String,
}) {}

/**
 * The board refused or failed a call; `operation` names the board call, `reason` is its message.
 * `code` and `status` are VB's own (`task_claimed`, 409) when the board answered with an error.
 */
export class BoardError extends Schema.TaggedError<BoardError>()("BoardError", {
  operation: Schema.String,
  reason: Schema.String,
  code: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/**
 * A write to a board document (a project's PRD, the org rules doc) named a version that is no longer
 * current: someone wrote since. `reason` says to re-read and retry.
 */
export class StaleVersion extends Schema.TaggedError<StaleVersion>()("StaleVersion", {
  doc: Schema.String,
  read: Schema.Number,
  current: Schema.Number,
  reason: Schema.String,
}) {}

/** What any talking verb can fail with. */
export type ProtocolError = NotAllowed | NoCurrentTask | BoardError
