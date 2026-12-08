import { describe, expect, test } from "bun:test"
import { Effect, Exit, Option, Redacted } from "effect"
import { decodeBoardConfig } from "../packages/cli/src/settings.ts"
import { configJsonSchema } from "../packages/cli/src/agentsConfig.ts"
import { backupName, pgDumpTarget, toPrune } from "../packages/cli/src/backup.ts"
import { defaultHostname, describeDatabase } from "@agent-board/board-server"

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

  test("$NAME reads the database url from the environment; port and files override", () => {
    const exit = decode(
      { url: "https://board.example/api/board", board: { databaseUrl: "$AGENT_BOARD_DATABASE_URL", port: 9000, files: "/data/files" } },
      { AGENT_BOARD_DATABASE_URL: "postgres://u:p@db/board" },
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
    expect(board.required).toEqual(["databaseUrl"])
    expect(board.properties.port).toMatchObject({ minimum: 1, maximum: 65535 })
    for (const key of ["databaseUrl", "port", "files"]) expect(board.properties[key].description).toBeString()
    expect(board.description).toContain("board serve")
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
