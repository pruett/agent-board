/** The agent settings in config.toml: harnesses, models, roles and env, layered over the built-in defaults. */
import { describe, expect, test } from "bun:test"
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, type FileSystem, Option, type Path, Redacted, Result, Schema } from "effect"
import { type AgentsConfig, buildPrompt, mergeLayers, promptTexts, resolveAgent } from "@agent-board/runner"
import { loadAgents, rolePrompt } from "../packages/cli/src/agentsConfig.ts"
import { droppedArgsWarning } from "../packages/cli/src/commands/config.ts"
import { defaultMachine, detectHost, hostSlug, MachineName, platformLayer, readSettings, writeSettings } from "../packages/cli/src/settings.ts"
import { type MachineIdDeps, readMachineId } from "../packages/cli/src/machineId.ts"
import { encodeToml, parseToml } from "../packages/cli/src/toml.ts"

/** Run a config effect with the Bun file system. */
const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  Effect.runPromise(effect.pipe(Effect.provide(platformLayer)))

/**
 * What the built-in claude harness adds to every session: the hooks that deny AskUserQuestion and
 * Bash calls that reach the board around agent-board, read from the defaults file itself.
 */
const hookArgs = (Bun.TOML.parse(readFileSync(join(import.meta.dir, "../packages/cli/config.defaults.toml"), "utf8")) as {
  harnesses: { claude: { args: Array<string> } }
}).harnesses.claude.args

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

  test("a harness's promptArgs go to the session, apart from its command (devin: -- before the prompt)", () => {
    const c = config({ ...base.file, harnesses: { devin: { command: ["devin"], promptArgs: ["--"], printArgs: ["-p"] } }, roles: { lead: { harness: "devin", model: "swe-2-1" } } })
    const a = Result.getOrThrow(resolveAgent(c, "lead"))
    expect(a.command).toEqual(["devin", "--model", "swe-2-1"])
    expect(a.promptArgs).toEqual(["--"])
    expect(a.printArgs).toEqual(["-p"])
    expect(Result.getOrThrow(resolveAgent(base, "lead")).promptArgs).toBeUndefined()
  })

  test("a harness's model is the default: a role or the board naming one wins", () => {
    const c = config({ ...base.file, harnesses: { ...base.file.harnesses, devin: { command: ["devin"], model: "fusion" } }, roles: { lead: { harness: "devin" } } })
    expect(Result.getOrThrow(resolveAgent(c, "lead")).command).toEqual(["devin", "--model", "fusion"])
    expect(Result.getOrThrow(resolveAgent(c, "lead", { "lead.model": "swe-2-1" })).command).toEqual(["devin", "--model", "swe-2-1"])
    const own = config({ ...c.file, roles: { lead: { harness: "devin", model: "x" } } })
    expect(Result.getOrThrow(resolveAgent(own, "lead")).model).toBe("x")
    expect(Result.getOrThrow(resolveAgent(c, "reviewer")).command).toEqual(["claude", "--permission-mode", "auto"]) // a harness with no model passes none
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
    writeFileSync(join(cfg, "config.toml"), encodeToml({
      templateFile: "prompts/t.md",
      harnesses: { claude: { command: ["claude", "--verbose"] } },
      roles: { lead: { model: "opus", promptFile: "prompts/lead.md" } },
    }))
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))
    expect(loaded.file.harnesses?.claude).toMatchObject({ command: ["claude", "--verbose"], modelFlag: "--model" })
    expect(loaded.file.harnesses?.codex).toBeDefined()
    expect(loaded.prompts).toEqual({ lead: "Lead well.\n" })
    expect(loaded.template).toBe("T {{task}}")
    expect(Result.getOrThrow(resolveAgent(loaded, "lead")).command).toEqual(["claude", "--verbose", "--model", "claude-opus-5-5", ...hookArgs])
  })

  test("every claude session gets the PreToolUse hook that denies AskUserQuestion, standing sessions included, over a machine's own claude command", async () => {
    const dir = home()
    writeFileSync(join(dir, "agent-board", "config.toml"), encodeToml({
      harnesses: { claude: { command: ["claude", "--permission-mode", "auto"] } },
      roles: { implementer: { args: ["--verbose"] } },
    }))
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))
    for (const role of ["orchestrator", "lead", "implementer", "reviewer", "researcher"] as const) {
      const command = Result.getOrThrow(resolveAgent(loaded, role)).command
      const at = command.indexOf("--settings")
      expect(at).toBeGreaterThan(0)
      const settings = JSON.parse(command[at + 1]!)
      expect(settings.hooks.PreToolUse[0]).toEqual(
        { matcher: "AskUserQuestion", hooks: [{ type: "command", command: `echo "escalate with agent-board ask" >&2; exit 2` }] },
      )
      expect(settings.hooks.PreToolUse.map((h: { matcher: string }) => h.matcher)).toEqual(["AskUserQuestion", "Bash"])
    }
    expect(Result.getOrThrow(resolveAgent(loaded, "implementer")).command.slice(-1)).toEqual(["--verbose"])
  })

  test("config show warns when a claude role's own command drops the harness's args, so the AskUserQuestion hook", async () => {
    const dir = home()
    writeFileSync(join(dir, "agent-board", "config.toml"), encodeToml({
      roles: { implementer: { command: ["claude", "--verbose"] }, reviewer: { harness: "codex", command: ["codex", "-x"] } },
    }))
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))
    expect(Result.getOrThrow(resolveAgent(loaded, "implementer")).command).not.toContain("--settings")
    expect(droppedArgsWarning(loaded, "implementer", "claude")).toBe(
      "roles.implementer.command replaces the claude harness's command and drops its args (--settings with the hooks that deny AskUserQuestion and vb or HTTP to the board), so this role's sessions run without them; put them in roles.implementer.command or roles.implementer.args",
    )
    // No own command, or a harness with no args to drop (codex): nothing to warn about.
    expect(droppedArgsWarning(loaded, "lead", "claude")).toBeUndefined()
    expect(droppedArgsWarning(loaded, "reviewer", "codex")).toBeUndefined()
  })

  test("the old commands still apply, under the config's own agent settings", async () => {
    const settings = { commands: { reviewer: ["codex"], lead: ["claude", "-x"] } } as never
    const dir = home()
    writeFileSync(join(dir, "agent-board", "config.toml"), encodeToml({ roles: { lead: { command: ["mine"] } } }))
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir }, settings }))
    // A role's own command drops the harness's args: --settings is claude's, not codex's.
    expect(Result.getOrThrow(resolveAgent(loaded, "reviewer")).command).toEqual(["codex"])
    expect(Result.getOrThrow(resolveAgent(loaded, "lead")).command).toEqual(["mine"])
  })

  test("board settings and an older roles list in the same file are not agent settings", async () => {
    const dir = home()
    writeFileSync(join(dir, "agent-board", "config.toml"), encodeToml({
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

  test("the orchestrator and the lead put every question upward on the board, the owner's in their inbox even in chat", async () => {
    const texts = Result.getOrThrow(promptTexts((await run(loadAgents({ env: { XDG_CONFIG_HOME: home() } }))).file))
    expect(texts.roles.orchestrator).toContain("Every question for the owner goes through the board: `ask`, so it lands in the owner's inbox,\n  even when the owner is typing to you here. Mention it in chat only after it is posted.")
    expect(texts.roles.orchestrator).toContain("`answer <id> --response <their reply's message id>` (the \"owner's reply\" on your answer line)")
    expect(texts.roles.lead).toContain("Every question upward goes through the board with `ask`")
    expect(texts.roles.lead).toContain("--owner-call")
  })

  test("a machine overrides the template, a role prompt and a verb line inline in config.toml", async () => {
    const dir = home()
    writeFileSync(join(dir, "agent-board", "config.toml"), encodeToml({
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
    writeFileSync(join(dir, "agent-board", "config.toml"), encodeToml({ templateFile: "prompts/t.md", prompt: { template: "INLINE" } }))
    const withFile = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))
    const agent = Result.getOrThrow(resolveAgent(withFile, "lead"))
    const texts2 = Result.getOrThrow(promptTexts(withFile.file))
    expect(buildPrompt({ texts: texts2, ...(agent.template === undefined ? {} : { template: agent.template }), role: "lead", roleDescription: "", notes: [] })).toBe("FILE lead\n")
  })

  test("an older config.json's null is dropped when it moves to config.toml: the built-in text stays", async () => {
    const dir = home()
    writeFileSync(join(dir, "agent-board", "config.json"), JSON.stringify({ prompt: { idle: null, commands: { wait: null, done: "MINE" } } }))
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))
    const texts = Result.getOrThrow(promptTexts(loaded.file))
    expect(texts.idle).toContain("## No task yet")
    expect(texts.commands.wait).toContain("agent-board wait")
    expect(texts.commands.done).toBe("MINE")
  })

  test("a text of the wrong type is an error naming it", async () => {
    const dir = home()
    writeFileSync(join(dir, "agent-board", "config.toml"), "[prompt]\nidle = 1\n")
    const failed = await run(Effect.flip(loadAgents({ env: { XDG_CONFIG_HOME: dir } })))
    expect(failed.reason).toContain("config.toml")
    expect(failed.reason).toContain("idle")
  })

  test("a bad value is an error naming the file", async () => {
    const dir = home()
    writeFileSync(join(dir, "agent-board", "config.toml"), encodeToml({ harnesses: { claude: { command: [] } } }))
    const failed = await run(Effect.flip(loadAgents({ env: { XDG_CONFIG_HOME: dir } })))
    expect(failed.reason).toContain("config.toml")
    expect(failed.reason).toContain("must name a program")
  })
})

describe("config.toml", () => {
  const token = "s3cr3t-".repeat(6)
  const file = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), "ab-config-"))
    mkdirSync(join(dir, "agent-board"), { recursive: true })
    const path = join(dir, "agent-board", "config.toml")
    writeFileSync(path, text)
    return { dir, path }
  }
  const good = { url: "https://example.com/api/board", machine: "m1", token, serve: ["lead"], maxSessions: 2, defaultRoot: "/tmp/w" }

  test("comments are allowed; the token decodes as Redacted and never prints", async () => {
    const { dir, path } = file(`# the board
url = "https://example.com/api/board"
machine = "m1" # this machine
token = "${token}"
serve = ["lead"]
host = "headless"
maxSessions = 2
defaultRoot = "/tmp/w"

[models.mine] # an agent setting
harness = "claude"
id = "m-1"
`)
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
      const { path } = file(encodeToml(value))
      messages.push((await run(Effect.flip(readSettings(path)))).message)
    }
    const { path } = file(`token = "${token}"\nurl = oops\n`)
    messages.push((await run(Effect.flip(readSettings(path)))).message)
    expect(messages[0]).toContain(`["url"]`)
    expect(messages[2]).toContain("must be a token of at least 32 characters")
    expect(messages[4]).toContain("is not TOML")
    for (const message of messages) {
      expect(message).not.toContain(token)
      expect(message).not.toContain(token.slice(0, 20))
    }
  })

  test("writing the settings keeps the agent settings, writes the token as a string, mode 600", async () => {
    const { dir, path } = file(`# my models
[models.mine] # mine
harness = "claude"
`)
    const settings = await run(readSettings(file(encodeToml(good)).path))
    await run(writeSettings(settings, path))
    const text = await Bun.file(path).text()
    expect(text).toContain("# my models\n[models.mine] # mine\n")
    const written = Result.getOrThrow(parseToml(text))
    expect(written).toMatchObject({ token, machine: "m1", models: { mine: { harness: "claude" } } })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect((await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))).file.models?.mine).toEqual({ harness: "claude" })
  })
})

