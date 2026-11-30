import { describe, expect, mock, test } from "bun:test"
import { DatabaseSync as StandIn } from "@board/sql/node-sqlite"
import type { ManagedRuntime } from "effect"
import type { BoardHost } from "../hosts/cloudflare/src/host.ts"
import type { Env } from "../hosts/cloudflare/src/index.ts"

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(protected ctx: DurableObjectState, protected env: Env) {}
  },
}))

const { BoardObject, default: worker } = await import("../hosts/cloudflare/src/index.ts")
const TOKEN = "checker-token-value-".repeat(3)

function harness(config: Record<string, string> = {}, opts: { name?: string; boards?: string[] } = {}) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite")
  const db = new DatabaseSync(":memory:")
  const id = "checker-" + crypto.randomUUID()
  const blocks: Promise<unknown>[] = []
  const aborts: string[] = []
  let alarmAt: number | null = null
  let forwarded = 0
  const sent: Array<{ board: string; path: string }> = []
  const registryCalls: string[] = []
  const boards = new Set(["board", ...opts.boards ?? []])
  const state = {
    id: { toString: () => id, ...(opts.name ? { name: opts.name } : {}) },
    storage: {
      sql: {
        exec(text: string, ...values: unknown[]) {
          if (values.length || /^\s*(select|with|pragma)\b/i.test(text)) {
            const rows = db.prepare(text).all(...values as never[])
            return { toArray: () => rows }
          }
          db.exec(text)
          return { toArray: () => [] }
        },
      },
      transactionSync: <T>(fn: () => T) => {
        db.exec("begin")
        try { const value = fn(); db.exec("commit"); return value }
        catch (error) { db.exec("rollback"); throw error }
      },
      getAlarm: async () => alarmAt,
      setAlarm: async (at: number) => { alarmAt = at },
      getCurrentBookmark: async () => "bm-now",
      getBookmarkForTime: async () => "bm-at",
      onNextSessionRestoreBookmark: async (bookmark: string) => bookmark,
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>) { const block = fn(); blocks.push(block); return block },
    abort: (reason: string) => { aborts.push(reason) },
  }
  const env = {
    BOARD_TOKEN: TOKEN,
    BOARD_OWNER_ID: "token:user:checker",
    BOARD_OWNER_HANDLE: "checker",
    FILES: {},
    BOARD: {
      idFromName: (name: string) => name,
      get: (board: string) => ({ fetch: async (request: Request) => {
        forwarded++
        sent.push({ board, path: new URL(request.url).pathname + new URL(request.url).search })
        return Response.json({ forwarded: true })
      } }),
    },
    BOARDS: {
      idFromName: (name: string) => name,
      get: () => ({
        has: async (name: string) => { registryCalls.push("has:" + name); return boards.has(name) },
        list: async () => [...boards].map((name) => ({ name, createdAt: "2026-11-30T00:00:00.000Z" })),
        create: async (name: string) => {
          if (boards.has(name)) return undefined
          boards.add(name)
          return { name, createdAt: "2026-11-30T00:00:00.000Z" }
        },
      }),
    },
    ...config,
  } as unknown as Env
  const object = new BoardObject(state as unknown as DurableObjectState, env)
  const runtime: ManagedRuntime.ManagedRuntime<BoardHost, unknown> = Reflect.get(object, "runtime")
  return {
    env, object, aborts, id, forwarded: () => forwarded, sent, registryCalls,
    ready: () => Promise.all(blocks),
    close: async () => { await runtime.dispose(); db.close() },
  }
}

