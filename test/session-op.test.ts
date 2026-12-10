/**
 * A session never runs `op` (#16411). With AGENT_BOARD_ROLE/TASK/PROJECT set, as the runner sets them
 * for a session, every agent-board command uses the values the runner handed it in its environment
 * and never spawns `op`, even when every secret in config.toml is an op:// reference. A stub `op`
 * first on the PATH records each call; the test fails if any command made one.
 */
import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const MAIN = resolve(import.meta.dir, "../packages/cli/src/main.ts")

describe("a session never runs op", () => {
  const home = mkdtempSync(join(tmpdir(), "ab-session-op-"))
  const bin = join(home, "bin")
  const log = join(home, "op-calls.log")
  mkdirSync(bin)
  // Answers like a signed-in op would, so a caller that got this far would go on as if it worked.
  writeFileSync(join(bin, "op"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nprintf 'op-value-0123456789abcdef0123456789abcdef'\n`)
  chmodSync(join(bin, "op"), 0o755)
  writeFileSync(log, "")
  const cfg = join(home, "cfg", "agent-board")
  mkdirSync(cfg, { recursive: true })
  const ref = (field: string) => `"op://Personal/Agent Board/${field}"`
  writeFileSync(
    join(cfg, "config.toml"),
    [
      `url = "http://127.0.0.1:1/api/board"`,
      `machine = "m1"`,
      `serve = ["implementer"]`,
      `maxSessions = 1`,
      `defaultRoot = "${home}"`,
      `token = ${ref("token")}`,
      ``,
      `[env]`,
      `TYPESAFE_API_KEY = ${ref("typesafe")}`,
      ``,
      `[board]`,
      `databaseUrl = ${ref("DATABASE_URL")}`,
      `tokens = ${ref("tokens")}`,
      `port = 1`,
      ``,
      `[gateway]`,
      `boardToken = ${ref("gateway_token")}`,
      `port = 1`,
      ``,
    ].join("\n"),
    { mode: 0o600 },
  )
  // A session's environment: its role, task and project, and the values the runner read for it.
  const env = {
    PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "cfg"),
    XDG_STATE_HOME: join(home, "state"),
    AGENT_BOARD_ROLE: "implementer",
    AGENT_BOARD_TASK: "1",
    AGENT_BOARD_PROJECT: "p",
    AGENT_BOARD_MACHINE: "m1",
    AGENT_BOARD_HOST: "headless",
    AGENT_BOARD_TOKEN: "session-token-0123456789abcdef0123456789abcdef",
    TYPESAFE_API_KEY: "session-typesafe-key",
  }

  // Client commands, the board's and the gateway's servers, backups, the owner's token commands and
  // the runner: each runs until it ends or for 20 seconds (the long-running ones), then is stopped.
  const commands: ReadonlyArray<ReadonlyArray<string>> = [
    ["inbox"],
    ["context", "show"],
    ["thread", "1"],
    ["tree", "p"],
    ["done", "result"],
    ["ask", "question"],
    ["remember", "note"],
    ["machine"],
    ["config", "show"],
    ["board", "serve", "--quiet"],
    ["board", "backup", "--dir", join(home, "backups")],
    ["gateway", "serve"],
    ["token", "list"],
    ["token", "new", "--role", "implementer", "--project", "p", "--machine", "m1", "--op", "op://Personal/Agent Board/new"],
    ["runner"],
  ]

  test("no agent-board command spawns op, with every secret in config.toml an op:// reference", async () => {
    await Promise.all(
      commands.map(async (args) => {
        const proc = Bun.spawn([process.execPath, "--no-env-file", MAIN, ...args], {
          env,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          timeout: 20_000,
        })
        await proc.exited
      }),
    )
    expect(readFileSync(log, "utf8").split("\n").filter((l) => l !== "")).toEqual([])
  }, 60_000)

  test("the stub op records a call made outside a session, so the test above can fail", async () => {
    const outside = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("AGENT_BOARD_")))
    const proc = Bun.spawn([process.execPath, "--no-env-file", MAIN, "inbox"], { env: outside, stdout: "ignore", stderr: "ignore", timeout: 15_000 })
    await proc.exited
    expect(readFileSync(log, "utf8")).toContain("read --no-newline op://Personal/Agent Board/token")
  }, 30_000)
})
