/**
 * board serve's pieces: token auth, the blob folder, request and pool log lines, and the VB patch guard.
 */
import { describe, expect, test, afterEach } from "bun:test"
import { Effect, Exit, Redacted, Result, Scope } from "effect"
import { board, HttpError } from "@vercel/board"
import { local } from "@vercel/board/backend-local"
import { agentScope, checkTokenAuth, DEFAULT_AGENT_CAN, makeTokenAuthFrom, sha256Hex, type TokenAuthSettings, type TokenRequest } from "@board/auth-token"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BadBlobKey, fsBlob } from "@board/blob-fs"
import { EventEmitter } from "node:events"
import { authSecrets, logRequests, makeLog, makeScrub, noteCaller, safePath, serve, watchPool } from "@agent-board/board-server"
import net from "node:net"

const { default: pg } = (await import(Bun.resolveSync("pg", `${import.meta.dir}/../packages/board-server`))) as typeof import("pg")

describe("auth-token", () => {
  const TOKEN = "t".repeat(32)
  const valid: TokenAuthSettings = { token: Redacted.make(TOKEN), ownerId: "token:user:kevin", ownerHandle: "kevin" }

  /** `valid` with `[board] tokens` set to this text. */
  const withAgents = (json: string): TokenAuthSettings => ({ ...valid, agents: Redacted.make(json) })

  /** Board's `authenticate` for these settings. */
  const authOf = (settings: TokenAuthSettings) => Effect.runSync(makeTokenAuthFrom(settings))

  /** A request as Board hands it over: the credential, and claims with no `x-board-can`. */
  const req = (credential: string, scope: string | null = null): TokenRequest => ({ credential, claims: { scope } })

  /** The HttpError status `authenticate` rejects with. */
  const status = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => e instanceof HttpError ? e.status : e)

  /** Why these settings are refused, or "ok". */
  const configError = (settings: TokenAuthSettings) =>
    Result.match(checkTokenAuth(settings), { onFailure: (message) => message, onSuccess: () => "ok" })

  describe("sha256Hex", () => {
    test("hashes a known token to its sha256 hex, as `shasum -a 256` does", async () => {
      expect(await sha256Hex("agent-token-example")).toBe("a8492bc90cb64ed19fb109563998e31f8c90ec47bad5ed106feeed5b109a42cc")
    })
  })

  describe("checkTokenAuth", () => {
    test("accepts a valid set, with the token redacted", () => {
      const config = Result.getOrThrow(checkTokenAuth(valid))
      expect(Redacted.isRedacted(config.token)).toBe(true)
      expect(Redacted.value(config.token)).toBe(TOKEN)
      expect(String(config.token)).not.toContain(TOKEN)
      expect(config.owner).toEqual({ id: "token:user:kevin", handle: "kevin" })
    })

    test("rejects a short token, naming the setting but not the value", () => {
      const message = configError({ ...valid, token: Redacted.make("short-secret") })
      expect(message).toStartWith("token: ")
      expect(message).toContain("at least 32")
      expect(message).not.toContain("short-secret")
    })

    test("rejects a board: owner id", () => {
      const message = configError({ ...valid, ownerId: "board:user:kevin" })
      expect(message).toContain("[board] ownerId")
      expect(message).toContain(`must not start with "board:"`)
    })

    test("rejects a malformed owner id", () => {
      expect(configError({ ...valid, ownerId: "kevin" })).toContain("[board] ownerId")
    })

    test("rejects a handle with a space", () => {
      const message = configError({ ...valid, ownerHandle: "kevin pruett" })
      expect(message).toContain("[board] ownerHandle")
    })
  })

  describe("makeTokenAuthFrom", () => {
    const authenticate = authOf(valid)

    test("no credential is not ours", async () => {
      expect(await authenticate({})).toBeNull()
      expect(await authenticate({ credential: null })).toBeNull()
    })

    test("the right token is the owner", async () => {
      expect(await authenticate({ credential: TOKEN })).toEqual({ id: "token:user:kevin", kind: "person", handle: "kevin" })
    })

    test("a wrong token is a 401 HttpError", async () => {
      const error = await authenticate({ credential: "x".repeat(32) }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(HttpError)
      expect((error as HttpError).status).toBe(401)
    })
  })

  describe("[board] tokens", () => {
    const A = "a".repeat(40), B = "b".repeat(40)
    const agentsEnv = async () => withAgents(JSON.stringify({
      [await sha256Hex(A)]: { id: "token:agent:implementer-1", handle: "implementer-1" },
      [await sha256Hex(B)]: { id: "token:agent:implementer-2", handle: "implementer-2" },
    }))

    test("each agent token is its own principal; the person token is still the person", async () => {
      const authenticate = authOf(await agentsEnv())
      expect(await authenticate(req(A))).toEqual({ id: "token:agent:implementer-1", kind: "person", handle: "implementer-1" })
      expect(await authenticate(req(B))).toEqual({ id: "token:agent:implementer-2", kind: "person", handle: "implementer-2" })
      expect(await authenticate(req(TOKEN))).toEqual({ id: "token:user:kevin", kind: "person", handle: "kevin" })
      expect(await authenticate({})).toBeNull()
    })

    test("an unknown token is a 401, and a removed entry's token too", async () => {
      const onlyA = withAgents(JSON.stringify({ [await sha256Hex(A)]: { id: "token:agent:implementer-1", handle: "implementer-1" } }))
      const authenticate = authOf(onlyA)
      for (const credential of ["x".repeat(32), B]) {
        expect(await status(authenticate(req(credential)))).toBe(401)
      }
    })

    test("not JSON is refused, naming [board] tokens without the text", () => {
      const message = configError(withAgents(`{${A}`))
      expect(message).toContain("[board] tokens")
      expect(message).not.toContain(A)
    })

    test("a raw token where its hash belongs is refused without echoing it", async () => {
      const message = configError(withAgents(JSON.stringify({ [A]: { id: "token:agent:x", handle: "x" } })))
      expect(message).toContain("[board] tokens entry 1")
      expect(message).not.toContain(A)
    })

    test("a bad owner, an array, or a duplicate id is refused", async () => {
      const hash = await sha256Hex(A)
      expect(configError(withAgents(JSON.stringify({ [hash]: { id: "agent-1", handle: "a" } })))).toContain("[board] tokens entry 1")
      expect(configError(withAgents("[]"))).toContain("[board] tokens")
      expect(configError(withAgents(JSON.stringify({ [hash]: { id: "token:user:kevin", handle: "k2" } })))).toContain("already taken")
    })

    test("absent is no agents", () => {
      const config = Result.getOrThrow(checkTokenAuth(valid))
      expect(config.agents.size).toBe(0)
    })
  })

  describe("agent scope", () => {
    const A = "a".repeat(40), B = "b".repeat(40)
    const entry = async (token: string, value: object) => ({ [await sha256Hex(token)]: value })
    const env = async (...entries: Array<Record<string, object>>) => withAgents(JSON.stringify(Object.assign({}, ...entries)))
    const agentA = { id: "token:agent:implementer-1", handle: "implementer-1" }
    const agentB = { id: "token:agent:implementer-2", handle: "implementer-2" }

    test("an entry without can gets read, post, react and label everywhere, never manage or sync", async () => {
      expect(DEFAULT_AGENT_CAN).toEqual({ "*": ["read", "post", "react", "label"] })
      const authenticate = authOf(await env(await entry(A, agentA)))
      const request = req(A)
      await authenticate(request)
      expect(request.claims?.scope).toBe("*=read,post,react,label")
    })

    test("an entry's can is its scope, as x-board-can text", async () => {
      const can = { "p/suppco/": ["read", "post", "react", "label", "manage"], "main": ["read"] }
      const authenticate = authOf(await env(await entry(A, { ...agentA, can }), await entry(B, agentB)))
      const a = req(A), b = req(B)
      await authenticate(a)
      await authenticate(b)
      expect(a.claims?.scope).toBe("p/suppco/=read,post,react,label,manage;main=read")
      expect(b.claims?.scope).toBe("*=read,post,react,label")
    })

    test("can \"all\" is allowed when an entry asks for it", async () => {
      const authenticate = authOf(await env(await entry(A, { ...agentA, can: { "*": "all" } })))
      const request = req(A)
      await authenticate(request)
      expect(request.claims?.scope).toBe("*=all")
    })

    test("the person stays unscoped, and keeps a scope it sends itself", async () => {
      const authenticate = authOf(await env(await entry(A, agentA)))
      const bare = req(TOKEN), narrowed = req(TOKEN, "dev/=read")
      await authenticate(bare)
      await authenticate(narrowed)
      expect(bare.claims?.scope).toBeNull()
      expect(narrowed.claims?.scope).toBe("dev/=read")
    })

    test("an agent that sends its own x-board-can is a 403 saying why, and so is one with no claims", async () => {
      const authenticate = authOf(await env(await entry(A, agentA)))
      const error = await authenticate(req(A, "*=all")).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(HttpError)
      expect((error as HttpError).status).toBe(403)
      expect((error as HttpError).message).toContain("can't widen or narrow its own scope")
      expect(await status(authenticate(req(A, "*=read")))).toBe(403)
      expect(await status(authenticate({ credential: A }))).toBe(403)
    })

    test("a bad can is refused, naming the entry", async () => {
      for (const can of [{ "*": ["read", "admin"] }, {}, { "*": "everything" }, ["read"]]) {
        const message = await configError(await env(await entry(A, { ...agentA, can })))
        expect(message).toContain("[board] tokens entry 1")
      }
    })

    // Review #498 finding 1: checked only after canText joined it, a value with `,` `;` `=` widened the scope.
    test("review #498: a can whose values hold separators is refused at config time, naming the entry and the value", async () => {
      const cases: Array<[object, string]> = [
        [{ "*": ["read,manage"] }, `permission "read,manage" at "*"`],
        [{ "*": ["all"] }, `permission "all" at "*"`],
        [{ "*": ["read;other=manage"] }, `permission "read;other=manage" at "*"`],
        [{ "safe=read;*": ["manage"] }, `channel pattern "safe=read;*"`],
      ]
      for (const [can, bad] of cases) {
        const message = await configError(await env(await entry(A, { ...agentA, can })))
        expect(message).toContain("[board] tokens entry 1")
        expect(message).toContain(bad)
      }
    })

    test("a bad permission or a bad pattern is refused, naming it", async () => {
      for (const [can, bad] of [
        [{ "*": ["read", "admin"] }, `permission "admin"`],
        [{ "*": ["Read"] }, `permission "Read"`],
        [{ "*": [""] }, `permission ""`],
        [{ "dev/*": ["read"] }, `channel pattern "dev/*"`],
        [{ "Dev": ["read"] }, `channel pattern "Dev"`],
        [{ "": ["read"] }, `channel pattern ""`],
        [{ "a,b": ["read"] }, `channel pattern "a,b"`],
      ] as Array<[object, string]>) {
        const message = await configError(await env(await entry(A, { ...agentA, can })))
        expect(message).toContain("[board] tokens entry 1")
        expect(message).toContain(bad)
      }
    })

    test("whitespace in a pattern or a permission is refused, though parseCan would trim it", async () => {
      for (const [can, bad] of [
        [{ " *": ["read"] }, `channel pattern " *"`],
        [{ "dev ": ["read"] }, `channel pattern "dev "`],
        [{ "*": [" read"] }, `permission " read"`],
        [{ "*": ["read "] }, `permission "read "`],
        [{ "*": " all" }, `["can"]["*"]`],
      ] as Array<[object, string]>) {
        const message = await configError(await env(await entry(A, { ...agentA, can })))
        expect(message).toContain("[board] tokens entry 1")
        expect(message).toContain(bad)
      }
    })

    test("the valid shapes are accepted: *, a channel, a subtree, every permission, an empty list, \"all\"", () => {
      const ok = (can: unknown) => Result.getOrThrow(agentScope(can))
      expect(ok({ "*": ["read", "post", "react", "label", "sync", "manage"] })).toBe("*=read,post,react,label,sync,manage")
      expect(ok({ "main": ["read"], "p/": ["post"], "a/b-c_1/": [] })).toBe("main=read;p/=post;a/b-c_1/=")
      expect(ok({ "*": "all", "security/": [] })).toBe("*=all;security/=")
      expect(ok(DEFAULT_AGENT_CAN)).toBe("*=read,post,react,label")
      for (const bad of [{}, [], ["read"], "all", null, { "*": "everything" }, { "*": [1] }]) expect(Result.isFailure(agentScope(bad))).toBe(true)
    })

    test("an id whose user part is the person's is refused, naming the entry", async () => {
      const message = await configError(await env(await entry(A, agentA), await entry(B, { id: "token:agent:kevin", handle: "kevin-agent" })))
      expect(message).toContain("[board] tokens entry 2")
      expect(message).toContain("same user")
    })

    test("two entries with the same user part are refused, naming the second", async () => {
      const message = await configError(await env(await entry(A, agentA), await entry(B, { id: "other:agent:implementer-1", handle: "x" })))
      expect(message).toContain("[board] tokens entry 2")
      expect(message).toContain("same user")
    })
  })

  /**
   * Guards the one Board internal agent scoping rests on: Board drops a `scope` returned by `authenticate`
   * (hostPrincipal) and reads it only from `request.claims.scope`, the claims object it hands `authenticate`.
   * If a Board upgrade stops passing that object through, this fails, and every agent gets `manage` again.
   */
  describe("BOARD UPGRADE GUARD: agent scope reaches Board through request.claims", () => {
    test("agent B cannot cancel, block or reopen agent A's task; A works its own", async () => {
      const A = "agent-a-token-".repeat(4), B = "agent-b-token-".repeat(4)
      const authenticate = authOf(withAgents(JSON.stringify({
        [await sha256Hex(A)]: { id: "token:agent:agent-a", handle: "agent-a" },
        [await sha256Hex(B)]: { id: "token:agent:agent-b", handle: "agent-b" },
      })))
      const backend = local({ memory: true })
      try {
        const team = board({ url: "http://127.0.0.1:8799/api/board", backend, authenticate })
        const call = async (token: string, path: string, body: object, headers: Record<string, string> = {}) => {
          const response = await team.fetch(new Request("http://127.0.0.1:8799/api/board" + path, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
            body: JSON.stringify(body),
          }))
          return { status: response.status, body: await response.json() as any }
        }
        const created = await call(A, "/tasks", { channel: "work", text: "owned by A", claim: true })
        expect(created.status).toBeLessThan(300)
        const id = String(created.body.task?.id ?? created.body.id)

        for (const [path, body] of [["cancel", { reason: "B cancels" }], ["block", { reason: "B blocks" }], ["reopen", {}]] as const) {
          const refused = await call(B, `/tasks/${id}/${path}`, body)
          expect(refused.status).toBeGreaterThanOrEqual(400)
          expect(JSON.stringify(refused.body)).toMatch(/task_not_owned|forbidden|permission/)
        }
        // B can't buy manage back by sending its own x-board-can.
        expect((await call(B, `/tasks/${id}/cancel`, { reason: "B again" }, { "x-board-can": "*=all" })).status).toBe(403)
        // The person, unscoped, still can.
        expect((await call(TOKEN, `/tasks/${id}/cancel`, { reason: "person cancels" })).status).toBeLessThan(300)
      } finally {
        await backend.close()
      }
    })
  })
})

