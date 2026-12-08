/**
 * Dry-run history copy (#8409): a2 log rows from a snapshot of the DO SQLite into a Postgres
 * that has @vercel/board@0.68.0's sql/postgres/schema.sql applied. The board_* tables stay empty;
 * Board rebuilds them from the log on first read.
 *
 * bun --no-env-file copy.ts <board.sqlite> <connectionString> [--cursors] [--snapshots] [--lanes]
 *
 * --cursors    also a2_cursors (Postgres has an extra `epoch` column; written as 0)
 * --snapshots  also a2_snapshots
 * --lanes      also a2_lane_events
 * Run from a scratch project with @vercel/board@0.68.0 and pg installed, not from this repo (it pins 0.57.0).
 */
import { Database } from "bun:sqlite"
import pg from "pg"

const [file, connectionString] = process.argv.slice(2).filter((a) => !a.startsWith("--"))
const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith("--")))
if (!file || !connectionString) throw new Error("usage: copy.ts <board.sqlite> <connectionString> [--cursors] [--snapshots] [--lanes]")

const lite = new Database(file, { readonly: true })
const client = new pg.Client({ connectionString })
await client.connect()

type Row = Record<string, unknown>
const BATCH = 500

/** Insert `rows` into `table`, `columns` in order; `casts` maps a column to its SQL cast (`jsonb`, `boolean`). */
async function insert(table: string, columns: string[], rows: Row[], casts: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  const cols = [...columns, ...Object.keys(extra)]
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH)
    const values: unknown[] = []
    const tuples = chunk.map((row) => {
      const slots = cols.map((c) => {
        let v = c in extra ? extra[c] : row[c]
        if (casts[c] === "boolean" && v !== null) v = v === 1 || v === true
        values.push(v)
        return `$${values.length}${casts[c] ? `::${casts[c]}` : ""}`
      })
      return `(${slots.join(",")})`
    })
    await client.query(`insert into ${table} (${cols.join(",")}) values ${tuples.join(",")}`, values)
  }
  return rows.length
}

const started = performance.now()
const counts: Record<string, number> = {}
await client.query("begin")
try {
  const events = lite.query("select session_id, idx, event_type, payload, event_id, created_at, cause from a2_events order by session_id, idx").all() as Row[]
  counts.a2_events = await insert("a2_events", ["session_id", "idx", "event_type", "payload", "event_id", "created_at", "cause"], events, { payload: "jsonb", cause: "jsonb" })

  const clears = lite.query("select session_id, clear_index from a2_clears").all() as Row[]
  counts.a2_clears = await insert("a2_clears", ["session_id", "clear_index"], clears)

  if (flags.has("--cursors")) {
    const cols = ["session_id", "consumer", "cursor_key", "lane", "kind", "position", "head", "types", "attempt_count", "first_claimed_at", "last_claimed_at", "claim_holder", "claim_expires_at", "failure_count", "last_failed_at", "last_failed_attempt", "last_error", "failed_at", "completed_idx", "completed_attempt", "returned_event_ids"]
    const rows = lite.query(`select ${cols.join(",")} from a2_cursors`).all() as Row[]
    counts.a2_cursors = await insert("a2_cursors", cols, rows, { types: "jsonb", returned_event_ids: "jsonb" }, { epoch: 0 })
  }
  if (flags.has("--snapshots")) {
    const rows = lite.query("select session_id, reducer_name, up_to_index, state, updated_at from a2_snapshots").all() as Row[]
    counts.a2_snapshots = await insert("a2_snapshots", ["session_id", "reducer_name", "up_to_index", "state", "updated_at"], rows, { state: "jsonb" })
  }
  if (flags.has("--lanes")) {
    const rows = lite.query("select session_id, consumer, lane, idx, done, completed_attempt, returned_event_ids from a2_lane_events").all() as Row[]
    counts.a2_lane_events = await insert("a2_lane_events", ["session_id", "consumer", "lane", "idx", "done", "completed_attempt", "returned_event_ids"], rows, { done: "boolean", returned_event_ids: "jsonb" })
  }
  await client.query("commit")
} catch (error) {
  await client.query("rollback")
  throw error
} finally {
  await client.end()
  lite.close()
}
console.log(JSON.stringify({ counts, ms: Math.round(performance.now() - started) }))
