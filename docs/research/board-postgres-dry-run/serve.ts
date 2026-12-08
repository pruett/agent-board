/**
 * Dry-run server (#8409): Board 0.68.0 on a throwaway Postgres.
 * bun --no-env-file serve.ts <connectionString> [port]
 * Every request is the owner (token:user:pruett), so reads see what the owner saw on the old board.
 * The `x-dry-actor` header picks another principal id, to read as an agent.
 * Run from a scratch project with @vercel/board@0.68.0 and pg installed, not from this repo (it pins 0.57.0).
 */
import { board } from "@vercel/board"
import { postgres } from "@vercel/board/backend-postgres"

const connectionString = process.argv[2] ?? "postgres://postgres@localhost:55432/board_dryrun"
const port = Number(process.argv[3] ?? 8799)

const files = new Map<string, { data: Uint8Array; contentType: string }>()
const blob = {
  put: async (key: string, data: Uint8Array, contentType: string) => void files.set(key, { data, contentType }),
  get: async (key: string) => files.get(key) ?? null,
}

const backend = postgres({ connectionString, blob, autoMigrate: false })
const team = board({
  url: `http://localhost:${port}/api/board`,
  basePath: "/api/board",
  backend,
  authenticate: async (request) => {
    const id = request.headers.get("x-dry-actor") ?? "token:user:pruett"
    return { id, kind: "person" as const, handle: id.split(":").at(-1)! }
  },
})

const server = Bun.serve({ port, idleTimeout: 60, fetch: (request) => team.fetch(request) })
console.log(`dry-run board on ${server.url}api/board -> ${connectionString}`)
const stop = async () => { server.stop(true); await backend.close(); process.exit(0) }
process.on("SIGINT", stop)
process.on("SIGTERM", stop)
