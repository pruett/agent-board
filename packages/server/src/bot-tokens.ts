/** Per-bot tokens (`abt_…`, stored sha256-hashed in Postgres) resolving a bearer token to a fixed Caller. */
import { randomBytes } from "node:crypto"
import { Clock, Context, Effect, Layer, Option, Redacted, Schema, type Scope } from "effect"
import pg, { type QueryResult } from "pg"
import { AgentName, type CallerInfo, PhaseName, phaseRole, Role, type Role as RoleType } from "@agent-board/protocol"
import { sha256Hex } from "./auth.ts"

export const botRoles = ["builder", "verifier", "reviewer", "owner"] as const satisfies ReadonlyArray<RoleType>
export type BotRole = (typeof botRoles)[number]
export const isServedRole = (role: string): role is BotRole => (botRoles as ReadonlyArray<string>).includes(role)

export const tokenPrefix = "abt_"
const tokenShape = /^abt_[A-Za-z0-9_-]{43}$/
const projectShape = /^[a-z0-9][a-z0-9-]*$/
const machineShape = /^[a-z0-9][a-z0-9-]{0,39}$/
const idShape = /^bt_[0-9a-f]{12}$/
export const isBotTokenId = (id: string): boolean => idShape.test(id)

export interface StoredBotToken {
  readonly id: string
  readonly hash: string
  readonly label: string
  readonly role: RoleType
  readonly project?: string | undefined
  readonly phase?: string | undefined
  readonly agent?: string | undefined
  readonly machine: string
  readonly created: Date
  readonly lastUsed?: Date | undefined
  readonly revoked?: Date | undefined
}

export type BotToken = Omit<StoredBotToken, "hash">
export interface IssuedBotToken {
  readonly token: BotToken
  readonly plaintext: Redacted.Redacted<string>
}
export interface ResolvedBot {
  readonly tokenId: string
  readonly label: string
  readonly caller: CallerInfo
}

export class BotTokenStoreError extends Schema.TaggedError<BotTokenStoreError>()("Server.BotTokenStoreError", { message: Schema.String }) {}
export class InvalidBotToken extends Schema.TaggedError<InvalidBotToken>()("Server.InvalidBotToken", { message: Schema.String }) {}
export class BotTokenNotFound extends Schema.TaggedError<BotTokenNotFound>()("Server.BotTokenNotFound", { id: Schema.String }) {
  override get message() { return `no bot token ${this.id}` }
}
export class BotTokenRevoked extends Schema.TaggedError<BotTokenRevoked>()("Server.BotTokenRevoked", { id: Schema.String }) {
  override get message() { return `bot token ${this.id} is revoked` }
}
export class BotTokenRefused extends Schema.TaggedError<BotTokenRefused>()("Server.BotTokenRefused", {
  reason: Schema.Literals(["unknown", "revoked"]),
  tokenId: Schema.optionalKey(Schema.String),
}) {
  override get message() { return this.reason === "revoked" ? `bot token ${this.tokenId} is revoked` : "unknown bot token" }
}

export class BotTokenStore extends Context.Service<BotTokenStore, {
  readonly insert: (token: StoredBotToken) => Effect.Effect<void, BotTokenStoreError>
  readonly list: () => Effect.Effect<ReadonlyArray<StoredBotToken>, BotTokenStoreError>
  readonly byId: (id: string) => Effect.Effect<Option.Option<StoredBotToken>, BotTokenStoreError>
  readonly byHash: (hash: string) => Effect.Effect<Option.Option<StoredBotToken>, BotTokenStoreError>
  readonly setHash: (id: string, hash: string) => Effect.Effect<boolean, BotTokenStoreError>
  readonly revoke: (id: string, at: Date) => Effect.Effect<boolean, BotTokenStoreError>
  readonly touch: (id: string, at: Date) => Effect.Effect<void, BotTokenStoreError>
}>()("@agent-board/server/BotTokenStore") {
  static readonly memoryLayer: Layer.Layer<BotTokenStore> = Layer.sync(BotTokenStore, () => {
    const rows = new Map<string, StoredBotToken>()
    const update = (id: string, fn: (t: StoredBotToken) => StoredBotToken) =>
      Effect.sync(() => {
        const row = rows.get(id)
        if (!row || row.revoked) return false
        rows.set(id, fn(row))
        return true
      })
    return BotTokenStore.of({
      insert: (t) => Effect.sync(() => void rows.set(t.id, t)),
      list: () => Effect.sync(() => [...rows.values()]),
      byId: (id) => Effect.sync(() => Option.fromNullishOr(rows.get(id))),
      byHash: (h) => Effect.sync(() => Option.fromNullishOr([...rows.values()].find((t) => t.hash === h))),
      setHash: (id, hash) => update(id, (t) => ({ ...t, hash })),
      revoke: (id, at) => update(id, (t) => ({ ...t, revoked: at })),
      touch: (id, at) => Effect.sync(() => { const r = rows.get(id); if (r) rows.set(id, { ...r, lastUsed: at }) }),
    })
  })
}

