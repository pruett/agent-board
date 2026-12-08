import { describe, expect, test } from "bun:test"
import { Effect, Exit, Option, Redacted } from "effect"
import { decodeBoardAuth, decodeBoardConfig, defaultDatabaseUrl } from "../packages/cli/src/settings.ts"
import { configJsonSchema } from "../packages/cli/src/agentsConfig.ts"
import { backupName, pgDumpTarget, toPrune } from "../packages/cli/src/backup.ts"
import { databaseFailure, defaultHostname, describeDatabase, messageOf, serve } from "@agent-board/board-server"
import { sha256Hex } from "@board/auth-token"

const decode = (raw: Record<string, unknown>, env: Record<string, string> = {}) =>
  Effect.runSyncExit(decodeBoardConfig(raw, "config.toml", { XDG_STATE_HOME: "/state", ...env }))
const refusal = (exit: Exit.Exit<unknown, { message: string }>) =>
  Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "succeeded"

describe("[board] in config.toml", () => {
  test("absent: none", () => {
    expect(decode({ url: "http://localhost:8788/api/board" })).toEqual(Exit.succeed(Option.none()))
  })

  test("defaults: port from the url, files under the state folder", () => {
    const exit = decode({ url: "http://localhost:8788/api/board", board: { databaseUrl: "postgres://localhost/board" } })
    const config = Option.getOrThrow(Exit.isSuccess(exit) ? exit.value : Option.none())
    expect(config.port).toBe(8788)
    expect(config.files).toBe("/state/agent-board/files")
    expect(config.url).toBe("http://localhost:8788/api/board")
    expect(Redacted.value(config.databaseUrl)).toBe("postgres://localhost/board")
  })

  test("no databaseUrl: the local brew Postgres's agent_board as the current user; an explicit one wins", () => {
    expect(defaultDatabaseUrl("kevin")).toBe("postgres://kevin@localhost:5432/agent_board")
    const empty = decode({ url: "http://localhost:8788/api/board", board: {} })
    const derived = Option.getOrThrow(Exit.isSuccess(empty) ? empty.value : Option.none())
    expect(Redacted.value(derived.databaseUrl)).toBe(defaultDatabaseUrl())
    expect(derived.databaseDerived).toBe(true)
    const exit = decode({ url: "http://localhost:8788/api/board", board: { databaseUrl: "postgres://elsewhere:6543/b" } })
    const explicit = Option.getOrThrow(Exit.isSuccess(exit) ? exit.value : Option.none())
    expect(Redacted.value(explicit.databaseUrl)).toBe("postgres://elsewhere:6543/b")
    expect(explicit.databaseDerived).toBe(false)
  })

  test("$NAME reads the database url from the environment; port and files override", () => {
    const exit = decode(
      { url: "https://board.example/api/board", board: { databaseUrl: "$BOARD_DB", port: 9000, files: "/data/files" } },
      { BOARD_DB: "postgres://u:p@db/board" },
    )
    const config = Option.getOrThrow(Exit.isSuccess(exit) ? exit.value : Option.none())
    expect(Redacted.value(config.databaseUrl)).toBe("postgres://u:p@db/board")
    expect(config.port).toBe(9000)
    expect(config.files).toBe("/data/files")
    // The url's default port, when it names none and port is unset.
    const https = decode({ url: "https://board.example/api/board", board: { databaseUrl: "postgres://db/board" } })
    expect(Exit.isSuccess(https) && Option.getOrThrow(https.value).port).toBe(443)
  })

  test("refuses an unset $NAME, naming it, and a bad port", () => {
    expect(refusal(decode({ url: "http://localhost:8788/api/board", board: { databaseUrl: "$NOPE" } }))).toContain("$NOPE")
    expect(refusal(decode({ url: "http://localhost:8788/api/board", board: { databaseUrl: "x", port: 70000 } }))).toContain("port")
    expect(refusal(decode({ board: { databaseUrl: "x" } }))).toContain("url")
  })

  test("config.schema.json describes [board] for editors", () => {
    const board = (configJsonSchema() as { properties: Record<string, any> }).properties.board
    expect(board.required ?? []).toEqual([])
    expect(board.properties.port).toMatchObject({ minimum: 1, maximum: 65535 })
    for (const key of ["databaseUrl", "port", "files", "ownerId", "ownerHandle", "tokens"]) expect(board.properties[key].description).toBeString()
    expect(board.properties.ownerId.description).toContain("token:user:pruett")
    expect(board.description).toContain("board serve")
  })
})

