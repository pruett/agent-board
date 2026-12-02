/**
 * For the CLI tests: a real VB 0.57.0 board served over HTTP on a free local port, with the one
 * token every role shares, and a way to run `agent-board` as a separate process with a clean environment. Nothing here reads the
 * repo's `.env` or the real `~/.config`.
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { ConfigProvider, Effect } from "effect"
import { board } from "@vercel/board"
import { a2, a2SqliteStore, memoryBlob, sqlTables } from "@board/internals"
import { nodeSqlDriver } from "@board/sql-node"
import { boardDb, registerDriver } from "@board/sql"
import { type Authenticate, makeTokenAuth } from "@board/auth-token"

/** The CLI's entry point. */
export const MAIN = resolve(import.meta.dir, "../../packages/cli/src/main.ts")

/** The board's token, shared by every role. */
export const TOKEN = "cli-test-person-token-".repeat(3)

export interface ServedBoard {
  /** The board's mount, `http://127.0.0.1:<port>/api/board`. */
  readonly url: string
  /** The board's token. */
  readonly token: string
  readonly close: () => void
}

/** A fresh board on a free port. */
export const serveBoard = (): ServedBoard => {
  const name = "cli-" + crypto.randomUUID()
  const driver = nodeSqlDriver(":memory:")
  const unregister = registerDriver(name, driver)
  const store = { log: a2SqliteStore({ path: name }), tables: sqlTables(boardDb(driver)), close: async () => {} }
  const auth: Authenticate = Effect.runSync(makeTokenAuth.pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        BOARD_TOKEN: TOKEN,
        BOARD_OWNER_ID: "token:user:person",
        BOARD_OWNER_HANDLE: "person",
      }),
    ),
  ))
  let team: ReturnType<typeof board> | undefined
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => team!.fetch(req) })
  const url = `http://127.0.0.1:${server.port}/api/board`
  team = board({ url, backend: a2({ store, blob: memoryBlob() }), authenticate: (req) => auth(req) })
  return {
    url,
    token: TOKEN,
    close: () => {
      server.stop(true)
      unregister()
      driver.close()
    },
  }
}

/** A fresh, empty directory under the system temp dir. */
export const tempDir = (prefix: string) => mkdtempSync(join(tmpdir(), `${prefix}-`))

/** The environment every CLI process gets: only what it needs, never the test's own. */
export const cleanEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: process.env.HOME ?? tmpdir(),
  TMPDIR: tmpdir(),
  ...extra,
})

export interface CliResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** Run `agent-board <args>` to the end, from `cwd`, with exactly `env`. */
export const runCli = async (
  args: ReadonlyArray<string>,
  options: { readonly env: Record<string, string>; readonly cwd: string; readonly stdin?: string },
): Promise<CliResult> => {
  const proc = Bun.spawn([process.execPath, "--no-env-file", MAIN, ...args], {
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

/** Wait until `check` holds, polling every 100 ms, for at most `ms`. */
export const until = async (check: () => Promise<boolean> | boolean, ms: number, what: string) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(100)
  }
  throw new Error(`timed out waiting for ${what}`)
}
