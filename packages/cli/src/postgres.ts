/**
 * The board's local Postgres, as `up` manages it: Homebrew's postgresql@18 as a brew service
 * (launchd keeps it up across reboots; brew owns upgrades and its log). `up` checks it with
 * pg_isready, starts the service when it is down, and creates the board's database when it is
 * missing. Every program runs through `Tools`, so tests can fake pg_isready, brew, psql and createdb.
 */
import { existsSync } from "node:fs"
import { Effect } from "effect"

/** The Postgres major the board runs on, here and hosted. `.postgres-version` says the same (test/repo-rules). */
export const major = 18

/** The Homebrew formula the board's Postgres comes from. */
export const formula = `postgresql@${major}`

/**
 * The local server's port: 5400 plus the major, so each major's brew service has its own and two
 * can run side by side (README, "Postgres versions").
 */
export const localPort = 5400 + major

/** Where Homebrew lives: Apple silicon, then Intel. */
const brewPrefixes = ["/opt/homebrew", "/usr/local"] as const

/** The brew service's log, which HQ's `ab-postgres` pane tails; none when Homebrew is not here. */
export const brewLogPath = (exists: (path: string) => boolean = existsSync): string | undefined =>
  brewPrefixes.map((p) => `${p}/var/log/${formula}.log`).find(exists)

/**
 * A Postgres program of the board's major: in the formula's keg first, so another major's pg_dump
 * earlier on the PATH is never the one that runs (pg_dump refuses a server newer than itself);
 * else on the PATH, else in Homebrew's bin.
 */
export const findPgTool = (
  name: string,
  exists: (path: string) => boolean = existsSync,
  which: (name: string) => string | null = Bun.which,
): string | undefined =>
  brewPrefixes.map((p) => `${p}/opt/${formula}/bin/${name}`).find(exists) ??
    which(name) ??
    brewPrefixes.map((p) => `${p}/bin/${name}`).find(exists)

export type RunResult = { readonly exitCode: number; readonly stdout: string; readonly stderr: string }

/** What `ensurePostgres` runs programs with, and how it waits. */
export type Tools = {
  /** The path of a program, or none when it is not installed. */
  readonly find: (name: string) => string | undefined
  readonly run: (argv: ReadonlyArray<string>, env?: Readonly<Record<string, string>>) => Effect.Effect<RunResult>
  readonly sleep: (ms: number) => Effect.Effect<void>
}

/** The real programs: found with `findPgTool`, run with Bun.spawn. */
export const systemTools: Tools = {
  find: (name) => name === "brew" ? (Bun.which("brew") ?? brewPrefixes.map((p) => `${p}/bin/brew`).find(existsSync)) : findPgTool(name),
  run: (argv, env) =>
    Effect.promise(async () => {
      try {
        const child = Bun.spawn([...argv], {
          env: { ...process.env, ...env },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        })
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        return { exitCode, stdout, stderr }
      } catch (e) {
        return { exitCode: 127, stdout: "", stderr: e instanceof Error ? e.message : String(e) }
      }
    }),
  sleep: (ms) => Effect.sleep(ms),
}

/** Where a connection string points, split for the Postgres programs' -h/-p/-U flags. */
type Target = {
  readonly host: string
  readonly port: string
  readonly user?: string
  readonly password?: string
  readonly dbname: string
  readonly local: boolean
}

