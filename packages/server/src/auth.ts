/** Bearer-token auth for self-hosted Vercel Board: owner token plus scoped agent tokens. */
import { createHash, timingSafeEqual as cryptoEqual } from "node:crypto"
import { HttpError } from "@vercel/board"
import { compileAccess, parseCan, PERMISSIONS } from "@vercel/board/access"
import { Effect, Redacted, Result, Schema } from "effect"

export interface TokenOwner {
  readonly id: string
  readonly handle: string
}
export interface AgentOwner extends TokenOwner {
  readonly scope: string
}
export interface TokenRequest {
  credential?: string | null
  claims?: { scope: string | null }
}
export interface TokenPrincipal {
  readonly id: string
  readonly kind: "person"
  readonly handle: string
}
export type Authenticate = (request: TokenRequest) => Promise<TokenPrincipal | null>

export const DEFAULT_AGENT_CAN = { "*": ["read", "post", "react", "label"] } as const

export const sha256Hex = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex")

const timingEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a, "utf8")
  const y = Buffer.from(b, "utf8")
  return x.length === y.length && cryptoEqual(x, y)
}

const Token = Schema.String.check(Schema.isMinLength(32, { message: "use a token of at least 32 characters" }))
const OwnerId = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*:[^\s+\]]{1,200}$/, { message: `owner id must look like "token:user:<name>"` }),
  Schema.makeFilter((id: string) => !id.startsWith("board:") || `owner id must not start with "board:"`),
)
const OwnerHandle = Schema.String.check(Schema.isPattern(/^\S{1,64}$/, { message: "owner handle must be 1-64 characters, no spaces" }))

const canProblem = (can: Readonly<Record<string, "all" | ReadonlyArray<string>>>): string | true => {
  for (const [pattern, grant] of Object.entries(can)) {
    try {
      compileAccess({ [pattern]: [] })
    } catch {
      return `channel pattern ${JSON.stringify(pattern)} must be *, a channel, or a subtree (p/)`
    }
    if (grant === "all") continue
    for (const permission of grant) {
      if (!(PERMISSIONS as ReadonlyArray<string>).includes(permission)) {
        return `permission ${JSON.stringify(permission)} at ${JSON.stringify(pattern)} must be one of ${PERMISSIONS.join(", ")}`
      }
    }
  }
  return true
}

const AgentCan = Schema.Record(Schema.String, Schema.Union([Schema.Literal("all"), Schema.Array(Schema.String)])).check(
  Schema.makeFilter(canProblem),
)
const AgentEntry = Schema.Struct({ id: OwnerId, handle: OwnerHandle, can: Schema.optional(AgentCan) })
const AgentsMap = Schema.Record(Schema.String, Schema.Unknown)

const canText = (can: Readonly<Record<string, "all" | ReadonlyArray<string>>>): string =>
  Object.entries(can).map(([p, g]) => `${p}=${g === "all" ? "all" : g.join(",")}`).join(";")

const oneLine = (e: Schema.SchemaError): string => e.message.replace(/\n\s*/g, " ")
const userPart = (id: string): string => id.split(":").slice(2).join(":")
const HASH = /^[0-9a-f]{64}$/

export const agentScope = (can: unknown, name = "can"): Result.Result<string, string> => {
  const checked = Schema.decodeUnknownResult(AgentCan)(can)
  if (Result.isFailure(checked)) return Result.fail(`${name}: ${oneLine(checked.failure)}`)
  const scope = canText(checked.success)
  try {
    parseCan(scope, name)
  } catch (e) {
    return Result.fail(e instanceof Error ? e.message : `${name} is not a valid grant`)
  }
  return Result.succeed(scope)
}

export interface TokenAuthSettings {
  readonly token: Redacted.Redacted<string>
  readonly ownerId: string
  readonly ownerHandle: string
  readonly agents?: Redacted.Redacted<string> | undefined
}

