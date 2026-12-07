/** The agent settings in config.json: harnesses, models, roles and env, layered over the built-in defaults. */
import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, type FileSystem, Option, type Path, Redacted, Result } from "effect"
import { type AgentsConfig, buildPrompt, mergeLayers, promptTexts, resolveAgent } from "@agent-board/runner"
import { loadAgents, rolePrompt } from "../packages/cli/src/agentsConfig.ts"
import { detectHost, platformLayer, readSettings, writeSettings } from "../packages/cli/src/settings.ts"

/** Run a config effect with the Bun file system. */
const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  Effect.runPromise(effect.pipe(Effect.provide(platformLayer)))

const config = (file: AgentsConfig["file"], prompts: AgentsConfig["prompts"] = {}): AgentsConfig => ({ file, prompts })

const base = config({
  defaultHarness: "claude",
  harnesses: {
    claude: { command: ["claude", "--permission-mode", "auto"] },
    codex: { command: ["codex"], printArgs: ["exec"] },
  },
  models: { fable: { harness: "claude", id: "claude-fable-5-2" }, codex: { harness: "codex" } },
  roles: { orchestrator: { model: "fable" }, reviewer: { model: "codex", args: ["--full-auto"] } },
})

describe("resolveAgent", () => {
  test("a model name brings its harness and id; a model without an id passes no flag", () => {
    const o = Result.getOrThrow(resolveAgent(base, "orchestrator"))
    expect(o).toMatchObject({ harness: "claude", model: "claude-fable-5-2", command: ["claude", "--permission-mode", "auto", "--model", "claude-fable-5-2"] })
    const r = Result.getOrThrow(resolveAgent(base, "reviewer"))
    expect(r).toMatchObject({ harness: "codex", command: ["codex", "--full-auto"], printArgs: ["exec"] })
    expect(r.model).toBeUndefined()
  })

  test("the role's model wins over the board's; the board's fills in; an unknown name is a raw id", () => {
    expect(Result.getOrThrow(resolveAgent(base, "orchestrator", { "orchestrator.model": "x" })).model).toBe("claude-fable-5-2")
    expect(Result.getOrThrow(resolveAgent(base, "lead", { "lead.model": "fable" })).model).toBe("claude-fable-5-2")
    expect(Result.getOrThrow(resolveAgent(base, "lead", { "lead.model": "opus" })).command).toEqual(["claude", "--permission-mode", "auto", "--model", "opus"])
    expect(Result.getOrThrow(resolveAgent(base, "lead")).command).toEqual(["claude", "--permission-mode", "auto"])
  })

  test("env layers file < harness < role; $NAME reads the runner's env, hidden in the prompt env", () => {
    const c = config({
      ...base.file,
      env: { A: "file", B: "file", KEY: "$TOKEN_X" },
      harnesses: { claude: { command: ["claude"], env: { B: "harness", C: "harness" } } },
      roles: { lead: { env: { C: "role", MISSING: "${NOPE}" } } },
    })
    const a = Result.getOrThrow(resolveAgent(c, "lead", {}, { TOKEN_X: "abc" }))
    expect(a.env).toEqual({ A: "file", B: "harness", C: "role", KEY: "abc" })
    expect(a.promptEnv).toEqual({ A: "file", B: "harness", C: "role", KEY: "[hidden]" })
    expect(a.secrets).toEqual(["abc"])
    expect(a.unset).toEqual(["MISSING"])
  })

  test("a harness the file does not define is an error naming who asked for it", () => {
    const bad = config({ ...base.file, models: { m: { harness: "gemini" } }, roles: { lead: { model: "m" } } })
    const r = resolveAgent(bad, "lead")
    expect(Result.isFailure(r)).toBe(true)
    if (Result.isFailure(r)) expect(r.failure.reason).toContain("model m names harness gemini")
  })
})

describe("mergeLayers", () => {
  test("objects merge, arrays replace, null removes", () => {
    expect(mergeLayers({ a: { x: 1, y: [1, 2] }, b: 1 }, { a: { y: [3] }, b: null, c: 2 })).toEqual({ a: { x: 1, y: [3] }, c: 2 })
  })
})