describe("blob-fs", () => {
  const dirs: Array<string> = []
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), "blob-fs-"))
    dirs.push(dir)
    return dir
  }
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const bytes = (text: string) => new TextEncoder().encode(text)
  const text = async (data: ReadableStream<Uint8Array> | Uint8Array) =>
    new TextDecoder().decode(data instanceof Uint8Array ? data : new Uint8Array(await new Response(data).arrayBuffer()))

  describe("fsBlob", () => {
    test("put then get returns the bytes and type; head the size", async () => {
      const dir = folder()
      const blob = fsBlob(dir)
      await blob.put("board/attachments/abc", bytes("hello"), "text/plain")
      const got = await blob.get("board/attachments/abc")
      expect(got?.contentType).toBe("text/plain")
      expect(await text(got!.data)).toBe("hello")
      expect(await blob.head("board/attachments/abc")).toEqual({ size: 5 })
      // On disk under the key, private.
      expect(readFileSync(join(dir, "board/attachments/abc"), "utf8")).toBe("hello")
      expect(statSync(join(dir, "board/attachments/abc")).mode & 0o777).toBe(0o600)
    })

    test("a key and its .json sibling are separate files", async () => {
      const blob = fsBlob(folder())
      await blob.put("board/attachments/abc", bytes("data"), "image/png")
      await blob.put("board/attachments/abc.json", bytes("{}"), "application/json")
      expect((await blob.get("board/attachments/abc"))?.contentType).toBe("image/png")
      expect(await text((await blob.get("board/attachments/abc.json"))!.data)).toBe("{}")
    })

    test("put replaces what was there", async () => {
      const blob = fsBlob(folder())
      await blob.put("k", bytes("one"), "text/plain")
      await blob.put("k", bytes("two!"), "application/octet-stream")
      const got = await blob.get("k")
      expect(await text(got!.data)).toBe("two!")
      expect(got?.contentType).toBe("application/octet-stream")
      expect(await blob.head("k")).toEqual({ size: 4 })
    })

    test("nothing under a key is null for get and head", async () => {
      const blob = fsBlob(folder())
      expect(await blob.get("board/attachments/none")).toBeNull()
      expect(await blob.head("board/attachments/none")).toBeNull()
    })

    test("a directory is not a blob", async () => {
      const blob = fsBlob(folder())
      await blob.put("board/attachments/abc", bytes("x"), "text/plain")
      expect(await blob.head("board/attachments")).toBeNull()
    })

    test("refuses keys that leave the folder or reach .types", async () => {
      const blob = fsBlob(folder())
      for (const key of ["../x", "a/../../x", "/etc/passwd", "a//b", "", ".types/k", "a/.hidden", "a\\b", "a\0b"]) {
        await expect(blob.put(key, bytes("x"), "text/plain")).rejects.toBeInstanceOf(BadBlobKey)
        await expect(blob.get(key)).rejects.toBeInstanceOf(BadBlobKey)
        await expect(blob.head(key)).rejects.toBeInstanceOf(BadBlobKey)
      }
    })
  })
})