describe("acceptance: actual BoardObject startup and reset", () => {
  test.each([
    ["BOARD_TOKEN", "short-secret"],
    ["BOARD_OWNER_ID", "board:user:checker"],
    ["BOARD_OWNER_HANDLE", "two words"],
  ])("bad %s becomes repeatable JSON 500 after the concurrency block", async (variable, value) => {
    const h = harness({ [variable]: value })
    try {
      await h.ready()
      for (let i = 0; i < 2; i++) {
        const response = await h.object.fetch(new Request("http://x/api/board"))
        const body = await response.text()
        console.log(JSON.stringify({ variable, status: response.status, body, aborts: h.aborts }))
        expect(response.status).toBe(500)
        expect(body).toContain(variable)
        expect(body).not.toContain(TOKEN)
        if (variable === "BOARD_TOKEN") expect(body).not.toContain(value)
      }
      expect(h.aborts).toEqual([])
    } finally { await h.close() }
  })

  test("fetch and alarm work after startup; restore disposes the registered driver before abort", async () => {
    const h = harness()
    try {
      await h.ready()
      const response = await h.object.fetch(new Request("http://x/_ops/bookmark"))
      console.log("startup bookmark:", response.status, await response.clone().text())
      expect(response.status).toBe(200)
      await h.object.alarm()
      expect(() => new StandIn("do:" + h.id)).not.toThrow()
      const restored = await h.object.fetch(new Request("http://x/_ops/restore", {
        method: "POST", body: JSON.stringify({ bookmark: "bm-1" }),
      }))
      expect(await restored.json()).toEqual({ restoring: "bm-1" })
      await Bun.sleep(90)
      expect(h.aborts).toEqual(["restoring to bm-1"])
      expect(() => new StandIn("do:" + h.id)).toThrow("no driver registered")
    } finally { await h.close() }
  })

  test("the Worker answers /_ops/ only to OPS_TOKEN: 401 for none, a wrong one or the board token", async () => {
    const OPS = "ab".repeat(32)
    const h = harness({ OPS_TOKEN: OPS })
    try {
      await h.ready()
      for (const authorization of [null, "Bearer wrong", "Bearer " + TOKEN, "Bearer " + OPS]) {
        const response = await worker.fetch(new Request("http://x/_ops/bookmark", {
          ...(authorization === null ? {} : { headers: { authorization } }),
        }), h.env)
        expect(response.status).toBe(authorization === "Bearer " + OPS ? 200 : 401)
        expect(await response.json()).toEqual(authorization === "Bearer " + OPS ? { forwarded: true } : { error: "unauthorized" })
      }
      expect(h.forwarded()).toBe(1)
    } finally { await h.close() }
  })

  test("without OPS_TOKEN /_ops/ is 404 for every caller, and the board routes still forward", async () => {
    const h = harness()
    try {
      await h.ready()
      for (const authorization of [null, "Bearer " + TOKEN]) {
        const response = await worker.fetch(new Request("http://x/_ops/bookmark", {
          ...(authorization === null ? {} : { headers: { authorization } }),
        }), h.env)
        expect(response.status).toBe(404)
      }
      const board = await worker.fetch(new Request("http://x/api/board", { headers: { authorization: "Bearer " + TOKEN } }), h.env)
      expect(board.status).toBe(200)
      expect(h.forwarded()).toBe(1)
    } finally { await h.close() }
  })

  test("OPS_TOKEN on /api/board is 401: it is not a board token", async () => {
    const OPS = "ab".repeat(32)
    const h = harness({ OPS_TOKEN: OPS })
    try {
      await h.ready()
      const response = await h.object.fetch(new Request("http://x/api/board/channels", { headers: { authorization: "Bearer " + OPS } }))
      expect(response.status).toBe(401)
    } finally { await h.close() }
  })
})

