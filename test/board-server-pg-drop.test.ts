/**
 * The reviewer's repro for #9350: Postgres ends a connection the board holds under a transaction
 * (a restart, `pg_terminate_backend`). The server must keep running and log one scrubbed line.
 * Skipped unless AGENT_BOARD_TEST_PG names a throwaway database (see board-serve-pg.test.ts).
 */
import { describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import { makeLog, makeScrub, watchPool } from "@agent-board/board-server"

const PG = process.env.AGENT_BOARD_TEST_PG
// pg is board-server's dependency, not the root's.
const { default: pg } = (await import(Bun.resolveSync("pg", `${import.meta.dir}/../packages/board-server`))) as typeof import("pg")

describe.skipIf(!PG)("a connection dropped mid-transaction (AGENT_BOARD_TEST_PG)", () => {
  test("is heard and logged, scrubbed; the pool keeps working", async () => {
    const lines: string[] = []
    const log = makeLog({ write: (l) => lines.push(l), scrub: makeScrub(Redacted.make(PG!)) })
    const pool = new pg.Pool({ connectionString: PG!, max: 2 })
    const killer = new pg.Client({ connectionString: PG! })
    await killer.connect()
    try {
      const watched = watchPool(pool, log)
      const client = await watched.connect()
      const heard: unknown[] = []
      // What Board's checkout() does with the client it holds.
      client.on("error", (e) => heard.push(e))
      await client.query("begin")
      const { rows } = await client.query("select pg_backend_pid() as pid")
      await killer.query("select pg_terminate_backend($1)", [rows[0].pid])
      await expect(client.query("select 1")).rejects.toThrow()
      await new Promise((r) => setTimeout(r, 100))
      client.release(heard[0] ?? true)

      expect(heard.length).toBeGreaterThan(0)
      const res = await watched.query("select 1 as one")
      expect(res.rows[0].one).toBe(1)
      expect(lines.length).toBe(1)
      expect(lines[0]).toContain("postgres: connection lost: ")
      const password = new URL(PG!).password
      if (password) for (const line of lines) expect(line).not.toContain(password)
    } finally {
      await killer.end()
      await pool.end()
    }
  })
})
