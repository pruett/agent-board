/**
 * What a gateway call can end with besides its result, each with its HTTP status. The same errors
 * are the verbs' failures for every front end (the HTTP API here, MCP in PR 3). No message quotes a
 * token or what the bot sent.
 */
import { Schema } from "effect"

/**
 * What the bot sent doesn't fit the verb's input: `message` names each field and why (a missing or
 * misspelled field, a wrong type, text too long). Never part of a verb's own failures: the API
 * answers it before the verb runs.
 */
export class BadInput extends Schema.TaggedError<BadInput>()("BadInput", {
  message: Schema.String,
}, { httpApiStatus: 400 }) {}

/** No bot token, or one this board doesn't know, or a revoked one. */
export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {
  message: Schema.String,
}, { httpApiStatus: 401 }) {}

/** The bot's role may not do this, or not here (another project, main, a task it doesn't hold, or one that isn't there). */
export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  /** NotAllowed, NoCurrentTask, OutOfScope or NotHeld. */
  reason: Schema.String,
  message: Schema.String,
}, { httpApiStatus: 403 }) {}

/** The board refused what was asked (a task in the wrong state, text that doesn't fit). */
export class Conflict extends Schema.TaggedError<Conflict>()("Conflict", {
  code: Schema.optionalKey(Schema.String),
  message: Schema.String,
}, { httpApiStatus: 409 }) {}

/** Too many calls from this token: wait `retryAfterSeconds`. */
export class RateLimited extends Schema.TaggedError<RateLimited>()("RateLimited", {
  retryAfterSeconds: Schema.Number,
  message: Schema.String,
}, { httpApiStatus: 429 }) {}

/** The board could not be reached, or failed. */
export class Unavailable extends Schema.TaggedError<Unavailable>()("Unavailable", {
  message: Schema.String,
}, { httpApiStatus: 502 }) {}

/** Every error a verb's handler can fail with. */
export const VerbErrors = [Refused, Conflict, RateLimited, Unavailable] as const
export type VerbError = Refused | Conflict | RateLimited | Unavailable
