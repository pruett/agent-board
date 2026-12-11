/**
 * Per-bot tokens: each token stands for one bot with a fixed role (a lead or a contributor; or the owner, with no project),
 * project and machine name, set when the owner issues it. The gateway resolves a bearer
 * token to a `Caller` from the record alone, so a bot never claims its own role.
 *
 * A token is `abt_` and 43 base64url characters (256 random bits). Only its sha256 is stored, with
 * an id, a label, when it was made and last used, and when it was revoked; the plaintext is handed
 * back once, Redacted, when it is issued or rotated, and is never in an error or a log line.
 *
 * Where records live is a `BotTokenStore`: in memory for tests, or a table in the board's Postgres
 * (`@agent-board/bot-tokens/postgres`).
 */
import { Clock, Context, Effect, Layer, Option, Redacted, Schema } from "effect"
import * as Crypto from "effect/crypto/Digest"
import { Caller, type Role } from "@agent-board/protocol"

/**
 * The roles a stored token record may name. Older records may name the orchestrator; such a token is
 * never issued now, and the gateway refuses it (`isServedRole`).
 */
export const storedRoles = ["orchestrator", "lead", "implementer", "reviewer", "researcher", "owner"] as const satisfies ReadonlyArray<Role>
export const BotRole = Schema.Literals(storedRoles)
export type BotRole = typeof BotRole.Type

/**
 * The roles a token is issued for, and the gateway serves: a lead and the contributors (bots, each in
 * one project), and the owner (no project), whose token only files requests and edits the rules doc
 * over the gateway. Never the orchestrator, whose work is in main, which stays local.
 */
export const botRoles = ["lead", "implementer", "reviewer", "researcher", "owner"] as const satisfies ReadonlyArray<BotRole>

/** Whether the gateway serves a token with this role: a lead, a contributor or the owner. */
export const isServedRole = (role: Role): boolean => (botRoles as ReadonlyArray<Role>).includes(role)

/** Why a token for this role is never issued nor served, or none when it is. */
export const unservedReason = (role: string): string | undefined =>
  role === "orchestrator"
    ? "a bot token can't be the orchestrator's: cloud bots are leads and contributors, and the orchestrator's work is in main, which stays local"
    : undefined

/** The prefix every bot token starts with, so a scanner (and a person) can tell one apart. */
export const tokenPrefix = "abt_"

const tokenShape = /^abt_[A-Za-z0-9_-]{43}$/
const projectShape = /^[a-z0-9][a-z0-9-]*$/
const machineShape = /^[a-z0-9][a-z0-9-]{0,39}$/
const idShape = /^bt_[0-9a-f]{12}$/

/** What the store keeps for one token: everything but the plaintext. */
export type StoredBotToken = {
  readonly id: string
  /** sha256 of the token, 64 lowercase hex characters. */
  readonly hash: string
  readonly label: string
  readonly role: BotRole
  /** None for an owner token (and an older orchestrator record); every bot token has one. */
  readonly project: Option.Option<string>
  readonly machine: string
  readonly created: Date
  readonly lastUsed: Option.Option<Date>
  readonly revoked: Option.Option<Date>
}

/** One token as `list` shows it: the record without its hash. */
export type BotToken = Omit<StoredBotToken, "hash">

/** A token just issued or rotated: its record, and the plaintext, shown once. */
export type IssuedBotToken = { readonly token: BotToken; readonly plaintext: Redacted.Redacted<string> }

/** Who a bearer token stands for: its id (for logs) and the Caller its record fixes. */
export type ResolvedBot = { readonly tokenId: string; readonly label: string; readonly caller: Caller["Service"] }

/** The store failed (the database is down, a query failed); `message` holds no token. */
export class BotTokenStoreError extends Schema.TaggedError<BotTokenStoreError>()("BotTokenStoreError", { message: Schema.String }) {}

/** A bearer token that is not a live bot token: unknown (or not one at all), or revoked. */
export class BotTokenRefused extends Schema.TaggedError<BotTokenRefused>()("BotTokenRefused", {
  reason: Schema.Literals(["unknown", "revoked"]),
  /** The token's id when it is known (revoked), for the log. */
  tokenId: Schema.optionalKey(Schema.String),
}) {
  override get message() {
    return this.reason === "revoked" ? `bot token ${this.tokenId} is revoked` : "not a bot token this board knows"
  }
}

/** No token has this id. */
export class BotTokenNotFound extends Schema.TaggedError<BotTokenNotFound>()("BotTokenNotFound", { id: Schema.String }) {
  override get message() {
    return `no bot token ${this.id}; agent-board token list shows them`
  }
}

/** The token was revoked: it can't be rotated, and revoking it again changes nothing. */
export class BotTokenRevoked extends Schema.TaggedError<BotTokenRevoked>()("BotTokenRevoked", { id: Schema.String }) {
  override get message() {
    return `bot token ${this.id} is revoked; issue a new one with agent-board token new`
  }
}

