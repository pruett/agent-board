import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { describeCheck, ensurePostgres, type RunResult, type Tools } from "../packages/cli/src/postgres.ts"

/** Fake pg_isready, brew, psql and createdb: each answers from `state`, and every call is recorded. */
const fake = (state: { up: boolean; installed?: boolean; startFails?: boolean; startsUp?: boolean; db?: boolean }) => {
  const calls: Array<string> = []
  const ok = (stdout = ""): RunResult => ({ exitCode: 0, stdout, stderr: "" })
  const tools: Tools = {
    find: (name) => `/bin/${name}`,
    sleep: () => Effect.void,
    run: (argv) =>
      Effect.sync(() => {
        const [bin, ...args] = argv
        const line = [bin!.slice("/bin/".length), ...args].join(" ")
        calls.push(line)
        if (line.startsWith("pg_isready")) return { exitCode: state.up ? 0 : 2, stdout: "", stderr: "" }
        if (line.startsWith("brew list")) return state.installed === false ? { exitCode: 1, stdout: "", stderr: "" } : ok("postgresql@17 17.6")
        if (line.startsWith("brew services start")) {
          if (state.startFails) return { exitCode: 1, stdout: "", stderr: "Error: Failure while executing launchctl bootstrap" }
          if (state.startsUp !== false) state.up = true
          return ok()
        }
        if (line.startsWith("psql")) {
          return state.db ? ok("1") : { exitCode: 2, stdout: "", stderr: "psql: error: FATAL:  database \"agent_board\" does not exist" }
        }
        if (line.startsWith("createdb")) {
          state.db = true
          return ok()
        }
        return { exitCode: 127, stdout: "", stderr: "unknown" }
      }),
  }
  return { tools, calls }
}

const url = "postgres://kevin@localhost:5432/agent_board"

describe("up's Postgres check", () => {
  test("running, database there: nothing started or created", async () => {
    const { tools, calls } = fake({ up: true, db: true })
    const check = await Effect.runPromise(ensurePostgres(url, tools))
    expect(describeCheck(check)).toBe("postgres: running")
    expect(calls).toEqual(["pg_isready -h localhost -p 5432 -t 2", "psql --no-password -h localhost -p 5432 -U kevin -d agent_board -Atc select 1"])
  })

  test("down: brew services start, wait, then createdb a missing database", async () => {
    const { tools, calls } = fake({ up: false, db: false })
    const check = await Effect.runPromise(ensurePostgres(url, tools))
    expect(describeCheck(check)).toBe("postgres: started (brew services start postgresql@17); created database agent_board")
    expect(calls).toContain("brew services start postgresql@17")
    expect(calls.at(-1)).toBe("createdb --no-password -h localhost -p 5432 -U kevin agent_board")
  })

  test("failed: brew cannot start it, it never comes up, it is not installed, or it is remote", async () => {
    const said = async (state: Parameters<typeof fake>[0], at = url) =>
      describeCheck(await Effect.runPromise(ensurePostgres(at, fake(state).tools)))
    expect(await said({ up: false, startFails: true })).toBe(
      "postgres: failed: brew services start postgresql@17: Error: Failure while executing launchctl bootstrap",
    )
    expect(await said({ up: false, startsUp: false })).toStartWith(
      "postgres: failed: started postgresql@17, but localhost:5432 is not accepting connections after 20s",
    )
    expect(await said({ up: false, installed: false })).toBe(
      "postgres: failed: Postgres at localhost:5432 is not accepting connections; brew install postgresql@17",
    )
    expect(await said({ up: false }, "postgres://db.example:5432/agent_board")).toBe(
      "postgres: failed: Postgres at db.example:5432 is not accepting connections",
    )
  })

  test("a password goes to PGPASSWORD, never into argv or a reason", async () => {
    const seen: Array<Readonly<Record<string, string>> | undefined> = []
    const { tools, calls } = fake({ up: true, db: false })
    const watching: Tools = { ...tools, run: (argv, env) => (seen.push(env), tools.run(argv, env)) }
    await Effect.runPromise(ensurePostgres("postgres://kevin:s3cret@localhost:5432/agent_board", watching))
    expect(calls.join(" ")).not.toContain("s3cret")
    expect(seen.at(-1)).toEqual({ PGPASSWORD: "s3cret" })
  })
})