describe("a token written as $NAME", () => {
  const good = { url: "https://example.com/api/board", machine: "m1", serve: ["lead"], maxSessions: 2, defaultRoot: "/tmp/w" }
  const token = "e".repeat(40)

  test("is read from the environment, is kept as $NAME when the settings are written back, and never prints", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ab-tokenref-"))
    const path = join(dir, "config.toml")
    writeFileSync(path, encodeToml({ ...good, token: "$AB_TEST_TOKEN" }))
    process.env.AB_TEST_TOKEN = token
    try {
      const settings = await run(readSettings(path))
      expect(Redacted.value(settings.token)).toBe(token)
      await run(writeSettings({ ...settings, machine: "m2" }, path))
      const written = Result.getOrThrow(parseToml(readFileSync(path, "utf8")))
      expect(written).toMatchObject({ token: "$AB_TEST_TOKEN", machine: "m2" })
      expect(readFileSync(path, "utf8")).not.toContain(token)
      // ${NAME} works too; a short value is refused without printing it.
      writeFileSync(path, encodeToml({ ...good, token: "${AB_TEST_TOKEN}" }))
      expect(Redacted.value((await run(readSettings(path))).token)).toBe(token)
      process.env.AB_TEST_TOKEN = "short-secret"
      const short = await run(Effect.flip(readSettings(path)))
      expect(short.message).toContain("$AB_TEST_TOKEN")
      expect(short.message).not.toContain("short-secret")
      // Another field's error does not blame the token.
      process.env.AB_TEST_TOKEN = token
      writeFileSync(path, encodeToml({ ...good, maxSessions: 0, token: "$AB_TEST_TOKEN" }))
      expect((await run(Effect.flip(readSettings(path)))).message).not.toContain("$AB_TEST_TOKEN")
      delete process.env.AB_TEST_TOKEN
      expect((await run(Effect.flip(readSettings(path)))).message).toContain("token is $AB_TEST_TOKEN, which is not set")
    } finally {
      delete process.env.AB_TEST_TOKEN
    }
  })
})

