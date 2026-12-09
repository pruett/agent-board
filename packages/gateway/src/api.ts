/**
 * The gateway's HTTP API, generated from the verb table: `POST /v1/<verb>` with the verb's input as
 * the JSON body and its output as the JSON answer, behind bot-token auth; and `GET /healthz`. Shared
 * by the server and any client (the CLI's remote mode derives an HttpApiClient from it).
 */
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSecurity } from "effect/http-api"
import { Unauthorized, VerbErrors } from "./errors.ts"
import { Session, verbList } from "./verbs.ts"

/** Signs the bot in from its bearer token and provides the call's Session. */
export class BotAuth extends HttpApiMiddleware.Service<BotAuth, { provides: Session; requires: never }>()(
  "@agent-board/gateway/BotAuth",
  {
    requiredForClient: true,
    security: { bearer: HttpApiSecurity.bearer },
    error: Unauthorized,
  },
) {}

/** The path a verb is served at. */
export const verbPath = (name: string): `/v1/${string}` => `/v1/${name}`

/** One endpoint per verb, from its table entry. */
const endpoints = verbList.map((v) =>
  HttpApiEndpoint.post(v.name, verbPath(v.name), { payload: v.payload, success: v.success, error: VerbErrors })
)

/** The verbs, as one group behind bot-token auth. */
export const VerbsGroup = HttpApiGroup.make("verbs")
  // The table is the source of the endpoints' types; the group sees them as a list.
  .add(...(endpoints as unknown as [typeof endpoints[number], ...Array<typeof endpoints[number]>]))
  .middleware(BotAuth)

/** Whether the gateway is up; needs no token and says nothing about the board. */
export const HealthGroup = HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("healthz", "/healthz", { success: Schema.Struct({ ok: Schema.Literal(true) }) }),
)

/** Everything the gateway serves: /v1/* and /healthz, nothing else. */
export const GatewayApi = HttpApi.make("agent-board-gateway").add(VerbsGroup, HealthGroup)
