import { describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Redacted } from "effect"
import { loadBoardSettings, loadConnection, loadGatewaySettings, loadStartSettings } from "../packages/cli/src/config.ts"
import { serveInspector } from "@agent-board/server"
import { startTestBoard, tempDir } from "./support/board.ts"

describe("config sibling .env loading", () => {
  test("loads secrets from XDG_CONFIG_HOME/agent-board/.env while explicit env vars win", async () => {
    const xdg = tempDir("ab-env")
    const dir = join(xdg, "agent-board")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "config.toml"),
      [
        'url = "http://localhost:8788/api/board"',
        'token = "$BOARD_TOKEN"',
        "[board]",
        'databaseUrl = "$DATABASE_URL"',
        "[gateway]",
        'boardToken = "$GATEWAY_BOARD_TOKEN"',
        'ownerBoardToken = "$GATEWAY_OWNER_BOARD_TOKEN"',
      ].join("\n"),
    )
    writeFileSync(
      join(dir, ".env"),
      [
        'BOARD_TOKEN="tok_from_dotenv"',
        'DATABASE_URL="postgres://u:p@db.example.com/ab"',
        'GATEWAY_BOARD_TOKEN="gw_from_dotenv"',
        'GATEWAY_OWNER_BOARD_TOKEN="gw_owner_from_dotenv"',
      ].join("\n"),
    )

    const conn = await Effect.runPromise(loadConnection({ XDG_CONFIG_HOME: xdg }))
    expect(conn.mode).toBe("direct")
    expect(Redacted.value(conn.token)).toBe("tok_from_dotenv")

    const override = await Effect.runPromise(loadConnection({ XDG_CONFIG_HOME: xdg, BOARD_TOKEN: "tok_override" }))
    expect(Redacted.value(override.token)).toBe("tok_override")

    const boardCfg = await Effect.runPromise(loadBoardSettings({ XDG_CONFIG_HOME: xdg }))
    expect(Redacted.value(boardCfg.databaseUrl)).toBe("postgres://u:p@db.example.com/ab")

    const gwCfg = await Effect.runPromise(loadGatewaySettings({ XDG_CONFIG_HOME: xdg }))
    expect(Redacted.value(gwCfg.boardToken)).toBe("gw_from_dotenv")
    expect(gwCfg.ownerBoardToken ? Redacted.value(gwCfg.ownerBoardToken) : undefined).toBe("gw_owner_from_dotenv")
  })

  test("reports all missing secrets with .env bootstrap instructions and catches op:// refs", async () => {
    const xdg = tempDir("ab-missing")
    const dir = join(xdg, "agent-board")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "config.toml"),
      [
        'url = "http://localhost:8788/api/board"',
        'token = "$BOARD_TOKEN"',
        "[board]",
        'databaseUrl = "$DATABASE_URL"',
        "[gateway]",
        'boardToken = "$GATEWAY_BOARD_TOKEN"',
        'ownerBoardToken = "$GATEWAY_OWNER_BOARD_TOKEN"',
      ].join("\n"),
    )

    // Missing .env altogether: start reports all 4 missing vars up front + bootstrap snippet
    const startFail = await Effect.runPromise(Effect.result(loadStartSettings({}, { XDG_CONFIG_HOME: xdg })))
    expect(startFail._tag).toBe("Failure")
    if (startFail._tag === "Failure") {
      const msg = startFail.failure.message
      expect(msg).toContain("BOARD_TOKEN")
      expect(msg).toContain("DATABASE_URL")
      expect(msg).toContain("GATEWAY_BOARD_TOKEN")
      expect(msg).toContain("GATEWAY_OWNER_BOARD_TOKEN")
      expect(msg).toContain(".env was not found")
      expect(msg).toContain("umask 077")
      expect(msg).toContain("--no-gateway")
    }

    // Existing partial .env: does not silently fall back on $DATABASE_URL and lists only remaining missing keys
    writeFileSync(join(dir, ".env"), 'BOARD_TOKEN="tok_only"\n')
    const partialFail = await Effect.runPromise(Effect.result(loadBoardSettings({ XDG_CONFIG_HOME: xdg })))
    expect(partialFail._tag).toBe("Failure")
    if (partialFail._tag === "Failure") {
      const msg = partialFail.failure.message
      expect(msg).toContain("DATABASE_URL")
      expect(msg).not.toContain("BOARD_TOKEN")
      expect(msg).toContain(".env exists, but does not define")
    }

    // Legacy op:// ref gets called out explicitly
    const opXdg = tempDir("ab-op")
    mkdirSync(join(opXdg, "agent-board"), { recursive: true })
    writeFileSync(join(opXdg, "agent-board", "config.toml"), 'url = "http://localhost:8788/api/board"\ntoken = "op://Personal/Agent Board/token"\n')
    const opFail = await Effect.runPromise(Effect.result(loadConnection({ XDG_CONFIG_HOME: opXdg })))
    expect(opFail._tag).toBe("Failure")
    if (opFail._tag === "Failure") {
      expect(opFail.failure.message).toContain("op:// references")
      expect(opFail.failure.message).toContain("BOARD_TOKEN")
    }
  })
})

describe("serveInspector", () => {
  test("serves HTML shell, embedded /app.js bundle, and proxies authenticated /board/me", async () => {
    const tb = await startTestBoard()
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function*() {
            const insp = yield* serveInspector({
              boardUrl: tb.url,
              token: Redacted.make(tb.ownerToken),
              port: 0,
            })

            const htmlRes = yield* Effect.promise(() => fetch(`${insp.url}/`))
            expect(htmlRes.status).toBe(200)
            const html = yield* Effect.promise(() => htmlRes.text())
            expect(html).toContain("/app.js")

            const jsRes = yield* Effect.promise(() => fetch(`${insp.url}/app.js`))
            expect(jsRes.status).toBe(200)
            expect(jsRes.headers.get("content-type")).toContain("text/javascript")
            expect((yield* Effect.promise(() => jsRes.text())).length).toBeGreaterThan(10_000)

            const meRes = yield* Effect.promise(() =>
              fetch(`${insp.url}/board/me`, {
                headers: { "x-inspect-token": "page", "sec-fetch-site": "same-origin" },
              }),
            )
            expect(meRes.status).toBe(200)
            const me = (yield* Effect.promise(() => meRes.json())) as { handle?: string }
            expect(me.handle).toBe("owner")
          }),
        ),
      )
    } finally {
      await tb.close()
    }
  })
})