describe("the machine's name", () => {
  test("is the host name and a hash of the machine's id when the file names none, and stays out of the file when written back", async () => {
    const id = { hash: "a1b2c3", source: "test" }
    expect(hostSlug("Kevin-Pruett.local")).toBe("kevin-pruett")
    expect(defaultMachine("Kevin-Pruett.local", id)).toBe("kevin-pruett-a1b2c3")
    expect(defaultMachine("Box_1.example.com", id)).toBe("box-1-a1b2c3")
    // Long host names are cut so the name still fits 40 characters.
    expect(defaultMachine("x".repeat(60), id)).toBe("x".repeat(33) + "-a1b2c3")
    expect(Schema.is(MachineName)(defaultMachine("x".repeat(60), id))).toBe(true)
    expect(defaultMachine("---", id)).toBe("machine-a1b2c3")
    const dir = mkdtempSync(join(tmpdir(), "ab-machine-"))
    const path = join(dir, "config.toml")
    const token = "h".repeat(40)
    writeFileSync(path, encodeToml({ url: "https://example.com/api/board", token, serve: ["lead"], maxSessions: 2, defaultRoot: "/tmp/w" }))
    const settings = await run(readSettings(path))
    expect(settings.machine).toBe(defaultMachine())
    await run(writeSettings({ ...settings, maxSessions: 3 }, path))
    const written = Result.getOrThrow(parseToml(readFileSync(path, "utf8")))
    expect(written.machine).toBeUndefined()
    expect(written.maxSessions).toBe(3)
    // A name in the file wins, and is kept.
    await run(writeSettings({ ...settings, machine: "named" }, path))
    expect((await run(readSettings(path))).machine).toBe("named")
  })
})