const targetOf = (databaseUrl: string): Target | undefined => {
  try {
    const u = new URL(databaseUrl)
    if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") return undefined
    const host = decodeURIComponent(u.hostname) || "localhost"
    const dbname = decodeURIComponent(u.pathname.replace(/^\//, ""))
    return {
      host,
      port: u.port || "5432",
      ...(u.username ? { user: decodeURIComponent(u.username) } : {}),
      ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
      dbname: dbname || (u.username ? decodeURIComponent(u.username) : "postgres"),
      local: /^(localhost|127\.0\.0\.1|\[?::1\]?)$/.test(host) || host.startsWith("/"),
    }
  } catch {
    return undefined
  }
}

/** What `up` reports: `postgres: running | started | failed: <reason>`, and the database if it made it. */
export type PostgresCheck =
  | { readonly state: "running" | "started"; readonly created?: string }
  | { readonly state: "failed"; readonly reason: string }

export const describeCheck = (check: PostgresCheck): string =>
  check.state === "failed"
    ? `postgres: failed: ${check.reason}`
    : `postgres: ${check.state}${check.state === "started" ? ` (brew services start ${formula})` : ""}${
      check.created === undefined ? "" : `; created database ${check.created}`
    }`

/** How long `ensurePostgres` waits for a service it started to accept connections. */
const startWaitMs = 20_000
const pollMs = 250

/** The last non-empty line a program printed, for a reason. */
const said = (r: RunResult, password?: string): string => {
  const text = (r.stderr.trim() || r.stdout.trim()).split("\n").filter((l) => l.trim() !== "").at(-1) ?? `exit ${r.exitCode}`
  return password === undefined ? text : text.split(password).join("[redacted]")
}

/**
 * Make the board's Postgres usable: running (starting the brew service when it is down and the
 * database is on this machine), with the board's database in it (created when missing).
 */
export const ensurePostgres = (databaseUrl: string, tools: Tools = systemTools): Effect.Effect<PostgresCheck> =>
  Effect.gen(function*() {
    const target = targetOf(databaseUrl)
    if (target === undefined) return { state: "failed", reason: "[board] databaseUrl is not a postgres:// URL" } as const
    const where = `${target.host}:${target.port}`
    const pgIsready = tools.find("pg_isready")
    if (pgIsready === undefined) return { state: "failed", reason: `pg_isready is not installed; brew install ${formula}` } as const
    const conn = ["-h", target.host, "-p", target.port]
    const ready = tools.run([pgIsready, ...conn, "-t", "2"]).pipe(Effect.map((r) => r.exitCode))

    let state: "running" | "started" = "running"
    let code = yield* ready
    if (code === 3) return { state: "failed", reason: `pg_isready could not check ${where}` } as const
    if (code !== 0) {
      if (!target.local) return { state: "failed", reason: `Postgres at ${where} is not accepting connections` } as const
      const brew = tools.find("brew")
      if (brew === undefined) {
        return { state: "failed", reason: `Postgres at ${where} is not accepting connections, and Homebrew is not installed` } as const
      }
      const installed = yield* tools.run([brew, "list", "--versions", formula])
      if (installed.exitCode !== 0 || installed.stdout.trim() === "") {
        return { state: "failed", reason: `Postgres at ${where} is not accepting connections; brew install ${formula}` } as const
      }
      const started = yield* tools.run([brew, "services", "start", formula])
      if (started.exitCode !== 0) return { state: "failed", reason: `brew services start ${formula}: ${said(started)}` } as const
      for (let waited = 0; code !== 0 && waited < startWaitMs; waited += pollMs) {
        yield* tools.sleep(pollMs)
        code = yield* ready
      }
      if (code !== 0) {
        return {
          state: "failed",
          reason: `started ${formula}, but ${where} is not accepting connections after ${startWaitMs / 1000}s; see ${
            brewLogPath() ?? `${formula}.log`
          }`,
        } as const
      }
      state = "started"
    }

    // The database: psql says whether it exists; createdb makes it when it does not.
    const env: Record<string, string> = target.password === undefined ? {} : { PGPASSWORD: target.password }
    const userFlag = target.user === undefined ? [] : ["-U", target.user]
    const psql = tools.find("psql")
    const createdb = tools.find("createdb")
    if (psql === undefined || createdb === undefined) {
      return { state: "failed", reason: `${psql === undefined ? "psql" : "createdb"} is not installed; brew install ${formula}` } as const
    }
    const probe = yield* tools.run([psql, "--no-password", ...conn, ...userFlag, "-d", target.dbname, "-Atc", "select 1"], env)
    if (probe.exitCode === 0) return { state }
    if (!/database "[^"]*" does not exist/.test(probe.stderr)) {
      return { state: "failed", reason: `could not open database ${target.dbname}: ${said(probe, target.password)}` } as const
    }
    const made = yield* tools.run([createdb, "--no-password", ...conn, ...userFlag, target.dbname], env)
    if (made.exitCode !== 0) {
      return { state: "failed", reason: `createdb ${target.dbname}: ${said(made, target.password)}` } as const
    }
    return { state, created: target.dbname }
  })