const newPlaintext = (): string => `${tokenPrefix}${randomBytes(32).toString("base64url")}`
const newId = (): string => `bt_${randomBytes(6).toString("hex")}`
const currentDate = Effect.map(Clock.currentTimeMillis, (ms) => new Date(Number(ms)))
const publicOf = ({ hash: _, ...t }: StoredBotToken): BotToken => t

export interface IssueOptions {
  readonly role: string
  readonly project?: string | undefined
  readonly phase?: string | undefined
  readonly agent?: string | undefined
  readonly machine: string
  readonly label?: string | undefined
}

export const issueBotToken = Effect.fn("Server.issueBotToken")(function*(o: IssueOptions) {
  if (!isServedRole(o.role)) {
    return yield* new InvalidBotToken({ message: `role must be one of ${botRoles.join(", ")}` })
  }
  const project = o.project || undefined
  const phase = o.phase?.trim() || undefined
  const agent = o.agent?.trim() || undefined
  if (o.role === "owner" && project) return yield* new InvalidBotToken({ message: "owner tokens take no --project" })
  if (o.role === "owner" && phase) return yield* new InvalidBotToken({ message: "owner tokens take no --phase" })
  if (o.role === "owner" && agent) return yield* new InvalidBotToken({ message: "owner tokens take no --agent" })
  if (o.role !== "owner" && !project) return yield* new InvalidBotToken({ message: `${o.role} tokens require --project` })
  if (project && !projectShape.test(project)) return yield* new InvalidBotToken({ message: "project must be lowercase letters, digits and -" })
  if (phase) {
    yield* Schema.decodeUnknownEffect(PhaseName)(phase).pipe(
      Effect.mapError((e) => new InvalidBotToken({ message: `invalid phase: ${e.message.replace(/\n\s*/g, " ")}` })),
    )
    const expectedRole = phaseRole(phase)
    if (expectedRole !== o.role) {
      return yield* new InvalidBotToken({ message: `phase ${phase} requires role ${expectedRole}, not ${o.role}` })
    }
  }
  if (agent) {
    yield* Schema.decodeUnknownEffect(AgentName)(agent).pipe(
      Effect.mapError((e) => new InvalidBotToken({ message: `invalid agent: ${e.message.replace(/\n\s*/g, " ")}` })),
    )
  }
  if (!machineShape.test(o.machine)) return yield* new InvalidBotToken({ message: "machine must be 1-40 lowercase letters, digits or -" })
  const scope = [project, phase, agent ? `@${agent}` : undefined].filter(Boolean).join(" ")
  const label = (o.label ?? `${o.role}${scope ? ` ${scope}` : ""} on ${o.machine}`).trim()
  if (!label || label.length > 100 || /[\r\n]/.test(label)) return yield* new InvalidBotToken({ message: "label must be 1-100 chars on one line" })

  const store = yield* BotTokenStore
  const plaintext = newPlaintext()
  const record: StoredBotToken = {
    id: newId(),
    hash: sha256Hex(plaintext),
    label,
    role: o.role,
    ...(project ? { project } : {}),
    ...(phase ? { phase } : {}),
    ...(agent ? { agent } : {}),
    machine: o.machine,
    created: yield* currentDate,
  }
  yield* store.insert(record)
  return { token: publicOf(record), plaintext: Redacted.make(plaintext) } satisfies IssuedBotToken
})