describe("the machine's id", () => {
  const deps = (over: Partial<MachineIdDeps> & { files?: Record<string, string> }): MachineIdDeps & { written: Record<string, string> } => {
    const files: Record<string, string> = { ...over.files }
    const written: Record<string, string> = {}
    return {
      platform: "linux",
      readFile: (p) => files[p],
      writeFile: (p, t) => {
        if (p in files) throw new Error("exists")
        files[p] = t
        written[p] = t
      },
      ioreg: () => undefined,
      stateFile: "/state/agent-board/machine-id",
      randomId: () => "random-1",
      ...over,
      written,
    }
  }
  const sha6 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 6)

  test("on macOS is IOPlatformUUID, hashed", () => {
    const id = readMachineId(deps({ platform: "darwin", ioreg: () => `  "IOPlatformUUID" = "ABCD-1234"\n` }))
    expect(id).toEqual({ hash: sha6("ABCD-1234"), source: "macOS IOPlatformUUID" })
    expect(JSON.stringify(id)).not.toContain("ABCD-1234")
  })

  test("on Linux is /etc/machine-id, else dbus's", () => {
    expect(readMachineId(deps({ files: { "/etc/machine-id": "e1\n", "/var/lib/dbus/machine-id": "d1" } })))
      .toEqual({ hash: sha6("e1"), source: "/etc/machine-id" })
    expect(readMachineId(deps({ files: { "/etc/machine-id": "\n", "/var/lib/dbus/machine-id": "d1\n" } })))
      .toEqual({ hash: sha6("d1"), source: "/var/lib/dbus/machine-id" })
  })

  test("else is a random id made once in the state directory", () => {
    const d = deps({ platform: "darwin" })
    const first = readMachineId(d)
    expect(first).toEqual({ hash: sha6("random-1"), source: "/state/agent-board/machine-id" })
    expect(d.written).toEqual({ "/state/agent-board/machine-id": "random-1\n" })
    // The next read keeps it.
    expect(readMachineId({ ...d, randomId: () => "random-2" })).toEqual(first)
  })
})

describe("a config file that is a symlink", () => {
  test("is written through: the link stays and its target gets the new text, mode 600", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ab-symlink-"))
    mkdirSync(join(dir, "dotfiles"))
    mkdirSync(join(dir, "agent-board"))
    const target = join(dir, "dotfiles", "config.toml")
    const link = join(dir, "agent-board", "config.toml")
    const token = "s".repeat(40)
    writeFileSync(target, `# mine\n${encodeToml({ url: "https://example.com/api/board", machine: "m1", token, serve: ["lead"], maxSessions: 2, defaultRoot: "/tmp/w" })}\n# kept\n[models.mine]\nharness = "claude"\n`)
    symlinkSync(target, link)
    const settings = await run(readSettings(link))
    await run(writeSettings({ ...settings, machine: "m2" }, link))
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    const text = readFileSync(target, "utf8")
    expect(text).toContain('machine = "m2"')
    expect(text).toContain("# kept\n[models.mine]")
    expect(statSync(target).mode & 0o777).toBe(0o600)
  })
})

