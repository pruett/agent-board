/**
 * Bot token records in the board's Postgres: one table, `agent_board_bot_tokens`, beside Board's own
 * (`board_*`, `a2_*`), made on first use. Board's API never reads it, so no board caller (an agent
 * token included) can read or forge a record; only a holder of the database URL can (the owner's
 * CLI, and the gateway).
 */
import { Effect, Layer, Option, Redacted, type Scope } from "effect"
import pg, { type QueryResult } from "pg"
import { BotTokenStore, BotTokenStoreError, type BotRole, type StoredBotToken } from "./index.ts"

/** The table's name. */
export const table = "agent_board_bot_tokens"

const schema = `create table if not exists ${table} (
  id text primary key,
  hash text not null unique,
  label text not null,
  role text not null,
  project text,
  machine text not null,
  created timestamptz not null,
  last_used timestamptz,
  revoked timestamptz
)`

/** What the store needs of pg: a pool's `query`. */
export type Queryable = { query(text: string, values?: unknown[]): Promise<QueryResult> }

const date = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)))
const optionalDate = (v: unknown): Option.Option<Date> => (v === null || v === undefined ? Option.none() : Option.some(date(v)))

const rowOf = (r: Record<string, unknown>): StoredBotToken => ({
  id: String(r.id),
  hash: String(r.hash),
  label: String(r.label),
  role: String(r.role) as BotRole,
  project: r.project === null || r.project === undefined ? Option.none() : Option.some(String(r.project)),
  machine: String(r.machine),
  created: date(r.created),
  lastUsed: optionalDate(r.last_used),
  revoked: optionalDate(r.revoked),
})

/** A pg error's message without the statement's values (a hash is not a secret, but keep logs plain). */
const failed = (what: string) => (cause: unknown) =>
  new BotTokenStoreError({ message: `bot tokens: could not ${what}: ${cause instanceof Error ? cause.message : String(cause)}` })

/**
 * A store on `db`. The table is made (if missing) once, before the first query: the layer is
 * built only when used, so a command that never touches tokens never needs the database.
 */
export const makePostgresStore = (db: Queryable): Effect.Effect<BotTokenStore["Service"], BotTokenStoreError> =>
  Effect.gen(function*() {
    const run = (what: string, text: string, values?: unknown[]) =>
      Effect.tryPromise({ try: () => db.query(text, values), catch: failed(what) })
    yield* run("make its table", schema)
    const one = (what: string, text: string, values: unknown[]) =>
      run(what, text, values).pipe(Effect.map((r) => Option.map(Option.fromNullishOr(r.rows[0]), rowOf)))
    const changed = (what: string, text: string, values: unknown[]) =>
      run(what, text, values).pipe(Effect.map((r) => (r.rowCount ?? 0) > 0))
    return BotTokenStore.of({
      insert: (t) =>
        run(
          "save a token",
          `insert into ${table} (id, hash, label, role, project, machine, created, last_used, revoked) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [t.id, t.hash, t.label, t.role, Option.getOrNull(t.project), t.machine, t.created, Option.getOrNull(t.lastUsed), Option.getOrNull(t.revoked)],
        ).pipe(Effect.asVoid),
      list: run("list tokens", `select * from ${table} order by created, id`).pipe(Effect.map((r) => r.rows.map(rowOf))),
      byId: (id) => one("read a token", `select * from ${table} where id = $1`, [id]),
      byHash: (hash) => one("look a token up", `select * from ${table} where hash = $1`, [hash]),
      setHash: (id, hash) => changed("rotate a token", `update ${table} set hash = $2 where id = $1 and revoked is null`, [id, hash]),
      revoke: (id, at) => changed("revoke a token", `update ${table} set revoked = $2 where id = $1 and revoked is null`, [id, at]),
      touch: (id, at) => run("note a token's use", `update ${table} set last_used = $2 where id = $1`, [id, at]).pipe(Effect.asVoid),
    })
  })

/** The store as a layer, on a pool the caller owns (and ends). */
export const layerPostgres = (db: Queryable): Layer.Layer<BotTokenStore, BotTokenStoreError> =>
  Layer.effect(BotTokenStore, makePostgresStore(db))

/**
 * The store on its own small pool to `databaseUrl`, ended when the scope closes: for a command that
 * needs the tokens once (`agent-board token …`). Errors never quote the URL.
 */
export const layerPostgresUrl = (databaseUrl: Redacted.Redacted<string>): Layer.Layer<BotTokenStore, BotTokenStoreError> =>
  Layer.effect(
    BotTokenStore,
    Effect.gen(function*() {
      const pool = yield* Effect.acquireRelease(
        Effect.sync(() => new pg.Pool({ connectionString: Redacted.value(databaseUrl), max: 2 })),
        (p) => Effect.promise(() => p.end()).pipe(Effect.ignore),
      )
      // An idle client that loses its connection must not crash the process.
      pool.on("error", () => {})
      return yield* makePostgresStore(pool).pipe(
        Effect.mapError((e) => new BotTokenStoreError({ message: e.message.split(Redacted.value(databaseUrl)).join("[database]") })),
      )
    }) satisfies Effect.Effect<BotTokenStore["Service"], BotTokenStoreError, Scope.Scope>,
  )