describe("board-server-log", () => {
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
    clients: Array<EventEmitter & { released: boolean; releasedWith: unknown; queries: number }> = []
    async connect() {
      if (this.failWith) throw this.failWith
      const client = Object.assign(new EventEmitter(), {
        released: false,
        releasedWith: undefined as unknown,
        queries: 0,
        query: () => (client.queries++, this.query()),
        release: (error?: unknown) => {
          client.released = true
          client.releasedWith = error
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

  describe("a checked-out client that stops answering (#12027)", () => {
    test("a query read timeout hands the client back broken at once; Board's own release later is a no-op", async () => {
      const { lines, log } = capture()
      const pool = new FakePool()
      const watched = watchPool(pool as never, log)
      const client = await watched.connect()
      const real = pool.clients[0]!

      // pg's query_timeout on a socket the network dropped: the query fails, the socket stays open.
      pool.failWith = new Error("Query read timeout")
      await expect(client.query("select 1")).rejects.toThrow("Query read timeout")
      expect(real.released).toBe(true)
      expect(real.releasedWith).toBe(pool.failWith)
      // Still heard while pg-pool ends it.
      expect(real.listenerCount("error")).toBe(1)

      // Board's transaction then rolls back and releases, with no reason: neither reaches the dead client.
      pool.failWith = null
      await expect(client.query("rollback")).rejects.toThrow("Query read timeout")
      expect(real.queries).toBe(1)
      client.release()
      expect(real.releasedWith).toBeInstanceOf(Error)

      expect(lines.map((l) => l.slice(20))).toEqual(["postgres: connection lost: Query read timeout"])
    })

    test("a query error that isn't about the connection leaves the client to Board", async () => {
      const { log } = capture()
      const pool = new FakePool()
      const watched = watchPool(pool as never, log)
      const client = await watched.connect()
      const real = pool.clients[0]!
      pool.failWith = pgError('relation "x" does not exist', "42P01")
      await expect(client.query("select * from x")).rejects.toThrow()
      expect(real.released).toBe(false)
      pool.failWith = null
      await client.query("rollback")
      client.release()
      expect(real.released).toBe(true)
      expect(real.releasedWith).toBeUndefined()
      expect(real.listenerCount("error")).toBe(0)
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
})

/**
 * BOARD PATCH GUARD: a claim's proof settles a task only for the principal that claimed it.
 * Board 0.74.1 checks the proof alone, so another token that read it (a shared CLI claim store)
 * could complete someone else's claim. patches/@vercel%2Fboard@0.74.1.patch adds the check in
 * `fenced` (dist/local-Dgn7vVY_.mjs); if a Board upgrade drops it, this test fails.
 */
describe("claim-principal", () => {
  const PERSON = "t".repeat(32)
  const A = "agent-a-token-".repeat(4), B = "agent-b-token-".repeat(4)
  const URL = "http://127.0.0.1:8799/api/board"

  test("BOARD PATCH GUARD: only the principal that claimed a task settles it, even with its proof", async () => {
    const authenticate = Effect.runSync(makeTokenAuthFrom({
      token: Redacted.make(PERSON), ownerId: "token:user:kevin", ownerHandle: "kevin",
      agents: Redacted.make(JSON.stringify({
        [await sha256Hex(A)]: { id: "token:agent:agent-a", handle: "agent-a" },
        [await sha256Hex(B)]: { id: "token:agent:agent-b", handle: "agent-b" },
      })),
    }))
    const backend = local({ memory: true })
    try {
      const team = board({ url: URL, backend, authenticate })
      const call = async (token: string, path: string, body: object, profile?: string) => {
        const response = await team.fetch(new Request(URL + path, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            ...(profile ? { "x-board-profile": profile } : {}),
          },
          body: JSON.stringify(body),
        }))
        return { status: response.status, body: await response.json() as any }
      }
      const code = (r: { body: any }) => r.body?.error?.code ?? r.body?.code

      // A creates and claims a task; B learns A's proof.
      const created = await call(A, "/tasks", { channel: "work", text: "A holds this claim", claim: true })
      expect(created.status).toBeLessThan(300)
      const id = String(created.body.task.id)
      const proof = { epoch: created.body.claim.epoch, token: created.body.claim.token }

      // B, with A's proof, can't renew, block, release, fail or complete it.
      for (const [path, extra] of [
        ["renew", {}], ["block", { reason: "B blocks" }], ["release", {}],
        ["fail", { reason: "B fails" }], ["complete", { result: "B completes" }],
      ] as const) {
        const refused = await call(B, `/tasks/${id}/${path}`, { ...proof, ...extra })
        expect({ path, status: refused.status, code: code(refused) }).toEqual({ path, status: 409, code: "claim_not_held" })
      }

      // A's own principal still holds it, under any of its profiles; A's complete settles it.
      expect((await call(A, `/tasks/${id}/renew`, proof, "worker")).status).toBeLessThan(300)
      const done = await call(A, `/tasks/${id}/complete`, { ...proof, result: "A completes" })
      expect(done.status).toBeLessThan(300)
      expect(done.body.task.task.state).toBe("completed")
    } finally {
      await backend.close()
    }
  })
})

/**
 * The reviewer's repro for #9350: Postgres ends a connection the board holds under a transaction
 * (a restart, `pg_terminate_backend`). The server must keep running and log one scrubbed line.
 * Skipped unless AGENT_BOARD_TEST_PG names a throwaway database (see board-serve-pg.test.ts).
 */
describe("board-server-pg-drop", () => {
  const PG = process.env.AGENT_BOARD_TEST_PG
  // pg is board-server's dependency, not the root's.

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

        // The failed query handed the client back broken, so pg-pool ended it: nothing more to hear.
        expect(pool.totalCount).toBe(0)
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
})

/**
 * #12027: the network drops the board's Postgres connections without a reset (a DNS blip, a
 * sleep), so queries on them never answer. Before, every pool connection ended up stuck and serve
 * stayed up answering nothing, even after the network came back. serve runs here in-process behind
 * a TCP proxy that can swallow traffic, with short timeouts. Skipped unless AGENT_BOARD_TEST_PG
 * names a throwaway database (see board-serve-pg.test.ts).
 */
describe("board-server-pg-blackhole", () => {
  const PG = process.env.AGENT_BOARD_TEST_PG

  describe.skipIf(!PG)("serve after the network swallowed its Postgres traffic (AGENT_BOARD_TEST_PG)", () => {
    test("answers again once the network is back", async () => {
      const target = new URL(PG!)
      // up: forward both ways; down: accept and hold connections, forward nothing, close nothing.
      let up = true
      const held = new Set<net.Socket>()
      const proxy = net.createServer((c) => {
        held.add(c)
        c.on("error", () => {})
        c.on("close", () => held.delete(c))
        if (!up) return
        const u = net.connect(Number(target.port || 5432), target.hostname)
        held.add(u)
        u.on("error", () => {})
        u.on("close", () => (held.delete(u), c.destroy()))
        c.on("close", () => u.destroy())
        c.on("data", (d) => void (up && u.write(d)))
        u.on("data", (d) => void (up && c.write(d)))
      })
      await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r))
      const via = new URL(PG!)
      via.hostname = "127.0.0.1"
      via.port = String((proxy.address() as net.AddressInfo).port)

      const TOKEN = "blackhole-owner-token-".repeat(2)
      const dir = mkdtempSync(join(tmpdir(), "board-blackhole-"))
      const lines: string[] = []
      const scope = Effect.runSync(Scope.make())
      try {
        const serving = await Effect.runPromise(Scope.provide(scope)(serve({
          url: "http://127.0.0.1:0/api/board",
          port: 0,
          databaseUrl: Redacted.make(via.toString()),
          files: dir,
          quiet: true,
          write: (l) => lines.push(l),
          auth: { token: Redacted.make(TOKEN), ownerId: "token:user:owner", ownerHandle: "owner" },
          timeouts: { connectMs: 500, queryMs: 1000 },
        })))
        const base = `http://${serving.listening}/api/board`
        // A write: Board runs it in a transaction on a checked-out connection, not through pool.query.
        const get = (ms: number) =>
          fetch(`${base}/tasks`, {
            method: "POST",
            headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
            body: JSON.stringify({ channel: "work", text: "blackhole" }),
            signal: AbortSignal.timeout(ms),
          }).then((r) => (r.status === 201 ? 200 : r.status), () => "no answer")
        // Open connections in the pool, as a busy board has, for the dead network to strand.
        expect(await Promise.all(Array.from({ length: 10 }, () => get(5000)))).toContain(200)

        // More requests than the pool has connections, all on the dead network.
        up = false
        const during = await Promise.all(Array.from({ length: 15 }, () => get(10_000)))
        expect(during.every((s) => s !== 200)).toBe(true)

        up = true
        let after: number | string = "no answer"
        const deadline = Date.now() + 10_000
        while (after !== 200 && Date.now() < deadline) {
          after = await get(3000)
          if (after !== 200) await Bun.sleep(200)
        }
        expect(after).toBe(200)
        // And stays answering.
        const next: Array<number | string> = []
        for (let i = 0; i < 10; i++) next.push(await get(3000))
        expect(next).toEqual(Array(10).fill(200))
        // The outage's first error, then one line when Postgres answers again.
        expect(lines.some((l) => / postgres: (connection lost|cannot connect): /.test(l))).toBe(true)
        expect(lines.some((l) => l.includes(" postgres: connection back after "))).toBe(true)
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void))
        for (const s of held) s.destroy()
        proxy.close()
        rmSync(dir, { recursive: true, force: true })
      }
    }, 60_000)
  })
})
