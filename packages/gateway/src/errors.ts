/** Gateway error types shared by HTTP `/v1/*` and MCP `/mcp`. */
import { Schema } from "effect"

export class BadInput extends Schema.TaggedError<BadInput>()("Gateway.BadInput", { message: Schema.String }) {}
export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Gateway.Unauthorized", { message: Schema.String }) {}
export class Refused extends Schema.TaggedError<Refused>()("Gateway.Refused", {
  reason: Schema.String,
  message: Schema.String,
}) {}
export class Conflict extends Schema.TaggedError<Conflict>()("Gateway.Conflict", {
  code: Schema.optionalKey(Schema.String),
  message: Schema.String,
}) {}
export class RateLimited extends Schema.TaggedError<RateLimited>()("Gateway.RateLimited", {
  retryAfterSeconds: Schema.Number,
  message: Schema.String,
}) {}
export class Unavailable extends Schema.TaggedError<Unavailable>()("Gateway.Unavailable", { message: Schema.String }) {}

export const VerbErrors = [Refused, Conflict, RateLimited, Unavailable] as const
export type VerbError = Refused | Conflict | RateLimited | Unavailable
export type GatewayError = BadInput | Unauthorized | VerbError

export const statusOf = (e: GatewayError): number => {
  switch (e._tag) {
    case "Gateway.BadInput": return 400
    case "Gateway.Unauthorized": return 401
    case "Gateway.Refused": return 403
    case "Gateway.Conflict": return 409
    case "Gateway.RateLimited": return 429
    case "Gateway.Unavailable": return 502
  }
}