describe("an older config.json", () => {
  test("moves to config.toml once, mode 600, kept as config.json.migrated", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ab-migrate-"))
    mkdirSync(join(dir, "agent-board"), { recursive: true })
    const json = join(dir, "agent-board", "config.json")
    const toml = join(dir, "agent-board", "config.toml")
    const token = "m".repeat(40)
    const old = `{
  "$schema": "./config.schema.json", // comments were allowed
  "url": "https://example.com/api/board", "machine": "m1", "token": "${token}",
  "roles": ["lead"], "maxSessions": 2, "defaultRoot": "/tmp/w",
  "typesafeApiKey": "ts-1",
  "prompt": { "template": ["T {{role}}", "{{task}}", ""] },
}`
    writeFileSync(json, old, { mode: 0o644 })
    const settings = await run(readSettings(toml))
    expect(settings.serve).toEqual(["lead"])
    expect(Redacted.value(settings.token)).toBe(token)
    expect(statSync(toml).mode & 0o777).toBe(0o600)
    expect(readFileSync(`${json}.migrated`, "utf8")).toBe(old)
    expect(statSync(`${json}.migrated`).mode & 0o777).toBe(0o600)
    expect(() => statSync(json)).toThrow()
    const text = readFileSync(toml, "utf8")
    expect(text.startsWith("#:schema ./config.schema.json\n")).toBe(true)
    expect(text).toContain("template = '''\nT {{role}}\n{{task}}\n'''")
    expect(Result.getOrThrow(parseToml(text))).toMatchObject({ serve: ["lead"], env: { TYPESAFE_API_KEY: "ts-1" } })
    // Once moved, config.toml is the file: a config.json that shows up again is not read.
    writeFileSync(json, "not json")
    expect((await run(readSettings(toml))).machine).toBe("m1")
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))
    expect(Result.getOrThrow(promptTexts(loaded.file)).template).toBe("T {{role}}\n{{task}}\n")
  })

  test("a bad config.json is an error naming it, without its text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ab-migrate-bad-"))
    mkdirSync(join(dir, "agent-board"), { recursive: true })
    const token = "b".repeat(40)
    writeFileSync(join(dir, "agent-board", "config.json"), `{ "token": "${token}", oops }`)
    const failed = await run(Effect.flip(readSettings(join(dir, "agent-board", "config.toml"))))
    expect(failed.message).toContain("config.json is not JSON")
    expect(failed.message).not.toContain(token)
  })
})

describe("TOML", () => {
  test("texts with line breaks are multi-line strings that read back exactly; plain values stay inline", () => {
    const doc = {
      top: "one line",
      quoted: 'say "hi" \\ there',
      both: `it's "both" \\`,
      list: ["a", "b"],
      n: 2,
      t: { literal: "a\\b\n'quoted'\nend\n", ends: "x\ny'", triple: "a\n'''\n", ctl: "a\u0001\nb", crlf: "a\r\nb" },
      nested: { deeper: { k: true } },
    }
    const text = encodeToml(doc)
    expect(text).toContain("literal = '''\na\\b\n'quoted'\nend\n'''")
    expect(text).toContain(`list = ["a", "b"]`)
    expect(text).toContain("[nested.deeper]")
    expect(Result.getOrThrow(parseToml(text))).toEqual(doc)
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
    const path = join(dir, "agent-board", "config.toml")
    const token = "t".repeat(40)
    writeFileSync(path, encodeToml({ url: "https://example.com/api/board", machine: "m1", token, serve: ["lead"], maxSessions: 1, defaultRoot: "/tmp/w", typesafeApiKey: "ts-key-123" }))
    const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: dir } }))
    expect(loaded.file.env?.TYPESAFE_API_KEY).toBe("ts-key-123")
    await run(writeSettings(await run(readSettings(path)), path))
    const written = Result.getOrThrow(parseToml(readFileSync(path, "utf8")))
    expect(written.typesafeApiKey).toBeUndefined()
    expect(written.env).toEqual({ TYPESAFE_API_KEY: "ts-key-123" })
  })
})