describe("loadAgents", () => {
  const home = () => {
    const dir = mkdtempSync(join(tmpdir(), "ab-agents-"))
    mkdirSync(join(dir, "agent-board", "prompts"), { recursive: true })
    return dir
  }

  test("no file: the built-in harnesses and models", async () => {
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: home() } }))
    expect(Object.keys(loaded.file.harnesses ?? {})).toEqual(["claude", "codex"])
    expect(loaded.file.models?.fable).toEqual({ harness: "claude", id: "claude-fable-5-2" })
  })

  test("the machine's config layers over the built-in defaults and reads its prompt and template files", async () => {
    const dir = home()
    const cfg = join(dir, "agent-board")
    writeFileSync(join(cfg, "prompts", "lead.md"), "Lead well.\n")
    writeFileSync(join(cfg, "prompts", "t.md"), "T {{task}}")
    writeFileSync(join(cfg, "config.json"), JSON.stringify({
      templateFile: "prompts/t.md",
      harnesses: { claude: { command: ["claude", "--verbose"] } },
      roles: { lead: { model: "opus", promptFile: "prompts/lead.md" } },
    }))
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))
    expect(loaded.file.harnesses?.claude).toEqual({ command: ["claude", "--verbose"], modelFlag: "--model" })
    expect(loaded.file.harnesses?.codex).toBeDefined()
    expect(loaded.prompts).toEqual({ lead: "Lead well.\n" })
    expect(loaded.template).toBe("T {{task}}")
    expect(Result.getOrThrow(resolveAgent(loaded, "lead")).command).toEqual(["claude", "--verbose", "--model", "claude-opus-5-5"])
  })

  test("the old commands still apply, under the config's own agent settings", async () => {
    const settings = { commands: { reviewer: ["codex"], lead: ["claude", "-x"] } } as never
    const dir = home()
    writeFileSync(join(dir, "agent-board", "config.json"), JSON.stringify({ roles: { lead: { command: ["mine"] } } }))
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir }, settings }))
    expect(Result.getOrThrow(resolveAgent(loaded, "reviewer")).command).toEqual(["codex"])
    expect(Result.getOrThrow(resolveAgent(loaded, "lead")).command).toEqual(["mine"])
  })

  test("board settings and an older roles list in the same file are not agent settings", async () => {
    const dir = home()
    writeFileSync(join(dir, "agent-board", "config.json"), JSON.stringify({
      url: "http://x/api/board", token: "t".repeat(40), roles: ["lead"], models: { mine: { harness: "claude", id: "m-1" } },
    }))
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))
    expect(loaded.file.models?.mine).toEqual({ harness: "claude", id: "m-1" })
    expect(loaded.file.roles).toEqual({})
  })

  test("the prompt's texts are in the built-in defaults: template, idle, every verb, every role", async () => {
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: home() } }))
    const texts = Result.getOrThrow(promptTexts(loaded.file))
    expect(texts.template).toContain("{{role_prompt}}")
    expect(texts.idle).toContain("## No task yet")
    expect(texts.commands.done).toContain("agent-board done")
    expect(texts.roles.lead).toContain("You are the lead")
  })

  test("a machine overrides the template, a role prompt and a verb line inline in config.json", async () => {
    const dir = home()
    writeFileSync(join(dir, "agent-board", "config.json"), JSON.stringify({
      prompt: {
        template: ["MINE {{role}}", "{{commands}}", "{{role_prompt}}"],
        commands: { done: "`agent-board done \"<what>\"`: MY DONE LINE" },
        roles: { implementer: "BUILT-IN OVERRIDE" },
      },
      roles: { lead: { prompt: ["Lead", "inline."] } },
    }))
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))
    const texts = Result.getOrThrow(promptTexts(loaded.file))
    const lead = Result.getOrThrow(resolveAgent(loaded, "lead"))
    const prompt = buildPrompt({ texts, role: "lead", roleDescription: rolePrompt(lead, "lead", texts, Option.some("BOARD")), notes: [] })
    expect(prompt.startsWith("MINE lead\n")).toBe(true)
    expect(prompt).toContain("- `agent-board done \"<what>\"`: MY DONE LINE\n")
    expect(prompt).toContain("- `agent-board fail") // the other verbs keep their built-in line
    expect(prompt.trimEnd().endsWith("Lead\ninline.")).toBe(true) // the role's own prompt wins over the board's
    // prompt.roles replaces the built-in, which the board's description still wins over.
    const impl = Result.getOrThrow(resolveAgent(loaded, "implementer"))
    expect(rolePrompt(impl, "implementer", texts)).toBe("BUILT-IN OVERRIDE")
    expect(rolePrompt(impl, "implementer", texts, Option.some("BOARD"))).toBe("BOARD")
    // templateFile wins over prompt.template.
    writeFileSync(join(dir, "agent-board", "prompts", "t.md"), "FILE {{role}}")
    writeFileSync(join(dir, "agent-board", "config.json"), JSON.stringify({ templateFile: "prompts/t.md", prompt: { template: "INLINE" } }))
    const withFile = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))
    const agent = Result.getOrThrow(resolveAgent(withFile, "lead"))
    const texts2 = Result.getOrThrow(promptTexts(withFile.file))
    expect(buildPrompt({ texts: texts2, ...(agent.template === undefined ? {} : { template: agent.template }), role: "lead", roleDescription: "", notes: [] })).toBe("FILE lead\n")
  })

  test("a text removed with null is an error naming it", async () => {
    const dir = home()
    writeFileSync(join(dir, "agent-board", "config.json"), JSON.stringify({ prompt: { idle: null, commands: { wait: null } } }))
    const failed = await run(Effect.flip(loadAgents({ env: { XDG_CONFIG_HOME: dir } })))
    expect(failed.reason).toContain("prompt.idle")
    expect(failed.reason).toContain("prompt.commands.wait")
  })

  test("a bad value is an error naming the file", async () => {
    const dir = home()
    writeFileSync(join(dir, "agent-board", "config.json"), JSON.stringify({ harnesses: { claude: { command: [] } } }))
    const failed = await run(Effect.flip(loadAgents({ env: { XDG_CONFIG_HOME: dir } })))
    expect(failed.reason).toContain("config.json")
    expect(failed.reason).toContain("must name a program")
  })
})