/** What `issue` was given does not make a token: `message` says which value and why. */
export class InvalidBotToken extends Schema.TaggedError<InvalidBotToken>()("InvalidBotToken", { message: Schema.String }) {}

/**
 * Where bot token records live. Each method touches one record; none sees a plaintext token.
 * `setHash` and `revoke` change only a token that is not revoked, and say whether they did.
 */
export class BotTokenStore extends Context.Service<BotTokenStore, {
  readonly insert: (token: StoredBotToken) => Effect.Effect<void, BotTokenStoreError>
  readonly list: Effect.Effect<ReadonlyArray<StoredBotToken>, BotTokenStoreError>
  readonly byId: (id: string) => Effect.Effect<Option.Option<StoredBotToken>, BotTokenStoreError>
  readonly byHash: (hash: string) => Effect.Effect<Option.Option<StoredBotToken>, BotTokenStoreError>
  readonly setHash: (id: string, hash: string) => Effect.Effect<boolean, BotTokenStoreError>
  readonly revoke: (id: string, at: Date) => Effect.Effect<boolean, BotTokenStoreError>
  readonly touch: (id: string, at: Date) => Effect.Effect<void, BotTokenStoreError>
}>()("@agent-board/bot-tokens/BotTokenStore") {
  /** A store in this process's memory: for tests. Each layer build starts empty. */
  static readonly layerMemory: Layer.Layer<BotTokenStore> = Layer.sync(BotTokenStore, () => {
    const rows = new Map<string, StoredBotToken>()
    const find = (pred: (t: StoredBotToken) => boolean) => Effect.sync(() => Option.fromNullishOr([...rows.values()].find(pred)))
    const update = (id: string, change: (t: StoredBotToken) => StoredBotToken) =>
      Effect.sync(() => {
        const row = rows.get(id)
        if (row === undefined || Option.isSome(row.revoked)) return false
        rows.set(id, change(row))
        return true
      })
    return BotTokenStore.of({
      insert: (token) => Effect.sync(() => void rows.set(token.id, token)),
      list: Effect.sync(() => [...rows.values()]),
      byId: (id) => Effect.sync(() => Option.fromNullishOr(rows.get(id))),
      byHash: (hash) => find((t) => t.hash === hash),
      setHash: (id, hash) => update(id, (t) => ({ ...t, hash })),
      revoke: (id, at) => update(id, (t) => ({ ...t, revoked: Option.some(at) })),
      touch: (id, at) =>
        Effect.sync(() => {
          const row = rows.get(id)
          if (row !== undefined) rows.set(id, { ...row, lastUsed: Option.some(at) })
        }),
    })
  })
}

/** sha256 of a token as 64 lowercase hex characters: the only form a token is stored in. */
export const hashBotToken = (token: string): Effect.Effect<string> =>
  Effect.gen(function*() {
    const digest = yield* Crypto.Digest
    return yield* digest.digestHex(Crypto.sha256, new TextEncoder().encode(token))
  }).pipe(Effect.provide(Crypto.layerWebCrypto))

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")

/** A new plaintext token: `abt_` and 256 random bits. */
const newPlaintext = (): string => tokenPrefix + base64url(crypto.getRandomValues(new Uint8Array(32)))

/** A new token id: `bt_` and 12 hex characters. Not secret; it names the token in lists and logs. */
const newId = (): string => `bt_${hex(crypto.getRandomValues(new Uint8Array(6)))}`

/** Whether a string looks like a token id, so a command can refuse a typo before the store. */
export const isBotTokenId = (id: string): boolean => idShape.test(id)

const now = Effect.map(Clock.currentTimeMillis, (ms) => new Date(Number(ms)))

/** What the owner gives to issue a token. */
export type IssueOptions = {
  readonly role: string
  readonly project?: string | undefined
  readonly machine: string
  readonly label?: string | undefined
}

/** The record without its hash. */
const publicOf = ({ hash: _, ...token }: StoredBotToken): BotToken => token

/** The checked role, project and machine, or why not. */
const checkIssue = (o: IssueOptions): Effect.Effect<{ role: BotRole; project: Option.Option<string>; machine: string; label: string }, InvalidBotToken> =>
  Effect.gen(function*() {
    const invalid = (message: string) => Effect.fail(new InvalidBotToken({ message }))
    const unserved = unservedReason(o.role)
    if (unserved !== undefined) return yield* invalid(unserved)
    if (!(botRoles as ReadonlyArray<string>).includes(o.role)) return yield* invalid(`role must be one of ${botRoles.join(", ")}`)
    const role = o.role as BotRole
    const project = o.project === undefined || o.project === "" ? Option.none<string>() : Option.some(o.project)
    if (role === "owner" && Option.isSome(project)) return yield* invalid("an owner token works in no project: drop --project")
    if (role !== "owner" && Option.isNone(project)) return yield* invalid(`a ${role} works in one project: give --project`)
    if (Option.isSome(project) && !projectShape.test(project.value)) {
      return yield* invalid("project must be lowercase letters, digits and -")
    }
    if (!machineShape.test(o.machine)) return yield* invalid("machine must be 1-40 lowercase letters, digits or -")
    const label = (o.label ?? `${role}${Option.match(project, { onNone: () => "", onSome: (p) => ` ${p}` })} on ${o.machine}`).trim()
    if (label === "" || label.length > 100 || /[\r\n]/.test(label)) return yield* invalid("label must be one line of 1-100 characters")
    return { role, project, machine: o.machine, label }
  })

