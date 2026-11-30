/**
 * Many boards on one Worker. Each board is its own Durable Object, found by name
 * (`idFromName`), and served under `/b/<name>/api/board`. The first board, `board`, also keeps
 * its old address, `/api/board`, so clients that predate names still reach it.
 *
 * A registry object lists the names, so `agent-board new|list` has somewhere to write and read,
 * and an unknown name is a 404 instead of a new, empty board:
 *
 *   GET  /_ops/boards                  every board: name, when it was made, its URL
 *   POST /_ops/boards {"name": "…"}    make a board (201), or 409 if the name is taken
 *
 * No `cloudflare:workers` import here, so tests can use it with fakes.
 */
import { Schema } from "effect"

/** The board that predates names: its object, its URL (`/api/board`) and its files (`files/`) stay where they were. */
export const DEFAULT_BOARD = "board"

/** Lowercase letters, digits and dashes, starting with a letter or digit: safe in a URL path and an R2 key. */
export const BoardName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/, {
    message: "a board name is 1–63 lowercase letters, digits or dashes, starting with a letter or digit",
  }),
)

export const CreateBoardBody = Schema.Struct({ name: BoardName })

/** Where a board lives, given the Worker's `BOARD_PUBLIC_URL` (the default board's URL). */
export function boardSite(name: string, publicUrl: string): { url: string; basePath: string; filesPrefix: string } {
  if (name === DEFAULT_BOARD) return { url: publicUrl, basePath: "/api/board", filesPrefix: "files/" }
  const basePath = `/b/${name}/api/board`
  return { url: publicUrl ? new URL(publicUrl).origin + basePath : "", basePath, filesPrefix: `files/${name}/` }
}

/** What the Worker does with a path. */
export type Route =
  | { readonly kind: "registry" }
  | { readonly kind: "board"; readonly name: string; readonly path: string; readonly ops: boolean }
  | { readonly kind: "bad-name" }

/**
 * `/b/<name>/…` goes to that board. Its `/_ops/…` and the default board's whole path lose the
 * `/b/<name>` prefix, since those handlers answer at the root; a named board's Board is mounted
 * at its prefixed path, so the rest keep it. Anything else is the default board, as before.
 */
export function route(pathname: string): Route {
  if (pathname === "/_ops/boards") return { kind: "registry" }
  const match = /^\/b\/([^/]+)(\/.*)?$/.exec(pathname)
  if (!match) return { kind: "board", name: DEFAULT_BOARD, path: pathname, ops: pathname.startsWith("/_ops/") }
  const name = match[1]!
  if (!Schema.is(BoardName)(name)) return { kind: "bad-name" }
  const rest = match[2] ?? "/"
  const ops = rest.startsWith("/_ops/")
  return { kind: "board", name, path: ops || name === DEFAULT_BOARD ? rest : pathname, ops }
}

export type BoardEntry = { readonly name: string; readonly createdAt: string }

/** The part of a Durable Object's SQL the registry uses. */
export type RegistrySql = { exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] } }

/** The registry's table, on its object's SQLite. The default board is always listed. */
export function makeRegistry(sql: RegistrySql, now: () => Date = () => new Date()) {
  sql.exec("create table if not exists boards (name text primary key, created_at text not null)")
  sql.exec("insert or ignore into boards (name, created_at) values (?, ?)", DEFAULT_BOARD, now().toISOString())
  return {
    list: (): BoardEntry[] =>
      (sql.exec("select name, created_at from boards order by created_at, name").toArray() as Array<{ name: string; created_at: string }>)
        .map((row) => ({ name: row.name, createdAt: row.created_at })),
    has: (name: string): boolean =>
      sql.exec("select 1 from boards where name = ?", name).toArray().length > 0,
    /** `undefined` when the name is taken. */
    create: (name: string): BoardEntry | undefined => {
      if (sql.exec("select 1 from boards where name = ?", name).toArray().length > 0) return undefined
      const entry = { name, createdAt: now().toISOString() }
      sql.exec("insert into boards (name, created_at) values (?, ?)", entry.name, entry.createdAt)
      return entry
    },
  }
}

export type Registry = ReturnType<typeof makeRegistry>

/** The registry as the Worker reaches it: over RPC, so every call is async. */
export type RegistryStub = { [K in keyof Registry]: (...args: Parameters<Registry[K]>) => Promise<ReturnType<Registry[K]>> }

/** `/_ops/boards`, already past the OPS_TOKEN check. `origin` builds each board's URL. */
export async function registryFetch(request: Request, registry: RegistryStub, origin: string): Promise<Response> {
  const withUrl = (entry: BoardEntry) => ({ ...entry, url: origin + boardSite(entry.name, origin + "/api/board").basePath })
  if (request.method === "GET") return Response.json({ boards: (await registry.list()).map(withUrl) })
  if (request.method !== "POST") return Response.json({ error: "no such operation" }, { status: 404 })
  const body = Schema.decodeUnknownOption(CreateBoardBody)(await request.json().catch(() => undefined))
  if (body._tag === "None")
    return Response.json({ error: 'send {"name": "<board>"}: 1–63 lowercase letters, digits or dashes' }, { status: 400 })
  const created = await registry.create(body.value.name)
  if (!created) return Response.json({ error: `board ${body.value.name} already exists` }, { status: 409 })
  return Response.json(withUrl(created), { status: 201 })
}