describe("config.json", () => {
  const token = "s3cr3t-".repeat(6)
  const file = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), "ab-config-"))
    mkdirSync(join(dir, "agent-board"), { recursive: true })
    const path = join(dir, "agent-board", "config.json")
    writeFileSync(path, text)
    return { dir, path }
  }
  const good = { url: "https://example.com/api/board", machine: "m1", token, serve: ["lead"], maxSessions: 2, defaultRoot: "/tmp/w" }

  test("comments are allowed; the token decodes as Redacted and never prints", async () => {
    const { dir, path } = file(`{
  // the board
  "url": "https://example.com/api/board", /* this machine */ "machine": "m1",
  "token": "${token}",
  "serve": ["lead"], "host": "headless", "maxSessions": 2, "defaultRoot": "/tmp/w",
  "models": { "mine": { "harness": "claude", "id": "m-1" } } // an agent setting
}`)
    const settings = await run(readSettings(path))
    expect(Redacted.value(settings.token)).toBe(token)
    expect(`${settings.token} ${JSON.stringify(settings)}`).not.toContain(token)
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))
    expect(loaded.file.models?.mine).toEqual({ harness: "claude", id: "m-1" })
  })

  test("a bad config's error names the field and never carries the token", async () => {
    const cases = [
      { ...good, url: "not a url" },
      { ...good, maxSessions: 0 },
      { ...good, token: token.slice(0, 20) },
      { ...good, token: [token] },
    ]
    const messages = []
    for (const value of cases) {
      const { path } = file(JSON.stringify(value))
      messages.push((await run(Effect.flip(readSettings(path)))).message)
    }
    const { path } = file(`{ "token": "${token}", "url": oops }`)
    messages.push((await run(Effect.flip(readSettings(path)))).message)
    expect(messages[0]).toContain(`["url"]`)
    expect(messages[2]).toContain("must be a token of at least 32 characters")
    expect(messages[4]).toContain("is not JSON")
    for (const message of messages) {
      expect(message).not.toContain(token)
      expect(message).not.toContain(token.slice(0, 20))
    }
  })

  test("writing the settings keeps the agent settings, writes the token as a string, mode 600", async () => {
    const { dir, path } = file(`{ "models": { "mine": { "harness": "claude" } } // mine
}`)
    const settings = await run(readSettings(file(JSON.stringify(good)).path))
    await run(writeSettings(settings, path))
    const written = JSON.parse(await Bun.file(path).text())
    expect(written).toMatchObject({ token, machine: "m1", models: { mine: { harness: "claude" } } })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect((await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))).file.models?.mine).toEqual({ harness: "claude" })
  })
})

describe("host", () => {
  test("comes from where agent-board runs, never from config: AGENT_BOARD_HOST, then Rex, then Herdr, else Rex", () => {
    expect(detectHost({ AGENT_BOARD_HOST: "headless", REX_BLOCK: "b" })).toBe("headless")
    expect(detectHost({ AGENT_BOARD_HOST: "nope", HC_TERMINAL_ID: "t" })).toBe("herdr")
    expect(detectHost({ REX_SERVER: "unix:///x", HC_TERMINAL_ID: "t" })).toBe("rex")
    expect(detectHost({ HC_TERMINAL_ID: "t" })).toBe("herdr")
    expect(detectHost({})).toBe("rex")
  })
})

describe("TypeSafe key", () => {
  test("lives in env; an older file's typesafeApiKey reads as env.TYPESAFE_API_KEY and moves there on the next write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ab-tskey-"))
    mkdirSync(join(dir, "agent-board"), { recursive: true })
    const path = join(dir, "agent-board", "config.json")
    const token = "t".repeat(40)
    writeFileSync(path, JSON.stringify({ url: "https://example.com/api/board", machine: "m1", token, serve: ["lead"], maxSessions: 1, defaultRoot: "/tmp/w", typesafeApiKey: "ts-key-123" }))
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))
    expect(loaded.file.env?.TYPESAFE_API_KEY).toBe("ts-key-123")
    await run(writeSettings(await run(readSettings(path)), path))
    const written = JSON.parse(readFileSync(path, "utf8"))
    expect(written.typesafeApiKey).toBeUndefined()
    expect(written.env).toEqual({ TYPESAFE_API_KEY: "ts-key-123" })
  })
})
