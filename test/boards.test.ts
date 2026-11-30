import { describe, expect, test } from "bun:test"
import { boardSite, makeRegistry, route } from "../hosts/cloudflare/src/boards.ts"

describe("route", () => {
  test.each([
    ["/api/board/channels", { kind: "board", name: "board", path: "/api/board/channels", ops: false }],
    ["/_ops/bookmark", { kind: "board", name: "board", path: "/_ops/bookmark", ops: true }],
    ["/_ops/boards", { kind: "registry" }],
    ["/b/team-a/api/board", { kind: "board", name: "team-a", path: "/b/team-a/api/board", ops: false }],
    ["/b/team-a/_ops/restore", { kind: "board", name: "team-a", path: "/_ops/restore", ops: true }],
    ["/b/team-a/_ops", { kind: "board", name: "team-a", path: "/b/team-a/_ops", ops: false }],
    ["/b/board/api/board/x", { kind: "board", name: "board", path: "/api/board/x", ops: false }],
    ["/b/board", { kind: "board", name: "board", path: "/", ops: false }],
    ["/b/Team/api/board", { kind: "bad-name" }],
    ["/b/" + "a".repeat(64), { kind: "bad-name" }],
  ])("%s", (path, expected) => expect(route(path)).toEqual(expected as never))
})

describe("boardSite", () => {
  test("the default board keeps its URL, mount and files", () =>
    expect(boardSite("board", "https://w.dev/api/board")).toEqual({ url: "https://w.dev/api/board", basePath: "/api/board", filesPrefix: "files/" }))
  test("a named board is under /b/<name> on the same origin, its files under files/<name>/", () =>
    expect(boardSite("team-a", "https://w.dev/api/board")).toEqual({ url: "https://w.dev/b/team-a/api/board", basePath: "/b/team-a/api/board", filesPrefix: "files/team-a/" }))
  test("no public URL (local dev): Board infers it", () => expect(boardSite("team-a", "").url).toBe(""))
})

describe("makeRegistry", () => {
  const sql = () => {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite")
    const db = new DatabaseSync(":memory:")
    return { exec: (query: string, ...values: unknown[]) => { const rows = /^\s*select/i.test(query) ? db.prepare(query).all(...values as never[]) : (db.prepare(query).run(...values as never[]), []); return { toArray: () => rows } } }
  }
  let t = 0
  const clock = () => new Date(Date.UTC(2026, 10, 30, 0, 0, t++))

  test("lists the default board, makes new ones once, and survives being opened again", () => {
    const store = sql()
    const registry = makeRegistry(store, clock)
    expect(registry.list().map((b) => b.name)).toEqual(["board"])
    expect(registry.create("team-a")?.name).toBe("team-a")
    expect(registry.create("team-a")).toBeUndefined()
    expect(registry.has("team-a")).toBe(true)
    expect(registry.has("team-b")).toBe(false)
    expect(makeRegistry(store, clock).list().map((b) => b.name)).toEqual(["board", "team-a"])
  })
})
