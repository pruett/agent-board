/**
 * The agent-board command's refusals and usage errors, and who-is-calling from the environment.
 * None of these reach a board: each is refused before any call, so the URL points nowhere.
 */
import { beforeAll, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { cleanEnv, runCli, tempDir } from "./support/cli-board.ts"

const NOWHERE = "http://127.0.0.1:9/api/board"
const TOKEN = "a-session-token-that-must-never-be-printed-anywhere"
let dir: string
let env: Record<string, string>

const session = (extra: Record<string, string>) => ({
  ...cleanEnv(),
  BOARD_URL: NOWHERE,
  BOARD_TOKEN: TOKEN,
  BOARD_MACHINE: "m1",
  BOARD_PROJECT: "demo",
  BOARD_TASK: "1",
  ...extra,
})

const noToken = (r: { stdout: string; stderr: string }) => {
  expect(r.stdout).not.toContain(TOKEN)
  expect(r.stderr).not.toContain(TOKEN)
}

beforeAll(async () => {
  dir = tempDir("ab-refusals")
  env = cleanEnv({ XDG_CONFIG_HOME: join(dir, "cfg") })
  expect((await runCli(["init", "--url", NOWHERE, "--machine", "m1", "--host", "headless"], { env, cwd: dir })).code).toBe(0)
  expect((await runCli(["tokens", "mint"], { env, cwd: dir })).code).toBe(0)
})

describe("agent-board refusals", () => {
  test("assign as an implementer exits non-zero with the reason", async () => {
    const r = await runCli(["assign", "reviewer", "check it"], { env: session({ BOARD_ROLE: "implementer" }), cwd: dir })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain("assign refused: an implementer has no role below it")
    noToken(r)
  })

  test("an unknown setting is refused", async () => {
    const r = await runCli(["setting", "set", "foldr.x", "y"], { env, cwd: dir })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain("foldr.x refused: not a setting")
  })

  test("role edit without --file is a usage error", async () => {
    const r = await runCli(["role", "edit", "lead"], { env, cwd: dir })
    expect(r.code).not.toBe(0)
    expect(r.stdout + r.stderr).toContain("Missing required flag: --file")
  })

  test("text from an argument and --file at once is a usage error", async () => {
    const r = await runCli(["done", "x", "--file", join(dir, "nope")], { env: session({ BOARD_ROLE: "implementer" }), cwd: dir })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain("not both")
  })

  test("a session missing a variable names it, and never prints the token", async () => {
    const env = session({ BOARD_ROLE: "lead" })
    delete (env as Record<string, string | undefined>).BOARD_MACHINE
    const r = await runCli(["inbox"], { env, cwd: dir })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain("BOARD_MACHINE")
    noToken(r)
  })

  test("a malformed session token is named, not printed", async () => {
    const r = await runCli(["inbox"], { env: session({ BOARD_ROLE: "lead", BOARD_TOKEN: "short-secret-xyz" }), cwd: dir })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain("BOARD_TOKEN")
    expect(r.stderr).not.toContain("short-secret-xyz")
  })

  test("an unknown role in the session is named", async () => {
    const r = await runCli(["inbox"], { env: session({ BOARD_ROLE: "captain" }), cwd: dir })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain("BOARD_ROLE")
  })

  test("a malformed settings file names the field", async () => {
    const cfg = tempDir("ab-badcfg")
    const bad = cleanEnv({ XDG_CONFIG_HOME: cfg })
    await Bun.write(join(cfg, "agent-board", "config.json"), JSON.stringify({ url: NOWHERE, machine: "M 1" }))
    const r = await runCli(["inbox"], { env: bad, cwd: dir })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain("machine")
  })

  test("the settings file is private to its owner", async () => {
    const { mode } = await import("node:fs").then((fs) => fs.statSync(join(dir, "cfg", "agent-board", "config.json")))
    expect(mode & 0o777).toBe(0o600)
  })

  test("--skill prints the manual", async () => {
    const r = await runCli(["--skill"], { env: cleanEnv(), cwd: dir })
    expect(r.code).toBe(0)
    const manual = readFileSync(resolve(import.meta.dir, "../packages/cli/manual.md"), "utf8")
    expect(r.stdout.trimEnd()).toBe(manual.trimEnd())
  })
})
