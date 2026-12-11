/**
 * The gateway's HTTP API, generated from the verb table: `POST /v1/<verb>` with the verb's input as
 * the JSON body and its output as the JSON answer, behind bot-token auth; and `GET /healthz`. Shared
 * by the server and any client (the CLI's remote mode derives an HttpApiClient from it).
 */
import { Effect, Schema, SchemaIssue } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSecurity } from "effect/http-api"
import { BadInput, Unauthorized, VerbErrors } from "./errors.ts"
import { HttpServerRequest } from "effect/http"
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

/** Answers input the verb's schema refuses with `BadInput` (400, JSON) instead of HttpApi's empty 400. */
export class BadInputs extends HttpApiMiddleware.Service<BadInputs>()("@agent-board/gateway/BadInputs", {
  error: BadInput,
}) {}

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1()

/** Past this, a message is cut: a schema's own words can repeat what was sent. */
const MAX_MESSAGE = 500

/**
 * What a verb's schema refused, by field: `to: Missing key; role: Unexpected key`. A field the verb
 * doesn't know is named only when the input is refused anyway, so a bot that misspelled a field
 * (`role` for `to`) sees both halves.
 */
export const describeBadInput = (verb: string, issue: SchemaIssue.Issue, sent?: unknown, known: ReadonlyArray<string> = []): string => {
  const parts = formatIssues(issue).issues.map((i) => {
    const path = (i.path ?? []).map((s) => String(typeof s === "object" ? s.key : s)).join(".")
    return path === "" ? i.message : `${path}: ${i.message}`
  })
  if (typeof sent === "object" && sent !== null && !Array.isArray(sent)) {
    for (const key of Object.keys(sent).slice(0, 20)) {
      if (!known.includes(key)) parts.push(`${key.slice(0, 40)}: not a field of ${verb}`)
    }
  }
  const fields = known.length === 0 ? "" : ` (its fields: ${known.join(", ")})`
  const message = `bad input for ${verb}${fields}: ${parts.join("; ")}`
  return message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}…` : message
}

const fieldsOf = (payload: unknown): ReadonlyArray<string> => Object.keys((payload as { readonly fields?: object } | undefined)?.fields ?? {})

/** `BadInputs` for the verbs: a request the schema refuses fails with `BadInput`, naming the fields. */
export const BadInputsLive = HttpApiMiddleware.layerSchemaErrorTransform(BadInputs, (error, { endpoint }) =>
  // What comes back out (Body, ResponseHeaders) is the gateway's fault, not the bot's: left as it was.
  error.kind === "Body" || error.kind === "ResponseHeaders" ? Effect.fail(error) : Effect.gen(function*() {
    const name = endpoint.identifier
    const verb = verbList.find((v) => v.name === name)
    const request = yield* HttpServerRequest.HttpServerRequest
    // The body was read once to decode it; the request keeps what it read.
    const sent: unknown = yield* request.json.pipe(Effect.orElseSucceed(() => undefined))
    return yield* new BadInput({ message: describeBadInput(name, error.cause.issue, sent, fieldsOf(verb?.payload)) })
  }))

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
  .middleware(BadInputs)
  .middleware(BotAuth)

/** Whether the gateway is up; needs no token and says nothing about the board. */
export const HealthGroup = HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("healthz", "/healthz", { success: Schema.Struct({ ok: Schema.Literal(true) }) }),
)

/** Everything the gateway serves: /v1/* and /healthz, nothing else. */
export const GatewayApi = HttpApi.make("agent-board-gateway").add(VerbsGroup, HealthGroup)