describe("many boards: the Worker routes /b/<name>, the registry answers /_ops/boards", () => {
  const OPS = "ab".repeat(32)
  const ops = { authorization: "Bearer " + OPS }

  test("a known name goes to that board's object with its path; an unknown or bad one is a 404, never forwarded", async () => {
    const h = harness({}, { boards: ["team-a"] })
    try {
      await h.ready()
      const known = await worker.fetch(new Request("http://x/b/team-a/api/board/channels?x=1"), h.env)
      expect(known.status).toBe(200)
      for (const path of ["/b/nope/api/board", "/b/Team-A/api/board", "/b/-x/api/board", "/b/a%2Fb/api/board"]) {
        const response = await worker.fetch(new Request("http://x" + path), h.env)
        expect(response.status).toBe(404)
        expect(await response.json()).toEqual({ error: "no such board" })
      }
      expect(h.sent).toEqual([{ board: "team-a", path: "/b/team-a/api/board/channels?x=1" }])
    } finally { await h.close() }
  })

  test("the default board answers at /api/board and at /b/board/api/board, which loses its prefix", async () => {
    const h = harness()
    try {
      await h.ready()
      await worker.fetch(new Request("http://x/api/board/channels"), h.env)
      await worker.fetch(new Request("http://x/b/board/api/board/channels"), h.env)
      expect(h.sent).toEqual([
        { board: "board", path: "/api/board/channels" },
        { board: "board", path: "/api/board/channels" },
      ])
      expect(h.registryCalls).toEqual(["has:board"])
    } finally { await h.close() }
  })

  test("a named board's /_ops/ needs OPS_TOKEN and reaches its object at /_ops/", async () => {
    const h = harness({ OPS_TOKEN: OPS }, { boards: ["team-a"] })
    try {
      await h.ready()
      expect((await worker.fetch(new Request("http://x/b/team-a/_ops/bookmark"), h.env)).status).toBe(401)
      expect((await worker.fetch(new Request("http://x/b/team-a/_ops/bookmark", { headers: ops }), h.env)).status).toBe(200)
      expect(h.sent).toEqual([{ board: "team-a", path: "/_ops/bookmark" }])
    } finally { await h.close() }
  })

  test("/_ops/boards: 404 without OPS_TOKEN, 401 without it in the header, then list, create and refuse a taken name", async () => {
    const off = harness()
    try {
      await off.ready()
      expect((await worker.fetch(new Request("http://x/_ops/boards"), off.env)).status).toBe(404)
    } finally { await off.close() }

    const h = harness({ OPS_TOKEN: OPS })
    try {
      await h.ready()
      expect((await worker.fetch(new Request("http://x/_ops/boards", { headers: { authorization: "Bearer " + TOKEN } }), h.env)).status).toBe(401)
      const create = (name: unknown) => worker.fetch(new Request("https://w.dev/_ops/boards", {
        method: "POST", headers: ops, body: JSON.stringify({ name }),
      }), h.env)
      const made = await create("team-b")
      expect(made.status).toBe(201)
      expect(await made.json()).toEqual({ name: "team-b", createdAt: "2026-11-30T00:00:00.000Z", url: "https://w.dev/b/team-b/api/board" })
      expect((await create("team-b")).status).toBe(409)
      expect((await create("Bad Name")).status).toBe(400)
      const listed = await worker.fetch(new Request("https://w.dev/_ops/boards", { headers: ops }), h.env)
      expect(await listed.json()).toEqual({ boards: [
        { name: "board", createdAt: "2026-11-30T00:00:00.000Z", url: "https://w.dev/api/board" },
        { name: "team-b", createdAt: "2026-11-30T00:00:00.000Z", url: "https://w.dev/b/team-b/api/board" },
      ] })
      expect(h.forwarded()).toBe(0)
    } finally { await h.close() }
  })

  test("a named board's object serves Board under /b/<name>/api/board", async () => {
    const h = harness({ BOARD_PUBLIC_URL: "https://w.dev/api/board" }, { name: "team-a" })
    try {
      await h.ready()
      const auth = { headers: { authorization: "Bearer " + TOKEN } }
      const response = await h.object.fetch(new Request("https://w.dev/b/team-a/api/board/channels", auth))
      console.log("named board:", response.status, (await response.clone().text()).slice(0, 200))
      expect(response.status).toBe(200)
    } finally { await h.close() }
  })
})