/**
 * Issue a token: store its record and hash, and hand back the plaintext once. `beforeStore` runs
 * with the new token before anything is stored (the CLI writes it to 1Password there), so a
 * failure there leaves no record behind.
 */
export const issue = Effect.fn("BotTokens.issue")(function*<E = never, R = never>(
  o: IssueOptions,
  beforeStore?: (issued: IssuedBotToken) => Effect.Effect<void, E, R>,
) {
  const checked = yield* checkIssue(o)
  const store = yield* BotTokenStore
  const plaintext = newPlaintext()
  const record: StoredBotToken = {
    id: newId(),
    hash: yield* hashBotToken(plaintext),
    ...checked,
    created: yield* now,
    lastUsed: Option.none(),
    revoked: Option.none(),
  }
  const issued: IssuedBotToken = { token: publicOf(record), plaintext: Redacted.make(plaintext) }
  if (beforeStore) yield* beforeStore(issued)
  yield* store.insert(record)
  return issued
})

/** Every token, revoked ones too, oldest first. */
export const list = Effect.gen(function*() {
  const store = yield* BotTokenStore
  const rows = yield* store.list
  return [...rows].sort((a, b) => a.created.getTime() - b.created.getTime() || a.id.localeCompare(b.id)).map(publicOf)
}).pipe(Effect.withSpan("BotTokens.list"))

/** The live record for an id, or why there is none. */
const live = (id: string) =>
  Effect.gen(function*() {
    const store = yield* BotTokenStore
    const row = yield* store.byId(id)
    if (Option.isNone(row)) return yield* new BotTokenNotFound({ id })
    if (Option.isSome(row.value.revoked)) return yield* new BotTokenRevoked({ id })
    return row.value
  })

/**
 * Rotate a token: a new plaintext for the same id, role, project and machine. The old plaintext
 * stops working at once. `beforeStore` runs with the new plaintext before the store changes (the
 * CLI writes it to 1Password there), so a failure there leaves the old token working.
 */
export const rotate = Effect.fn("BotTokens.rotate")(function*<E = never, R = never>(
  id: string,
  beforeStore?: (issued: IssuedBotToken) => Effect.Effect<void, E, R>,
) {
  const store = yield* BotTokenStore
  const row = yield* live(id)
  const plaintext = newPlaintext()
  const issued: IssuedBotToken = { token: publicOf(row), plaintext: Redacted.make(plaintext) }
  if (beforeStore) yield* beforeStore(issued)
  if (!(yield* store.setHash(id, yield* hashBotToken(plaintext)))) return yield* new BotTokenRevoked({ id })
  return issued
})

/** Revoke a token: from now on it is refused. Its record stays, for `list` and the logs. */
export const revoke = Effect.fn("BotTokens.revoke")(function*(id: string) {
  const store = yield* BotTokenStore
  yield* live(id)
  if (!(yield* store.revoke(id, yield* now))) return yield* new BotTokenRevoked({ id })
  const row = yield* store.byId(id)
  return publicOf(Option.getOrThrow(row))
})

/**
 * Who a bearer token stands for, from its record alone: role, project and machine as issued, no
 * task (the gateway sets that per call, checked against the board). Unknown or revoked tokens are
 * refused. Notes the time as the token's last use.
 */
export const resolve = Effect.fn("BotTokens.resolve")(function*(bearer: Redacted.Redacted<string>) {
  const store = yield* BotTokenStore
  const credential = Redacted.value(bearer)
  // Hashed whatever its shape, so the lookup says nothing about any token.
  const hash = yield* hashBotToken(credential)
  if (!tokenShape.test(credential)) return yield* new BotTokenRefused({ reason: "unknown" })
  const row = yield* store.byHash(hash)
  if (Option.isNone(row)) return yield* new BotTokenRefused({ reason: "unknown" })
  const token = row.value
  if (Option.isSome(token.revoked)) return yield* new BotTokenRefused({ reason: "revoked", tokenId: token.id })
  yield* store.touch(token.id, yield* now)
  const caller: Caller["Service"] = { role: token.role, machine: token.machine, project: token.project, task: Option.none() }
  return { tokenId: token.id, label: token.label, caller } satisfies ResolvedBot
})

/** The Caller a resolved token stands for, as a layer for the protocol's verbs. */
export const callerLayer = (bot: ResolvedBot): Layer.Layer<Caller> => Caller.layer(bot.caller)