describe("board serve's token settings, from config.toml", () => {
  const TOKEN = "t".repeat(40)
  const auth = (raw: Record<string, unknown>, env: Record<string, string> = {}) =>
    Effect.runSyncExit(decodeBoardAuth({ url: "http://localhost:8788/api/board", ...raw }, "config.toml", env))
  const ok = (exit: ReturnType<typeof auth>) => {
    if (Exit.isFailure(exit)) throw new Error(refusal(exit))
    return exit.value
  }

  test("the top-level token, owner token:user:pruett by default, no agent tokens; nothing from BOARD_* env", () => {
    const a = ok(auth({ token: TOKEN, board: { databaseUrl: "x" } }, {
      BOARD_TOKEN: "e".repeat(40),
      BOARD_OWNER_ID: "token:user:env",
      BOARD_OWNER_HANDLE: "env",
      BOARD_TOKENS: "{}",
    }))
    expect(Redacted.value(a.token)).toBe(TOKEN)
    expect(a).toMatchObject({ ownerId: "token:user:pruett", ownerHandle: "pruett" })
    expect(a.agents).toBeUndefined()
  })

  test("ownerId, ownerHandle and tokens from [board]; $NAME for the token and tokens", () => {
    const a = ok(auth(
      { token: "$TOK", board: { databaseUrl: "x", ownerId: "token:user:kevin", ownerHandle: "kevin", tokens: "$AGENTS" } },
      { TOK: TOKEN, AGENTS: "{}" },
    ))
    expect(Redacted.value(a.token)).toBe(TOKEN)
    expect(a).toMatchObject({ ownerId: "token:user:kevin", ownerHandle: "kevin" })
    expect(Redacted.value(a.agents!)).toBe("{}")
    expect(ok(auth({ token: TOKEN, board: { databaseUrl: "x", tokens: "{\"a\":1}" } })).agents).toBeDefined()
  })

  test("refuses a missing token and an unset $NAME, naming the setting", () => {
    expect(refusal(auth({ board: { databaseUrl: "x" } }))).toContain("top-level token")
    expect(refusal(auth({ token: "$NOPE", board: { databaseUrl: "x" } }))).toContain("token: $NOPE")
    expect(refusal(auth({ token: TOKEN, board: { databaseUrl: "x", tokens: "$NOPE" } }))).toContain("[board] tokens: $NOPE")
  })

  test("serve refuses bad settings naming the config key, never the token", async () => {
    const tried = (settings: { token?: string; ownerId?: string; agents?: string }) =>
      Effect.runPromise(Effect.scoped(serve({
        url: "http://127.0.0.1:1/api/board",
        port: 1,
        databaseUrl: Redacted.make("postgres://localhost:1/none"),
        files: "/nonexistent",
        write: () => {},
        auth: {
          token: Redacted.make(settings.token ?? TOKEN),
          ownerId: settings.ownerId ?? "token:user:pruett",
          ownerHandle: "pruett",
          ...(settings.agents === undefined ? {} : { agents: Redacted.make(settings.agents) }),
        },
      }))).then(() => "started", (e: unknown) => messageOf(e))
    const short = await tried({ token: "short-secret" })
    expect(short).toContain("token:")
    expect(short).toContain("at least 32")
    expect(short).not.toContain("short-secret")
    expect(await tried({ ownerId: "kevin" })).toContain("[board] ownerId")
    expect(await tried({ agents: "[]" })).toContain("[board] tokens must be a JSON object")
    const clash = await tried({ agents: JSON.stringify({ [await sha256Hex("a".repeat(40))]: { id: "token:agent:pruett", handle: "x" } }) })
    expect(clash).toContain("[board] ownerId")
  })

  test("a closed port says where and what to do", async () => {
    const message = await Effect.runPromise(Effect.scoped(serve({
      url: "http://127.0.0.1:1/api/board",
      port: 1,
      databaseUrl: Redacted.make("postgres://kevin:s3cretpw@localhost:1/agent_board"),
      files: "/nonexistent",
      write: () => {},
      auth: { token: Redacted.make(TOKEN), ownerId: "token:user:pruett", ownerHandle: "pruett" },
    }))).then(() => "started", (e: unknown) => messageOf(e))
    expect(message).toBe(
      "could not reach Postgres at postgres://kevin@localhost:1/agent_board (connection refused): is it running? agent-board up starts it (brew services start postgresql@17)",
    )
  })

  test("an AggregateError with no message of its own is named by its inner errors", () => {
    const refused = Object.assign(new AggregateError([
      Object.assign(new Error("connect ECONNREFUSED ::1:5432"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }),
    ], ""), { code: "ECONNREFUSED" })
    expect(messageOf(refused)).toBe("connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432")
    const remote = databaseFailure("could not migrate", Redacted.make("postgres://db.example/board"), (t) => t)(refused)
    expect(remote.message).toBe("could not reach Postgres at postgres://db.example/board (connection refused): is it running?")
    const other = databaseFailure("could not migrate", Redacted.make("postgres://db/board"), (t) => t)(new Error("database \"board\" does not exist"))
    expect(other.message).toBe("could not migrate: database \"board\" does not exist")
  })

  test("a missing database (SQLSTATE 3D000) says how to make it", () => {
    const missing = Object.assign(new Error("database \"agent_board\" does not exist"), { code: "3D000" })
    const local = databaseFailure("could not migrate", Redacted.make("postgres://kevin@localhost:5432/agent_board"), (t) => t)(missing)
    expect(local.message).toBe(
      "Postgres at postgres://kevin@localhost:5432/agent_board has no such database: agent-board up creates it, or createdb it",
    )
  })
})

