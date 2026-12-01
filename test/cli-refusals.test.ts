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

describe("who is calling, and errors as JSON", () => {
  const withoutRole = (value: string | undefined) => {
    const env = session({ BOARD_ROLE: value ?? "" })
    if (value === undefined) delete (env as Record<string, string | undefined>).BOARD_ROLE
    return { ...env, XDG_CONFIG_HOME: join(dir, "cfg") }
  }

  test("session variables without BOARD_ROLE are an error naming BOARD_ROLE, never the owner", async () => {
    for (const value of [undefined, ""]) {
      const r = await runCli(["request", "act as owner?"], { env: withoutRole(value), cwd: dir })
      expect(r.code).not.toBe(0)
      expect(r.stderr).toContain("BOARD_ROLE")
      noToken(r)
    }
    // Only BOARD_PROJECT, even empty, is enough to make it a session.
    const r = await runCli(["request", "x"], { env: { ...cleanEnv(), XDG_CONFIG_HOME: join(dir, "cfg"), BOARD_PROJECT: "" }, cwd: dir })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain("BOARD_ROLE")
  })

  test("a malformed board URL is refused, naming the field", async () => {
    const r = await runCli(["init", "--url", "http://%", "--host", "headless"], { env: cleanEnv({ XDG_CONFIG_HOME: tempDir("ab-url") }), cwd: dir })
    expect(r.code).not.toBe(0)
    expect(r.stdout + r.stderr).toContain("--url")
    const s = await runCli(["inbox"], { env: session({ BOARD_ROLE: "lead", BOARD_URL: "http://%" }), cwd: dir })
    expect(s.code).not.toBe(0)
    expect(s.stderr).toContain("BOARD_URL")
    const cfg = tempDir("ab-badurl")
    await Bun.write(join(cfg, "agent-board", "config.json"), JSON.stringify({
      ...JSON.parse(readFileSync(join(dir, "cfg", "agent-board", "config.json"), "utf8")),
      url: "https://exa mple.com",
    }))
    const f = await runCli(["inbox"], { env: cleanEnv({ XDG_CONFIG_HOME: cfg }), cwd: dir })
    expect(f.code).not.toBe(0)
    expect(f.stderr).toContain("url")
  })

  test("with --json, a refusal is one JSON object on stderr and nothing on stdout", async () => {
    const r = await runCli(["assign", "reviewer", "check", "--json"], { env: session({ BOARD_ROLE: "implementer" }), cwd: dir })
    expect(r.code).not.toBe(0)
    expect(r.stdout).toBe("")
    expect(JSON.parse(r.stderr)).toEqual({ error: { tag: "NotAllowed", reason: "assign refused: an implementer has no role below it" } })

    const usage = await runCli(["role", "edit", "lead", "--json"], { env, cwd: dir })
    expect(usage.code).not.toBe(0)
    expect(usage.stdout).toBe("")
    const u = JSON.parse(usage.stderr) as { error: { tag: string; reason: string } }
    expect(u.error.tag).toBe("Usage")
    expect(u.error.reason).toContain("--file")

    const setting = await runCli(["setting", "set", "foldr.x", "y", "--json"], { env, cwd: dir })
    expect(JSON.parse(setting.stderr).error.tag).toBe("UnknownSetting")
    const missing = await runCli(["inbox", "--json"], { env: session({ BOARD_ROLE: "captain" }), cwd: dir })
    expect(JSON.parse(missing.stderr).error.reason).toContain("BOARD_ROLE")
    noToken(missing)
  })

  test("runner accepts --json and reaches its own checks", async () => {
    const r = await runCli(["runner", "--roles", "owner", "--json"], { env, cwd: dir })
    expect(r.code).not.toBe(0)
    expect(r.stdout).toBe("")
    expect(JSON.parse(r.stderr).error.reason).toContain("no roles to serve")
  })

  test("init saves the lease and session limit; a lease outside 30-3600 seconds is refused", async () => {
    const cfg = tempDir("ab-lease")
    const ok = await runCli(["init", "--url", NOWHERE, "--host", "headless", "--lease", "120", "--session-limit", "30"], { env: cleanEnv({ XDG_CONFIG_HOME: cfg }), cwd: dir })
    expect(ok.code).toBe(0)
    const saved = JSON.parse(readFileSync(join(cfg, "agent-board", "config.json"), "utf8"))
    expect([saved.lease, saved.sessionLimit]).toEqual([120, 30])
    const bad = await runCli(["init", "--url", NOWHERE, "--host", "headless", "--lease", "5", "--force"], { env: cleanEnv({ XDG_CONFIG_HOME: cfg }), cwd: dir })
    expect(bad.code).not.toBe(0)
    expect(bad.stderr).toContain("lease")
  })

  test("a settings file someone made readable by others is made private again", async () => {
    const path = join(dir, "cfg", "agent-board", "config.json")
    const { chmodSync, statSync } = await import("node:fs")
    chmodSync(path, 0o644)
    await runCli(["inbox"], { env, cwd: dir })
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })
})

describe("tokens stay out of error messages", () => {
  const escaped = 'short-"secret\nend'

  test("a malformed session token with characters JSON escapes is not printed, raw or escaped", async () => {
    const r = await runCli(["inbox"], { env: session({ BOARD_ROLE: "lead", BOARD_TOKEN: escaped }), cwd: dir })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain("BOARD_TOKEN")
    expect(r.stdout + r.stderr).not.toContain(JSON.stringify(escaped).slice(1, -1))
    expect(r.stdout + r.stderr).not.toContain("secret")
  })

  test("a settings file with a bad token or a wrong field type names the field and prints no token", async () => {
    const cfg = tempDir("ab-badtoken")
    const good = JSON.parse(readFileSync(join(dir, "cfg", "agent-board", "config.json"), "utf8"))
    const path = join(cfg, "agent-board", "config.json")
    await Bun.write(path, JSON.stringify({ ...good, tokens: { owner: escaped } }))
    const r = await runCli(["inbox", "--json"], { env: cleanEnv({ XDG_CONFIG_HOME: cfg }), cwd: dir })
    expect(r.code).not.toBe(0)
    expect(r.stdout + r.stderr).not.toContain(JSON.stringify(escaped).slice(1, -1))
    await Bun.write(path, JSON.stringify({ ...good, machine: 123 }))
    const m = await runCli(["inbox", "--json"], { env: cleanEnv({ XDG_CONFIG_HOME: cfg }), cwd: dir })
    expect(m.code).not.toBe(0)
    expect(m.stderr).toContain("machine")
    for (const token of Object.values(good.tokens as Record<string, string>)) expect(m.stdout + m.stderr).not.toContain(token)
  })

  test("an unreachable board's error carries no token", async () => {
    const r = await runCli(["inbox", "--json"], { env: session({ BOARD_ROLE: "lead" }), cwd: dir })
    expect(r.code).not.toBe(0)
    noToken(r)
  })
})
