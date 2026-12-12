/** Unified direct-or-remote verb dispatch using Effect HttpClient in remote mode. */
import { Effect, Option, Redacted, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import type { Board, Caller, ProtocolError } from "@agent-board/protocol"
import { type VerbName, verbs } from "@agent-board/gateway/verbs"
import { directLayer, loadCaller, loadConnection, type RemoteConnection } from "./config.ts"
import { Refused, refused } from "./errors.ts"

const GatewayErrorBody = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
})

export const callRemote = Effect.fn("Cli.callRemote")(function*<V extends VerbName>(
  conn: RemoteConnection,
  verb: V,
  input: (typeof verbs)[V]["payload"]["Type"],
): Effect.fn.Return<(typeof verbs)[V]["success"]["Type"], Refused> {
  const client = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer))
  const request = yield* HttpClientRequest.post(`${conn.url}/v1/${verb}`).pipe(
    HttpClientRequest.bearerToken(Redacted.value(conn.token)),
    HttpClientRequest.acceptJson,
    HttpClientRequest.bodyJson(input),
    Effect.mapError((e) => new Refused({ reason: "Unavailable", message: String(e) })),
  )
  const response = yield* client.execute(request).pipe(
    Effect.mapError((e) => new Refused({ reason: "Unavailable", message: `could not reach gateway ${conn.url}: ${e.message}` })),
  )
  const body = yield* response.json.pipe(
    Effect.mapError(() => new Refused({ reason: "Unavailable", message: `gateway returned HTTP ${response.status} with non-JSON body` })),
  )
  if (response.status >= 400) {
    const err = Schema.decodeUnknownOption(GatewayErrorBody)(body)
    const info = Option.getOrUndefined(err)
    return yield* new Refused({
      reason: info?.reason ?? info?._tag ?? `HTTP_${response.status}`,
      message: `${verb} refused: ${info?.message ?? `HTTP ${response.status}`}`,
    })
  }
  const spec = verbs[verb]
  return yield* Schema.decodeUnknownEffect(spec.success as Schema.Codec<(typeof verbs)[V]["success"]["Type"]>)(body).pipe(
    Effect.mapError((e) => new Refused({ reason: "DecodeError", message: `unexpected gateway response for ${verb}: ${e.message}` })),
  )
})

export const runVerb = Effect.fn("Cli.runVerb")(function*<V extends VerbName>(
  verb: V,
  remoteInput: (typeof verbs)[V]["payload"]["Type"],
  local: Effect.Effect<(typeof verbs)[V]["success"]["Type"], ProtocolError, Board | Caller>,
): Effect.fn.Return<(typeof verbs)[V]["success"]["Type"], Refused> {
  const conn = yield* loadConnection()
  if (conn.mode === "remote") return yield* callRemote(conn, verb, remoteInput)
  const caller = yield* loadCaller()
  return yield* local.pipe(Effect.provide(directLayer(conn, caller)), Effect.mapError(refused))
})
