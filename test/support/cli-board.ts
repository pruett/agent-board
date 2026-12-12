/**
 * For the CLI tests: a real VB 0.74.1 board, kept in memory, served over HTTP on a free local port, with the one
 * token every role shares, and a way to run `agent-board` as a separate process with a clean environment. Nothing here reads the
 * repo's `.env` or the real `~/.config`.
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { format } from "node:util"
import { Effect, Redacted, Runtime } from "effect"
import { board } from "@vercel/board"
import { local } from "@vercel/board/backend-local"
import { type Authenticate, makeTokenAuthFrom } from "@board/auth-token"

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

/** A fresh board on a free port; `env` adds to the board's environment (`BOARD_TOKENS`, for agent tokens). */
export const serveBoard = (env: Record<string, string> = {}): ServedBoard => {
  const backend = local({ memory: true })
  const agents = env.BOARD_TOKENS
  const auth: Authenticate = Effect.runSync(makeTokenAuthFrom({
    token: Redacted.make(TOKEN),
    ownerId: "token:user:person",
    ownerHandle: "person",
    ...(agents === undefined ? {} : { agents: Redacted.make(agents) }),
  }))
  let team: ReturnType<typeof board> | undefined
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => team!.fetch(req) })
  const url = `http://127.0.0.1:${server.port}/api/board`
  team = board({ url, backend, authenticate: (req) => auth(req) })
  return {
    url,
    token: TOKEN,
    close: () => {
      server.stop(true)
      void backend.close()
    },
  }
}

/** A fresh, empty directory under the system temp dir. */
export const tempDir = (prefix: string) => mkdtempSync(join(tmpdir(), `${prefix}-`))

/** The tests' state home: the temp folder isolate.ts made, so nothing reaches the live runner's `~/.local/state`. */
export const testStateHome = (): string => {
  const dir = process.env.XDG_STATE_HOME
  if (dir === undefined || dir === "") throw new Error("test/support/isolate.ts did not run: XDG_STATE_HOME is unset")
  return dir
}

/**
 * The environment every CLI process gets: only what it needs, never the test's own. The state home
 * is the tests' temp folder, unless `extra` names its own HOME (state then lives under that).
 */
export const cleanEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: process.env.HOME ?? tmpdir(),
  TMPDIR: tmpdir(),
  ...(extra.HOME === undefined ? { XDG_STATE_HOME: testStateHome() } : {}),
  // isolate.ts: git reads the tests' config, not this Mac's.
  ...(process.env.GIT_CONFIG_GLOBAL === undefined ? {} : { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: "1" }),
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

/**
 * Run `agent-board <args>` in this process, with exactly `env` as process.env and from `cwd`, and
 * its console output captured: no new bun per call. The exit code is the one the real command
 * would exit with. Calls run one at a time, since each takes over process.env and the console.
 */
export const runCliHere = (
  args: ReadonlyArray<string>,
  options: { readonly env: Record<string, string>; readonly cwd: string },
): Promise<CliResult> => {
  const mine = queue.then(() => runOnce(args, options))
  queue = mine.then(() => undefined, () => undefined)
  return mine
}
let queue: Promise<void> = Promise.resolve()

const runOnce = async (
  args: ReadonlyArray<string>,
  options: { readonly env: Record<string, string>; readonly cwd: string },
): Promise<CliResult> => {
  const { main } = await import("../../packages/cli/src/main.ts")
  // The CLI's own copy of the Bun platform, as main.ts runs with (the repo root does not depend on it).
  const { BunServices } = await import(Bun.resolveSync("@effect/platform-bun", resolve(import.meta.dir, "../../packages/cli/src")))
  const saved = { env: { ...process.env }, cwd: process.cwd(), log: console.log, error: console.error, info: console.info, warn: console.warn }
  let stdout = ""
  let stderr = ""
  console.log = console.info = (...a: Array<unknown>) => void (stdout += format(...a) + "\n")
  console.error = console.warn = (...a: Array<unknown>) => void (stderr += format(...a) + "\n")
  for (const k of Object.keys(process.env)) delete process.env[k]
  Object.assign(process.env, options.env)
  process.chdir(options.cwd)
  try {
    const exit = await Effect.runPromiseExit(main(args).pipe(Effect.provide(BunServices.layer)))
    let code = -1
    Runtime.defaultTeardown(exit, (c) => void (code = c))
    return { code, stdout, stderr }
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k]
    Object.assign(process.env, saved.env)
    process.chdir(saved.cwd)
    Object.assign(console, { log: saved.log, error: saved.error, info: saved.info, warn: saved.warn })
  }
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
