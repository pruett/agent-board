/** The config file: atomic mode-600 writes (also concurrent), config init/show and init --force, and an older layout refused. */
import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Effect, Redacted, Result } from "effect"
import { platformLayer, readSettings, schemaLine, settingsPath, writeRawConfig, writeSettings } from "../packages/cli/src/settings.ts"
import { encodeToml } from "../packages/cli/src/toml.ts"

test("concurrent writes keep config.toml atomic", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-config-compat-atomic-"))
  const path = join(dir, "config.toml")
  const values = Array.from({ length: 4 }, (_, i) => ({ i, data: "x".repeat(100_000 * i) }))
  try {
    let failures = 0
    let invalidFiles = 0
    let incompleteFiles = 0
    for (let attempt = 0; attempt < 10; attempt++) {
      const results = await Effect.runPromise(
        Effect.all(values.map((value) => writeRawConfig(value, path).pipe(Effect.result)), { concurrency: "unbounded" }).pipe(
          Effect.provide(platformLayer),
        ),
      )
      failures += results.filter(Result.isFailure).length
      const final = readFileSync(path, "utf8")
      if (!values.some((value) => final === encodeToml(value, { first: schemaLine }))) incompleteFiles++
      try { Bun.TOML.parse(final) } catch { invalidFiles++ }
    }
    expect(incompleteFiles).toBe(0)
    expect(invalidFiles).toBe(0)
    expect(failures).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("comments, XDG paths, non-settings keys and mode 600 survive a settings rewrite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-config-compat-settings-"))
  try {
    const path = await Effect.runPromise(settingsPath({ XDG_CONFIG_HOME: dir }).pipe(Effect.provide(platformLayer)))
    expect(path).toBe(join(dir, "agent-board", "config.toml"))
    mkdirSync(join(dir, "agent-board"))
    const raw = {
      url: "https://example.com/api/board", machine: "m1", token: "fixture-token-".repeat(4),
      serve: ["lead"], host: "headless", maxSessions: 2, defaultRoot: "/tmp/work",
      models: { mine: { harness: "claude", id: "m-1" } }, extra: { retained: true },
    }
    writeFileSync(path, `# config\n${encodeToml(raw)}`, { mode: 0o644 })
    await Effect.runPromise(Effect.gen(function*() {
      const settings = yield* readSettings(path)
      expect(settings.serve).toEqual(["lead"])
      expect(Redacted.value(settings.token)).toBe(raw.token)
      yield* writeSettings({ ...settings, machine: "m2" }, path)
    }).pipe(Effect.provide(platformLayer)))
    expect(Bun.TOML.parse(readFileSync(path, "utf8"))).toMatchObject({ machine: "m2", serve: ["lead"], models: raw.models, extra: raw.extra })
    expect(statSync(path).mode & 0o777).toBe(0o600)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("config init and show, repeated init, init --force preserve local customizations and comments", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-config-compat-cli-"))
  const path = join(dir, "agent-board", "config.toml")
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
    // A commented file with the schema line first, the template and every role prompt inline.
    const written = readFileSync(path, "utf8")
    expect(written.startsWith("#:schema ./config.schema.json\n# ")).toBe(true)
    expect(written).toContain("\n[roles.lead]\nprompt = '''\nYou are the lead")
    expect(written).toContain("\n[prompt]\ntemplate = '''\n")
    expect(existsSync(join(dir, "agent-board", "config.schema.json"))).toBe(true)
    expect(existsSync(join(dir, "agent-board", "prompts"))).toBe(false)
    const initArgs = ["init", "--url", "https://example.com/api/board", "--token", token, "--machine", "m1", "--json"]
    expect((await cli(initArgs)).code).toBe(0)
    const customized = readFileSync(path, "utf8")
      .replace("[roles.lead]\n", "# my lead\n[roles.lead]\nmodel = \"opus\" # bigger\n") + "\n# kept\n[extra]\nretained = true\n"
    writeFileSync(path, customized)
    const refused = await cli(initArgs)
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain("--force")
    expect((await cli([...initArgs, "--force"])).code).toBe(0)
    const text = readFileSync(path, "utf8")
    const saved = Bun.TOML.parse(text) as { roles: { lead: { model: string } }; extra: unknown; machine: string }
    expect(saved.roles.lead.model).toBe("opus")
    expect(saved.extra).toEqual({ retained: true })
    // Everything below the board settings is kept as written.
    expect(text.slice(text.indexOf("\ndefaultHarness"))).toBe(customized.slice(customized.indexOf("\ndefaultHarness")))
    expect((await cli(["prompt", "show", "lead"])).stdout).toContain("You are the lead")
    expect((await cli(["config", "init"])).stdout).toContain("kept  agent settings")
    expect((await cli(["config", "show", "--json"])).code).toBe(0)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("an older layout (a roles list, typesafeApiKey) is refused, naming config.toml and where the key lives now", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-config-compat-old-"))
  const path = join(dir, "config.toml")
  const base = { url: "https://example.com/api/board", machine: "m1", token: "fixture-token-".repeat(4), maxSessions: 1, defaultRoot: "/tmp/w" }
  try {
    for (const [old, now] of [
      [{ roles: ["lead"] }, "roles as a list (now serve)"],
      [{ serve: ["lead"], typesafeApiKey: "ts-1" }, "typesafeApiKey (now TYPESAFE_API_KEY in [env])"],
    ] as const) {
      writeFileSync(path, encodeToml({ ...base, ...old }))
      const failed = await Effect.runPromise(Effect.flip(readSettings(path)).pipe(Effect.provide(platformLayer)))
      expect(failed.message).toContain(`config file ${path} has ${now}`)
      expect(failed.message).not.toContain(base.token)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