export const listBotTokens = Effect.fn("Server.listBotTokens")(function*() {
  const rows = yield* BotTokenStore.use((s) => s.list())
  return [...rows].sort((a, b) => a.created.getTime() - b.created.getTime() || a.id.localeCompare(b.id)).map(publicOf)
})

const liveRecord = Effect.fnUntraced(function*(id: string) {
  const row = yield* BotTokenStore.use((s) => s.byId(id))
  if (Option.isNone(row)) return yield* new BotTokenNotFound({ id })
  if (row.value.revoked) return yield* new BotTokenRevoked({ id })
  return row.value
})

export const rotateBotToken = Effect.fn("Server.rotateBotToken")(function*(id: string) {
  const row = yield* liveRecord(id)
  const plaintext = newPlaintext()
  const ok = yield* BotTokenStore.use((s) => s.setHash(id, sha256Hex(plaintext)))
  if (!ok) return yield* new BotTokenRevoked({ id })
  return { token: publicOf(row), plaintext: Redacted.make(plaintext) } satisfies IssuedBotToken
})

export const revokeBotToken = Effect.fn("Server.revokeBotToken")(function*(id: string) {
  yield* liveRecord(id)
  const at = yield* currentDate
  const ok = yield* BotTokenStore.use((s) => s.revoke(id, at))
  if (!ok) return yield* new BotTokenRevoked({ id })
  const row = yield* BotTokenStore.use((s) => s.byId(id))
  return publicOf(Option.getOrThrow(row))
})

export const resolveBotToken = Effect.fn("Server.resolveBotToken")(function*(bearer: Redacted.Redacted<string>) {
  const credential = Redacted.value(bearer)
  const hash = sha256Hex(credential)
  if (!tokenShape.test(credential)) return yield* new BotTokenRefused({ reason: "unknown" })
  const row = yield* BotTokenStore.use((s) => s.byHash(hash))
  if (Option.isNone(row)) return yield* new BotTokenRefused({ reason: "unknown" })
  const token = row.value
  if (token.revoked) return yield* new BotTokenRefused({ reason: "revoked", tokenId: token.id })
  const at = yield* currentDate
  yield* BotTokenStore.use((s) => s.touch(token.id, at))
  const caller: CallerInfo = {
    role: token.role,
    machine: token.machine,
    ...(token.project ? { project: token.project } : {}),
    ...(token.phase ? { phase: token.phase } : {}),
    ...(token.agent ? { agent: token.agent } : {}),
  }
  return { tokenId: token.id, label: token.label, caller } satisfies ResolvedBot
})

export const botTokensTable = "agent_board_bot_tokens"
const tableSql = `create table if not exists ${botTokensTable} (
  id text primary key,
  hash text not null unique,
  label text not null,
  role text not null,
  project text,
  phase text,
  agent text,
  machine text not null,
  created timestamptz not null,
  last_used timestamptz,
  revoked timestamptz
)`

export interface Queryable {
  readonly query: (text: string, values?: unknown[]) => Promise<QueryResult>
}

const PgTimestamp = Schema.Union([Schema.Date, Schema.String])
const StoredRow = Schema.Struct({
  id: Schema.String,
  hash: Schema.String,
  label: Schema.String,
  role: Role,
  project: Schema.NullOr(Schema.String),
  phase: Schema.optionalKey(Schema.NullOr(Schema.String)),
  agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  machine: Schema.String,
  created: PgTimestamp,
  last_used: Schema.NullOr(PgTimestamp),
  revoked: Schema.NullOr(PgTimestamp),
})

const toDate = (v: Date | string): Date => (v instanceof Date ? v : new Date(v))

