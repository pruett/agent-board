/** The config file stays compatible: atomic mode-600 writes (also concurrent), legacy keys, config init/show and init --force. */
import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Effect, Redacted, Result } from "effect"
import { platformLayer, readSettings, settingsPath, writeRawConfig, writeSettings } from "../packages/cli/src/settings.ts"

test("concurrent writes keep config.json atomic", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-config-compat-atomic-"))
  const path = join(dir, "config.json")
  const values = Array.from({ length: 4 }, (_, i) => ({ i, data: "x".repeat(100_000 * i) }))
  try {
    let failures = 0
    let invalidJsonFiles = 0
    let incompleteFiles = 0
    for (let attempt = 0; attempt < 10; attempt++) {
      const results = await Effect.runPromise(
        Effect.all(values.map((value) => writeRawConfig(value, path).pipe(Effect.result)), { concurrency: "unbounded" }).pipe(
          Effect.provide(platformLayer),
        ),
      )
      failures += results.filter(Result.isFailure).length
      const final = readFileSync(path, "utf8")
      if (!values.some((value) => final === JSON.stringify(value, null, 2) + "\n")) incompleteFiles++
      try { JSON.parse(final) } catch { invalidJsonFiles++ }
    }
    expect(incompleteFiles).toBe(0)
    expect(failures).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("legacy roles, JSONC, XDG paths, non-settings keys and mode 600 survive a settings rewrite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-config-compat-settings-"))
  try {
    const path = await Effect.runPromise(settingsPath({ XDG_CONFIG_HOME: dir }).pipe(Effect.provide(platformLayer)))
    expect(path).toBe(join(dir, "agent-board", "config.json"))
    mkdirSync(join(dir, "agent-board"))
    const raw = {
      url: "https://example.com/api/board", machine: "m1", token: "fixture-token-".repeat(4),
      roles: ["lead"], host: "headless", maxSessions: 2, defaultRoot: "/tmp/work",
      models: { mine: { harness: "claude", id: "m-1" } }, extra: { retained: true },
    }
    writeFileSync(path, `// config\n${JSON.stringify(raw)}\n`, { mode: 0o644 })
    await Effect.runPromise(Effect.gen(function*() {
      const settings = yield* readSettings(path)
      expect(settings.serve).toEqual(["lead"])
      expect(Redacted.value(settings.token)).toBe(raw.token)
      yield* writeSettings({ ...settings, machine: "m2" }, path)
    }).pipe(Effect.provide(platformLayer)))
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ machine: "m2", serve: ["lead"], models: raw.models, extra: raw.extra })
    expect(statSync(path).mode & 0o777).toBe(0o600)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("config init and show, repeated init, init --force preserve local customizations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-config-compat-cli-"))
  const path = join(dir, "agent-board", "config.json")
  const token = "fixture-token-".repeat(4)
  const cli = async (args: string[]) => {
    const child = Bun.spawn([process.execPath, "--no-env-file", resolve(import.meta.dir, "../packages/cli/src/main.ts"), ...args], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, XDG_CONFIG_HOME: dir }, stdout: "pipe", stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(stdout + stderr).not.toContain(token)
    return { code, stdout, stderr }
  }
  try {
    expect((await cli(["config", "show", "--json"])).code).toBe(0)
    expect((await cli(["config", "init"])).code).toBe(0)
    const initArgs = ["init", "--url", "https://example.com/api/board", "--token", token, "--host", "headless", "--machine", "m1", "--json"]
    expect((await cli(initArgs)).code).toBe(0)
    const raw = JSON.parse(readFileSync(path, "utf8"))
    raw.roles.lead.model = "opus"
    raw.extra = { retained: true }
    writeFileSync(path, `// customized\n${JSON.stringify(raw)}`)
    const refused = await cli(initArgs)
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain("--force")
    expect((await cli([...initArgs, "--force"])).code).toBe(0)
    const saved = JSON.parse(readFileSync(path, "utf8"))
    expect(saved.roles.lead.model).toBe("opus")
    expect(saved.extra).toEqual({ retained: true })
    expect((await cli(["config", "init"])).stdout).toContain("kept  agent settings")
    expect((await cli(["config", "show", "--json"])).code).toBe(0)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