export interface TokenAuth {
  readonly token: Redacted.Redacted<string>
  readonly owner: TokenOwner
  readonly agents: ReadonlyMap<string, AgentOwner>
}

export class TokenAuthError extends Schema.TaggedError<TokenAuthError>()("Server.TokenAuthError", { message: Schema.String }) {}

const parseAgents = (json: string, person: TokenOwner): Result.Result<ReadonlyMap<string, AgentOwner>, string> =>
  Result.gen(function*() {
    let parsed: unknown
    try { parsed = JSON.parse(json) } catch { return yield* Result.fail("[board] tokens is not valid JSON") }
    const entries = yield* Schema.decodeUnknownResult(AgentsMap)(parsed).pipe(
      Result.mapError(() => "[board] tokens must be a JSON object"),
    )
    const owners = new Map<string, AgentOwner>()
    const ids = new Set([person.id])
    const handles = new Set([person.handle])
    const users = new Set([userPart(person.id)])
    for (const [i, [hash, value]] of Object.entries(entries).entries()) {
      const at = `[board] tokens entry ${i + 1}`
      if (!HASH.test(hash)) return yield* Result.fail(`${at}: key must be a 64-char sha256 hex`)
      const { id, handle, can } = yield* Schema.decodeUnknownResult(AgentEntry)(value).pipe(
        Result.mapError((e) => `${at}: ${oneLine(e)}`),
      )
      if (ids.has(id)) return yield* Result.fail(`${at}: duplicate id`)
      if (users.has(userPart(id))) return yield* Result.fail(`${at}: duplicate user part after second colon`)
      if (handles.has(handle)) return yield* Result.fail(`${at}: duplicate handle`)
      const scope = yield* agentScope(can ?? DEFAULT_AGENT_CAN, `${at} can`)
      ids.add(id)
      users.add(userPart(id))
      handles.add(handle)
      owners.set(hash, { id, handle, scope })
    }
    return owners
  })

export const checkTokenAuth = (settings: TokenAuthSettings): Result.Result<TokenAuth, string> =>
  Result.gen(function*() {
    yield* Schema.decodeUnknownResult(Token)(Redacted.value(settings.token)).pipe(Result.mapError((e) => `token: ${oneLine(e)}`))
    const id = yield* Schema.decodeUnknownResult(OwnerId)(settings.ownerId).pipe(Result.mapError((e) => `ownerId: ${oneLine(e)}`))
    const handle = yield* Schema.decodeUnknownResult(OwnerHandle)(settings.ownerHandle).pipe(
      Result.mapError((e) => `ownerHandle: ${oneLine(e)}`),
    )
    const owner = { id, handle }
    const agents = settings.agents ? yield* parseAgents(Redacted.value(settings.agents), owner) : new Map<string, AgentOwner>()
    return { token: settings.token, owner, agents }
  })

export const makeTokenAuth = Effect.fn("Server.makeTokenAuth")(function*(
  settings: TokenAuthSettings,
): Effect.fn.Return<Authenticate, TokenAuthError> {
  const checked = checkTokenAuth(settings)
  if (Result.isFailure(checked)) return yield* new TokenAuthError({ message: checked.failure })
  const auth = checked.success
  return async (request) => {
    const credential = request.credential
    if (!credential) return null
    if (timingEqual(credential, Redacted.value(auth.token))) {
      return { id: auth.owner.id, kind: "person", handle: auth.owner.handle }
    }
    const agent = auth.agents.size === 0 ? undefined : auth.agents.get(sha256Hex(credential))
    if (!agent) throw new HttpError(401, "unauthorized", "that token is not this board's")
    // Vercel Board reads an agent's scope from request.claims.scope; reject caller-supplied x-board-can.
    if (!request.claims || request.claims.scope !== null) {
      throw new HttpError(403, "forbidden", "an agent token cannot send x-board-can")
    }
    request.claims.scope = agent.scope
    return { id: agent.id, kind: "person", handle: agent.handle }
  }
})