const decodeRow = Effect.fnUntraced(function*(raw: unknown): Effect.fn.Return<StoredBotToken, BotTokenStoreError> {
  const r = yield* Schema.decodeUnknownEffect(StoredRow)(raw).pipe(
    Effect.mapError((e) => new BotTokenStoreError({ message: `bot tokens: malformed row: ${e.message}` })),
  )
  return {
    id: r.id,
    hash: r.hash,
    label: r.label,
    role: r.role,
    ...(r.project ? { project: r.project } : {}),
    ...(r.phase ? { phase: r.phase } : {}),
    ...(r.agent ? { agent: r.agent } : {}),
    machine: r.machine,
    created: toDate(r.created),
    ...(r.last_used ? { lastUsed: toDate(r.last_used) } : {}),
    ...(r.revoked ? { revoked: toDate(r.revoked) } : {}),
  }
})

export const makePostgresBotTokenStore = Effect.fn("Server.makePostgresBotTokenStore")(function*(
  db: Queryable,
): Effect.fn.Return<BotTokenStore["Service"], BotTokenStoreError> {
  const run = (what: string, text: string, values?: unknown[]) =>
    Effect.tryPromise({
      try: () => db.query(text, values),
      catch: (e) => new BotTokenStoreError({ message: `bot tokens: could not ${what}: ${e instanceof Error ? e.message : String(e)}` }),
    })
  yield* run("create table", tableSql)
  yield* run("add phase column", `alter table ${botTokensTable} add column if not exists phase text`)
  yield* run("add agent column", `alter table ${botTokensTable} add column if not exists agent text`)
  yield* run("migrate implementer role", `update ${botTokensTable} set role = 'builder' where role = 'implementer'`)
  const one = (what: string, text: string, values: unknown[]) =>
    run(what, text, values).pipe(
      Effect.flatMap((r) => (r.rows[0] ? decodeRow(r.rows[0]).pipe(Effect.map(Option.some)) : Effect.succeed(Option.none()))),
    )
  const changed = (what: string, text: string, values: unknown[]) =>
    run(what, text, values).pipe(Effect.map((r) => (r.rowCount ?? 0) > 0))
  return BotTokenStore.of({
    insert: (t) =>
      run(
        "insert",
        `insert into ${botTokensTable} (id, hash, label, role, project, phase, agent, machine, created, last_used, revoked) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [t.id, t.hash, t.label, t.role, t.project ?? null, t.phase ?? null, t.agent ?? null, t.machine, t.created, t.lastUsed ?? null, t.revoked ?? null],
      ).pipe(Effect.asVoid),
    list: () => run("list", `select * from ${botTokensTable} order by created, id`).pipe(Effect.flatMap((r) => Effect.forEach(r.rows, decodeRow))),
    byId: (id) => one("read", `select * from ${botTokensTable} where id = $1`, [id]),
    byHash: (h) => one("lookup", `select * from ${botTokensTable} where hash = $1`, [h]),
    setHash: (id, h) => changed("rotate", `update ${botTokensTable} set hash = $2 where id = $1 and revoked is null`, [id, h]),
    revoke: (id, at) => changed("revoke", `update ${botTokensTable} set revoked = $2 where id = $1 and revoked is null`, [id, at]),
    touch: (id, at) => run("touch", `update ${botTokensTable} set last_used = $2 where id = $1`, [id, at]).pipe(Effect.asVoid),
  })
})

export const postgresBotTokensLayer = (db: Queryable): Layer.Layer<BotTokenStore, BotTokenStoreError> =>
  Layer.effect(BotTokenStore, makePostgresBotTokenStore(db))

export const postgresBotTokensUrlLayer = (databaseUrl: Redacted.Redacted<string>): Layer.Layer<BotTokenStore, BotTokenStoreError> =>
  Layer.effect(
    BotTokenStore,
    Effect.gen(function*() {
      const pool = yield* Effect.acquireRelease(
        Effect.sync(() => new pg.Pool({ connectionString: Redacted.value(databaseUrl), max: 2 })),
        (p) => Effect.promise(() => p.end()).pipe(Effect.ignore),
      )
      // Prevent unhandled pg-pool idle-client error events from crashing the process.
      pool.on("error", () => {})
      return yield* makePostgresBotTokenStore(pool).pipe(
        Effect.mapError((e) => new BotTokenStoreError({ message: e.message.split(Redacted.value(databaseUrl)).join("[database]") })),
      )
    }) satisfies Effect.Effect<BotTokenStore["Service"], BotTokenStoreError, Scope.Scope>,
  )
