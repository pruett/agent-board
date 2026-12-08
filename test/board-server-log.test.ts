import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { Redacted } from "effect"
import { authSecrets, logRequests, makeLog, makeScrub, noteCaller, safePath, watchPool } from "@agent-board/board-server"

const PASSWORD = "pg-pa55word-xyz"
const DB = Redacted.make(`postgres://kevin:${PASSWORD}@db.example:5432/agent_board`)
const TOKEN = "owner-token-".repeat(4)
const NOW = new Date(2026, 11, 8, 14, 3, 12)

const capture = (quiet = false) => {
  const lines: string[] = []
  const log = makeLog({ write: (l) => lines.push(l), scrub: makeScrub(DB, [TOKEN]), quiet, now: () => NOW })
  return { lines, log }
}

const clean = (lines: ReadonlyArray<string>) => {
  for (const line of lines) {
    expect(line).not.toContain(PASSWORD)
    expect(line).not.toContain(TOKEN)
    expect(line).not.toContain("\n")
  }
}

describe("board server request lines", () => {
  test("time, method, path, status, ms and the caller", async () => {
    const { lines, log } = capture()
    const fetch = logRequests(async () => {
      noteCaller("token:user:kevin")
      return new Response("{}", { status: 200 })
    }, log)
    const response = await fetch(new Request("http://127.0.0.1:8788/api/board/threads?limit=20"))
    expect(response.status).toBe(200)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^2026-12-08 14:03:12 GET \/api\/board\/threads\?limit=20 200 \d+ms token:user:kevin$/)
  })

  test("no caller when nobody authenticated; quiet drops request lines but not errors", async () => {
    const { lines, log } = capture(true)
    const fetch = logRequests((r) => new Response("", { status: r.url.endsWith("/boom") ? 503 : 404 }), log)
    await fetch(new Request("http://127.0.0.1:8788/api/board/nope"))
    expect(lines).toEqual([])
    await fetch(new Request("http://127.0.0.1:8788/api/board/boom"))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/ GET \/api\/board\/boom 503 \d+ms error: \(no body\)$/)
  })

  test("query secrets are redacted", () => {
    expect(safePath(`http://h/api/board/events?token=${TOKEN}&after=12&access_key=x`))
      .toBe("/api/board/events?token=[redacted]&after=12&access_key=[redacted]")
    expect(safePath("http://h/api/board")).toBe("/api/board")
  })

  test("a 5xx says why, from Board's JSON", async () => {
    const { lines, log } = capture()
    const fetch = logRequests(
      () => Response.json({ error: { code: "no_store", message: `postgres: cannot reach postgres://kevin:${PASSWORD}@db.example:5432/agent_board` } }, { status: 500 }),
      log,
    )
    const response = await fetch(new Request("http://127.0.0.1:8788/api/board/messages", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } }))
    expect(await response.json()).toMatchObject({ error: { code: "no_store" } })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/ POST \/api\/board\/messages 500 \d+ms error: postgres: cannot reach postgres:\/\/kevin@db\.example:5432\/agent_board$/)
    clean(lines)
  })

  test("a throw is logged with its message and answered 500", async () => {
    const { lines, log } = capture()
    const fetch = logRequests(() => {
      throw new Error(`exploded\nwith ${TOKEN} and Bearer abcdefghijklmnop`)
    }, log)
    const response = await fetch(new Request("http://127.0.0.1:8788/api/board/x?token=t"))
    expect(response.status).toBe(500)
    expect(lines[0]).toMatch(/ GET \/api\/board\/x\?token=\[redacted\] 500 \d+ms threw: exploded with \[redacted\] and Bearer \[redacted\]$/)
    clean(lines)
  })
})

/** A pool whose next calls fail or succeed as the test says, and that emits "error" like pg's. */
class FakePool extends EventEmitter {
  failWith: unknown = null
  async query() {
    if (this.failWith) throw this.failWith
    return { rows: [], rowCount: 0 }
  }
  /** The clients handed out, each an EventEmitter like pg's Client. */
  clients: Array<EventEmitter & { released: boolean }> = []
  async connect() {
    if (this.failWith) throw this.failWith
    const client = Object.assign(new EventEmitter(), {
      released: false,
      query: () => this.query(),
      release: () => {
        client.released = true
      },
    })
    this.clients.push(client)
    return client
  }
  async end() {}
}