describe("board serve's startup lines", () => {
  test("the database url loses its password", () => {
    expect(describeDatabase("postgres://kevin:s3cret@db.example:5432/board?sslmode=require"))
      .toBe("postgres://kevin@db.example:5432/board?sslmode=require")
    expect(describeDatabase("postgres://localhost:55432/board_test")).toBe("postgres://localhost:55432/board_test")
    expect(describeDatabase("postgres://db/board?password=s3cret")).not.toContain("s3cret")
    expect(describeDatabase("host=db password=s3cret")).not.toContain("s3cret")
  })

  test("listens on loopback when the url is loopback, else everywhere", () => {
    expect(defaultHostname("http://localhost:8788/api/board")).toBe("127.0.0.1")
    expect(defaultHostname("http://127.0.0.1:8788/api/board")).toBe("127.0.0.1")
    expect(defaultHostname("https://board.example/api/board")).toBe("0.0.0.0")
  })
})

describe("board backup", () => {
  test("dump names sort by time", () => {
    expect(backupName(new Date("2026-12-08T20:15:00.123Z"))).toBe("board-20261208T201500Z.dump")
  })

  test("keeps the newest dumps and ignores other files", () => {
    const names = Array.from({ length: 16 }, (_, i) => backupName(new Date(Date.UTC(2026, 11, i + 1, 3, 30))))
    const pruned = toPrune([...names, "notes.txt", "board-x.dump", `${names[0]}.tmp`].reverse(), 14)
    expect(pruned).toEqual([names[0]!, names[1]!])
    expect(toPrune(names.slice(0, 3), 14)).toEqual([])
  })

  test("the password goes to PGPASSWORD, not argv", () => {
    expect(pgDumpTarget("postgres://kevin:p%40ss@db:5432/board")).toEqual({ dbname: "postgres://kevin@db:5432/board", password: "p@ss" })
    expect(pgDumpTarget("postgres://db/board")).toEqual({ dbname: "postgres://db/board" })
  })
})