const pgError = (message: string, code: string) => Object.assign(new Error(message), { code })

describe("Postgres pool lines", () => {
  test("lost connection, counted failures, recovery; a failed query; never the password", async () => {
    const { lines, log } = capture()
    const pool = new FakePool()
    let clock = 0
    const watched = watchPool(pool as never, log, () => clock)

    pool.emit("error", new Error(`Connection terminated unexpectedly (postgres://kevin:${PASSWORD}@db.example:5432/agent_board)`))
    pool.failWith = pgError("connect ECONNREFUSED 127.0.0.1:5432", "ECONNREFUSED")
    await expect(watched.connect()).rejects.toThrow("ECONNREFUSED")
    await expect(watched.query("select 1")).rejects.toThrow("ECONNREFUSED")
    clock = 6000
    pool.failWith = null
    await watched.query("select 1")
    await watched.query("select 1")

    pool.failWith = pgError(`password authentication failed for user "kevin" (${PASSWORD})`, "28P01")
    await expect(watched.query("select 1")).rejects.toThrow()
    const client = await (pool.failWith = null, watched.connect())
    pool.failWith = pgError('relation "x" does not exist', "42P01")
    await expect(client.query("select * from x")).rejects.toThrow()

    expect(lines.map((l) => l.slice(20))).toEqual([
      "postgres: connection lost: Connection terminated unexpectedly (postgres://kevin@db.example:5432/agent_board)",
      "postgres: connection back after 6s (3 connection errors)",
      `postgres: query failed (28P01): password authentication failed for user "kevin" ([redacted])`,
      `postgres: query failed (42P01): relation "x" does not exist`,
    ])
    clean(lines)
  })

  test("a checked-out client's 'error' is heard and logged, scrubbed; listeners reach the client", async () => {
    const { lines, log } = capture()
    const pool = new FakePool()
    const watched = watchPool(pool as never, log)
    const client = await watched.connect()
    const real = pool.clients[0]!
    // Board's checkout() listens on the client it holds; that must reach the real client.
    const heard: unknown[] = []
    const board = (e: Error) => heard.push(e)
    client.on("error", board)
    expect(real.listenerCount("error")).toBe(2)

    // pg emits this when the server ends the connection under a transaction; unheard, it throws.
    const cause = new Error(`Connection terminated unexpectedly (postgres://kevin:${PASSWORD}@db.example:5432/agent_board ${TOKEN})`)
    expect(() => real.emit("error", cause)).not.toThrow()
    expect(heard).toEqual([cause])

    client.off("error", board)
    client.release(cause)
    expect(real.released).toBe(true)
    expect(real.listenerCount("error")).toBe(0)

    // A dropped connection is not an outage: the next success says nothing.
    await watched.query("select 1")
    expect(lines.map((l) => l.slice(20))).toEqual([
      "postgres: connection lost: Connection terminated unexpectedly (postgres://kevin@db.example:5432/agent_board [redacted])",
    ])
    clean(lines)
  })

  test("an idle client's 'error' then a good query: no 'connection back' line", async () => {
    const { lines, log } = capture()
    const pool = new FakePool()
    const watched = watchPool(pool as never, log)
    pool.emit("error", new Error("Connection terminated unexpectedly"))
    await watched.query("select 1")
    pool.emit("error", new Error("terminating connection due to administrator command"))
    expect(lines.map((l) => l.slice(20))).toEqual([
      "postgres: connection lost: Connection terminated unexpectedly",
      "postgres: connection lost: terminating connection due to administrator command",
    ])
  })
})

describe("authSecrets", () => {
  test("the board's token, each agent token's key, and the agent tokens' setting", () => {
    const key = "a".repeat(64)
    const agents = JSON.stringify({ [key]: { id: "token:agent:lead", handle: "lead" } })
    expect(authSecrets({ token: Redacted.make(TOKEN), agents: Redacted.make(agents) } as never)).toEqual([TOKEN, agents, key])
    expect(authSecrets({ token: Redacted.make(TOKEN), agents: Redacted.make("not json") } as never)).toEqual([TOKEN, "not json"])
    expect(authSecrets({ token: Redacted.make(TOKEN) } as never)).toEqual([TOKEN])
  })
})
