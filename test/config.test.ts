/**
 * config.toml: agent settings, [board], op:// values, the claude harness's hooks, config writes, and up's Postgres check.
 */
import { describe, expect, test, afterEach } from "bun:test"
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync, chmodSync, existsSync, rmSync } from "node:fs"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Effect, type FileSystem, Option, type Path, Redacted, Result, Schema, Exit, Fiber, Layer } from "effect"
import { type AgentsConfig, buildPrompt, mergeLayers, promptTexts, resolveAgent, preflight, run, SessionSpec, sessionPath } from "@agent-board/runner"
import { loadAgents, rolePrompt, configJsonSchema, opReferences, sessionSecretEnv } from "../packages/cli/src/agentsConfig.ts"
import { droppedArgsWarning } from "../packages/cli/src/commands/config.ts"
import { defaultMachine, detectHost, hostSlug, MachineName, platformLayer, readSettings, writeSettings, decodeBoardAuth, decodeBoardConfig, decodeGatewayConfig, defaultDatabaseUrl, decodeSettings, schemaLine, settingsPath, writeRawConfig } from "../packages/cli/src/settings.ts"
import { type MachineIdDeps, readMachineId } from "../packages/cli/src/machineId.ts"
import { encodeToml, parseToml } from "../packages/cli/src/toml.ts"
import { backupName, pgDumpTarget, toPrune } from "../packages/cli/src/backup.ts"
import { databaseFailure, defaultHostname, describeDatabase, listenHostname, messageOf, serve } from "@agent-board/board-server"
import { sha256Hex } from "@board/auth-token"
import { TestClock } from "effect/testing"
import { clearOpCache, readOpRef } from "../packages/cli/src/opRef.ts"
import { askRunner, configOpRefs, opRefsIn, opSocketPath, serveOpShare, startOpShare } from "../packages/cli/src/opShare.ts"
import { captureLogs, defaultAgents, FakeBoard, FakeHost, layers, makeTask } from "./support/runner/fakes.ts"
import { MAIN, tempDir } from "./support/cli-board.ts"
import { completed, templateConfig, templateConfigText, templateFiles } from "./support/config-folder.ts"
import { BUN } from "./support/cli-world.ts"
import { orchestratorEnv } from "../packages/cli/src/commands/up.ts"
import { awkPath, hookSettings } from "../packages/cli/scripts/bash-hook.ts"
import { describeCheck, ensurePostgres, findPgTool, type RunResult, type Tools } from "../packages/cli/src/postgres.ts"

/** The agent settings in config.toml: harnesses, models, roles and env; nothing built in. */
describe("agents-config", () => {
  /** Run a config effect with the Bun file system. */
  const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    Effect.runPromise(effect.pipe(Effect.provide(platformLayer)))

  /**
   * What the template's claude harness adds to every session: the hooks that deny AskUserQuestion and
   * Bash calls that reach the board around agent-board, read from the template itself.
   */
  const hookArgs = (templateConfig as { harnesses: { claude: { args: Array<string> } } }).harnesses.claude.args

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

    test("no file: refused with the fix; nothing is built in", async () => {
      const dir = home()
      const failed = await run(Effect.flip(loadAgents({ env: { XDG_CONFIG_HOME: dir } })))
      expect(failed.reason).toBe(`no config file at ${join(dir, "agent-board", "config.toml")}; run agent-board config init --update`)
      // Board settings only: the agent keys a session needs are named.
      writeFileSync(join(dir, "agent-board", "config.toml"), 'url = "http://x/api/board"\n')
      const lacking = await run(Effect.flip(loadAgents({ env: { XDG_CONFIG_HOME: dir } })))
      expect(lacking.reason).toContain("has no [harnesses], [prompt]; run agent-board config init --update")
    })

    test("the template's harnesses and models", async () => {
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: completed(home()) } }))
      expect(Object.keys(loaded.file.harnesses ?? {})).toEqual(["claude", "codex"])
      expect(loaded.file.models?.fable).toEqual({ harness: "claude", id: "claude-fable-5-2" })
    })

    test("the machine's config, completed from the template, reads its prompt and template files", async () => {
      const dir = home()
      const cfg = join(dir, "agent-board")
      writeFileSync(join(cfg, "prompts", "lead.md"), "Lead well.\n")
      writeFileSync(join(cfg, "prompts", "t.md"), "T {{task}}")
      writeFileSync(join(cfg, "config.toml"), encodeToml({
        templateFile: "prompts/t.md",
        harnesses: { claude: { command: ["claude", "--verbose"] } },
        roles: { lead: { model: "opus", promptFile: "prompts/lead.md" } },
      }))
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: completed(dir) } }))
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
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: completed(dir) } }))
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
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: completed(dir) } }))
      expect(Result.getOrThrow(resolveAgent(loaded, "implementer")).command).not.toContain("--settings")
      expect(droppedArgsWarning(loaded, "implementer", "claude")).toBe(
        "roles.implementer.command replaces the claude harness's command and drops its args (--settings with the hooks that deny AskUserQuestion and vb or HTTP to the board), so this role's sessions run without them; put them in roles.implementer.command or roles.implementer.args",
      )
      // No own command, or a harness with no args to drop (codex): nothing to warn about.
      expect(droppedArgsWarning(loaded, "lead", "claude")).toBeUndefined()
      expect(droppedArgsWarning(loaded, "reviewer", "codex")).toBeUndefined()
    })

    test("the settings' commands (init --agent) apply, under the config's own agent settings", async () => {
      const settings = { commands: { reviewer: ["codex"], lead: ["claude", "-x"] } } as never
      const dir = home()
      writeFileSync(join(dir, "agent-board", "config.toml"), encodeToml({ roles: { lead: { command: ["mine"] } } }))
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: completed(dir) }, settings }))
      // A role's own command drops the harness's args: --settings is claude's, not codex's.
      expect(Result.getOrThrow(resolveAgent(loaded, "reviewer")).command).toEqual(["codex"])
      expect(Result.getOrThrow(resolveAgent(loaded, "lead")).command).toEqual(["mine"])
    })

    test("board settings in the same file are not agent settings", async () => {
      const dir = home()
      writeFileSync(join(dir, "agent-board", "config.toml"), encodeToml({
        url: "http://x/api/board", token: "t".repeat(40), serve: ["lead"], models: { mine: { harness: "claude", id: "m-1" } },
      }))
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: completed(dir) } }))
      expect(loaded.file.models?.mine).toEqual({ harness: "claude", id: "m-1" })
      expect(loaded.file.roles).toEqual({})
    })

    test("the prompt's texts are in the template: template, idle, every verb, every role", async () => {
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: completed(home()) } }))
      const texts = Result.getOrThrow(promptTexts(loaded.file))
      expect(texts.template).toContain("{{role_prompt}}")
      expect(texts.idle).toContain("## No task yet")
      expect(texts.commands.done).toContain("agent-board done")
      expect(texts.roles.lead).toContain("You are the lead")
    })

    test("the orchestrator and the lead put every question upward on the board, the owner's in their inbox even in chat", async () => {
      const texts = Result.getOrThrow(promptTexts((await run(loadAgents({ env: { XDG_CONFIG_HOME: completed(home()) } }))).file))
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
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: completed(dir) } }))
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
      const withFile = await run(loadAgents({ env: { XDG_CONFIG_HOME: completed(dir) } }))
      const agent = Result.getOrThrow(resolveAgent(withFile, "lead"))
      const texts2 = Result.getOrThrow(promptTexts(withFile.file))
      expect(buildPrompt({ texts: texts2, ...(agent.template === undefined ? {} : { template: agent.template }), role: "lead", roleDescription: "", notes: [] })).toBe("FILE lead\n")
    })

    test("a text of the wrong type is an error naming it", async () => {
      const dir = home()
      writeFileSync(join(dir, "agent-board", "config.toml"), "[prompt]\nidle = 1\n")
      const failed = await run(Effect.flip(loadAgents({ env: { XDG_CONFIG_HOME: completed(dir) } })))
      expect(failed.reason).toContain("config.toml")
      expect(failed.reason).toContain("idle")
    })

    test("a bad value is an error naming the file", async () => {
      const dir = home()
      writeFileSync(join(dir, "agent-board", "config.toml"), encodeToml({ harnesses: { claude: { command: [] } } }))
      const failed = await run(Effect.flip(loadAgents({ env: { XDG_CONFIG_HOME: completed(dir) } })))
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
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: completed(dir) } }))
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
      expect((await run(loadAgents({ env: { XDG_CONFIG_HOME: completed(dir) } }))).file.models?.mine).toEqual({ harness: "claude" })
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
})

describe("board-config", () => {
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
      expect(defaultDatabaseUrl("kevin")).toBe("postgres://kevin@localhost:5418/agent_board")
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
        "could not reach Postgres at postgres://kevin@localhost:1/agent_board (connection refused): is it running? agent-board up starts it (brew services start postgresql@18)",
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

    test("listens on loopback whatever the url; wider only when [board] hostname says so", () => {
      expect(defaultHostname("http://localhost:8788/api/board")).toBe("127.0.0.1")
      expect(defaultHostname("http://127.0.0.1:8788/api/board")).toBe("127.0.0.1")
      expect(defaultHostname("http://[::1]:8788/api/board")).toBe("::1")
      expect(defaultHostname("https://board.example/api/board")).toBe("127.0.0.1")
      expect(defaultHostname("http://vm.tailnet.ts.net:8788/api/board")).toBe("127.0.0.1")
      expect(defaultHostname("http://203.0.113.7:8788/api/board")).toBe("127.0.0.1")

      // From config.toml to the listener: no hostname is loopback, an explicit one is used as written.
      const listening = (board: Record<string, unknown>) => {
        const exit = decode({ url: "https://board.example/api/board", board: { databaseUrl: "postgres://localhost/board", ...board } })
        return listenHostname(Option.getOrThrow(Exit.isSuccess(exit) ? exit.value : Option.none()))
      }
      expect(listening({})).toBe("127.0.0.1")
      expect(listening({ hostname: "100.64.0.7" })).toBe("100.64.0.7")
      expect(listening({ hostname: "0.0.0.0" })).toBe("0.0.0.0")
      expect(refusal(decode({ url: "https://board.example/api/board", board: { hostname: "" } }))).toContain("hostname")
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
})

/**
 * 1Password references in config.toml: a secret written `op://vault/item/field` is read with `op read`
 * once per process, kept Redacted, written back as written; errors name the reference, never a value.
 * A session never runs `op`: the runner hands it the values in its environment. A fake `op` on PATH
 * logs each call.
 */
describe("op-references", () => {
  const dir = mkdtempSync(join(tmpdir(), "ab-opref-"))
  const TOKEN = "t".repeat(40)
  const TOKEN_REF = "op://Personal/Agent Board/token"
  const KEY_REF = "op://Personal/Agent Board/TYPESAFE_API_KEY"
  const KEY = "typesafe-key-value"
  const GATEWAY_REF = "op://Personal/Agent Board/gateway_token"
  const GATEWAY_TOKEN = "g".repeat(40)

  /** A directory holding a fake `op`: answers the two references above, else "no field"; FAKE_OP=signedout signs it out. */
  const fakeOp = (() => {
    const bin = join(dir, "bin")
    const log = join(dir, "op-calls.log")
    mkdirSync(bin, { recursive: true })
    writeFileSync(
      join(bin, "op"),
      `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
[ "$FAKE_OP" = signedout ] && { echo '[ERROR] 2026/12/08 10:00:00 You are not currently signed in. Please run \`op signin --help\` for instructions' >&2; exit 1; }
[ "$1 $2" = "read --no-newline" ] || exit 2
ref="$3"
if [ "$3" = --account ]; then ref="$5"
elif [ "$FAKE_OP" = multi ]; then echo '[ERROR] 2026/12/08 10:00:00 could not read secret: error initializing client: multiple accounts found. Use the --account flag or set the OP_ACCOUNT environment variable to select an account.' >&2; exit 1
fi
case "$ref" in
  '${TOKEN_REF}') printf '%s' '${TOKEN}' ;;
  '${KEY_REF}') printf '%s' '${KEY}' ;;
  '${GATEWAY_REF}') printf '%s' '${GATEWAY_TOKEN}' ;;
  *) echo "[ERROR] 2026/12/08 10:00:00 could not read secret '$ref': item 'Agent Board' does not have a field 'missing'" >&2; exit 1 ;;
esac
`,
    )
    chmodSync(join(bin, "op"), 0o755)
    return { bin, log, PATH: `${bin}:/usr/bin:/bin` }
  })()

  const calls = (): Array<string> => (existsSync(fakeOp.log) ? readFileSync(fakeOp.log, "utf8").split("\n").filter((l) => l !== "") : [])

  afterEach(() => {
    clearOpCache()
    writeFileSync(fakeOp.log, "")
  })

  const good = { url: "https://example.com/api/board", machine: "m1", serve: ["lead"], maxSessions: 2, defaultRoot: "/tmp/w" }
  const decode = (raw: unknown, env: Record<string, string | undefined>) =>
    Effect.runPromise(Effect.result(decodeSettings(raw, "/x/config.toml", env)))

  describe("op:// references", () => {
    test("the token is read with op read (a reference with a space), kept Redacted, and never printed", async () => {
      const r = await decode({ ...good, token: TOKEN_REF }, { PATH: fakeOp.PATH })
      expect(Result.isSuccess(r)).toBe(true)
      const settings = Result.getOrThrow(r)
      expect(Redacted.value(settings.token)).toBe(TOKEN)
      expect(String(settings.token)).not.toContain(TOKEN)
      expect(calls()).toEqual([`read --no-newline ${TOKEN_REF}`])
    })

    test("op runs once per reference per process", async () => {
      for (let i = 0; i < 3; i++) await decode({ ...good, token: TOKEN_REF }, { PATH: fakeOp.PATH })
      expect(Result.isSuccess(readOpRef(TOKEN_REF, { PATH: fakeOp.PATH }))).toBe(true)
      expect(calls()).toHaveLength(1)
    })

    test("a missing item or field is an error naming the reference", async () => {
      const ref = "op://Personal/Agent Board/missing"
      const r = await decode({ ...good, token: ref }, { PATH: fakeOp.PATH })
      expect(Result.isFailure(r) && r.failure.message).toBe(
        `settings file /x/config.toml: token: ${ref}: no such vault, item or field in 1Password`,
      )
    })

    test("signed out or locked is an error naming the reference and saying how to unlock", async () => {
      const r = await decode({ ...good, token: TOKEN_REF }, { PATH: fakeOp.PATH, FAKE_OP: "signedout" })
      expect(Result.isFailure(r) && r.failure.message).toBe(
        `settings file /x/config.toml: token: 1Password is signed out or locked, so ${TOKEN_REF} could not be read: unlock the 1Password app or run \`op signin\`, then try again`,
      )
      // A failure is not cached: the next read tries again.
      expect(Result.isSuccess(await decode({ ...good, token: TOKEN_REF }, { PATH: fakeOp.PATH }))).toBe(true)
    })

    test("with more than one account signed in, opAccount picks one; without it, an error saying to set it", async () => {
      const env = { PATH: fakeOp.PATH, FAKE_OP: "multi" }
      const without = await decode({ ...good, token: TOKEN_REF }, env)
      expect(Result.isFailure(without) && without.failure.message).toBe(
        `settings file /x/config.toml: token: op is signed in to more than one 1Password account, so ${TOKEN_REF} could not be read: set opAccount in config.toml (op's --account, e.g. my.1password.com)`,
      )
      const withAccount = await decode({ ...good, opAccount: "my.1password.com", token: TOKEN_REF }, env)
      expect(Result.isSuccess(withAccount)).toBe(true)
      expect(calls().at(-1)).toBe(`read --no-newline --account my.1password.com ${TOKEN_REF}`)
    })

    test("op not installed is an error naming the reference", async () => {
      const r = await decode({ ...good, token: TOKEN_REF }, { PATH: "/usr/bin:/bin" })
      expect(Result.isFailure(r) && r.failure.message).toBe(
        `settings file /x/config.toml: token: op (the 1Password CLI) is not installed or not on the PATH, so ${TOKEN_REF} could not be read`,
      )
    })

    test("a value too short to be a token is refused naming the reference, not the value", async () => {
      const short = "op://Personal/Agent Board/short"
      const original = readFileSync(join(fakeOp.bin, "op"), "utf8")
      writeFileSync(join(fakeOp.bin, "op"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${fakeOp.log}'\nprintf 'short-secret'\n`)
      try {
        const r = await decode({ ...good, token: short }, { PATH: fakeOp.PATH })
        expect(Result.isFailure(r) && r.failure.message).toContain(short)
        expect(Result.isFailure(r) && r.failure.message).not.toContain("short-secret")
      } finally {
        // Restore the fake for the other tests.
        writeFileSync(join(fakeOp.bin, "op"), original)
      }
    })

    test("inside a session, AGENT_BOARD_TOKEN is used and op never runs; without it, a refusal naming the reference", async () => {
      const session = { PATH: fakeOp.PATH, AGENT_BOARD_ROLE: "implementer", AGENT_BOARD_MACHINE: "m1" }
      const withToken = await decode({ ...good, token: TOKEN_REF }, { ...session, AGENT_BOARD_TOKEN: TOKEN })
      expect(Redacted.value(Result.getOrThrow(withToken).token)).toBe(TOKEN)
      const without = await decode({ ...good, token: TOKEN_REF }, session)
      expect(Result.isFailure(without) && without.failure.message).toBe(
        `settings file /x/config.toml: token: ${TOKEN_REF} is a 1Password reference, and a session never runs op: the runner hands sessions the value in their environment`,
      )
      expect(calls()).toEqual([])
    })

    test("the token is written back as the op:// reference; the file never holds the value", async () => {
      const path = join(dir, "rewrite.toml")
      writeFileSync(path, encodeToml({ ...good, token: TOKEN_REF }))
      // readSettings reads this process's environment: no session, no token there, the fake op on PATH,
      // and the tests' temp XDG_STATE_HOME (test/support/isolate.ts), so no live runner answers for op.
      const names = ["PATH", "AGENT_BOARD_TOKEN", "AGENT_BOARD_ROLE", "AGENT_BOARD_TASK", "AGENT_BOARD_PROJECT"] as const
      const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]))
      for (const n of names) delete process.env[n]
      process.env.PATH = fakeOp.PATH
      try {
        const settings = await Effect.runPromise(readSettings(path).pipe(Effect.provide(platformLayer)))
        // Compared, never diffed: a failure must not print a token.
        expect(sessionSecretEnv(settings).AGENT_BOARD_TOKEN === TOKEN).toBe(true)
        await Effect.runPromise(writeSettings({ ...settings, machine: "m2" }, path).pipe(Effect.provide(platformLayer)))
        // Settings made fresh (not decoded) with the same token keep the file's reference too.
        await Effect.runPromise(writeSettings({ ...settings, machine: "m2", token: Redacted.make(TOKEN), maxSessions: 3 }, path).pipe(Effect.provide(platformLayer)))
      } finally {
        for (const n of names) {
          if (saved[n] === undefined) delete process.env[n]
          else process.env[n] = saved[n]
        }
      }
      const text = readFileSync(path, "utf8")
      expect(Result.getOrThrow(parseToml(text))).toMatchObject({ token: TOKEN_REF, machine: "m2", maxSessions: 3 })
      expect(text).not.toContain(TOKEN)
      expect(calls()).toHaveLength(1)
    })

    test("[board] databaseUrl may be op:// too", async () => {
      const raw = { url: "http://localhost:8788/api/board", board: { databaseUrl: KEY_REF } }
      const r = await Effect.runPromise(decodeBoardConfig(raw, "/x/config.toml", { PATH: fakeOp.PATH }))
      expect(r._tag === "Some" && Redacted.value(r.value.databaseUrl)).toBe(KEY)
    })
  })

  describe("op:// in the agents env", () => {
    const agents: AgentsConfig = {
      ...defaultAgents,
      file: { ...defaultAgents.file, env: { TYPESAFE_API_KEY: KEY_REF, PLAIN: "x" } },
    }

    test("the runner's resolver reads it: the session gets the value, hidden in the prompt, cut out of logs", () => {
      expect(opReferences(agents)).toEqual([KEY_REF])
      const r = Result.getOrThrow(resolveAgent(agents, "implementer", {}, {}, (ref) => readOpRef(ref, { PATH: fakeOp.PATH })))
      expect(r.env).toMatchObject({ TYPESAFE_API_KEY: KEY, PLAIN: "x" })
      expect(r.promptEnv).toMatchObject({ TYPESAFE_API_KEY: "[hidden]", PLAIN: "x" })
      expect(r.secrets).toEqual([KEY])
      expect(r.unresolved).toEqual([])
    })

    test("without a resolver it is left out and shown as written; nothing runs op", () => {
      const r = Result.getOrThrow(resolveAgent(agents, "implementer", {}, {}))
      expect(r.env.PLAIN).toBe("x")
      expect("TYPESAFE_API_KEY" in r.env).toBe(false)
      expect(r.promptEnv.TYPESAFE_API_KEY).toBe(KEY_REF)
      expect(calls()).toEqual([])
    })

    test("one the runner cannot read fails the task with the reason, and no session starts", async () => {
      const board = new FakeBoard()
      const host = new FakeHost()
      board.add(makeTask("413", "implementer", "suppco", "Add retry."))
      const broken: AgentsConfig = { ...agents, file: { ...agents.file, env: { TYPESAFE_API_KEY: "op://Personal/Agent Board/missing" } } }
      await Effect.gen(function*() {
        const runner = yield* Effect.forkChild(run)
        yield* TestClock.adjust("10 millis")
        yield* TestClock.adjust("30 seconds").pipe(Effect.ensuring(Fiber.interrupt(runner)))
      }).pipe(
        Effect.provide(Layer.mergeAll(
          layers(board, host, { agents: () => Effect.succeed(broken), resolveRef: (ref) => readOpRef(ref, { PATH: fakeOp.PATH }) }),
          captureLogs().layer,
          TestClock.layer(),
        )),
        Effect.runPromise,
      )
      expect(host.starts).toEqual([])
      expect(board.calls.fail).toEqual([{
        task: "413",
        reason:
          "could not start a session: env TYPESAFE_API_KEY: op://Personal/Agent Board/missing: no such vault, item or field in 1Password",
      }])
    })

    test("the runner hands each session the resolved token and agents env; neither is in its prompt", async () => {
      const board = new FakeBoard()
      const host = new FakeHost()
      board.add(makeTask("414", "implementer", "suppco", "Add retry."))
      await Effect.gen(function*() {
        const runner = yield* Effect.forkChild(run)
        yield* TestClock.adjust("10 millis")
        yield* Fiber.interrupt(runner)
      }).pipe(
        Effect.provide(Layer.mergeAll(
          layers(board, host, {
            agents: () => Effect.succeed(agents),
            resolveRef: (ref) => readOpRef(ref, { PATH: fakeOp.PATH }),
            secretEnv: { AGENT_BOARD_TOKEN: TOKEN },
          }),
          captureLogs().layer,
          TestClock.layer(),
        )),
        Effect.runPromise,
      )
      expect(host.starts).toHaveLength(1)
      const spec = host.starts[0]!
      expect(spec.env).toMatchObject({ AGENT_BOARD_TOKEN: TOKEN, TYPESAFE_API_KEY: KEY })
      expect(spec.prompt).not.toContain(TOKEN)
      expect(spec.prompt).not.toContain(KEY)
    })
  })

  describe("a session's agent-board never runs op", () => {
    const cfg = join(dir, "cfg")
    mkdirSync(join(cfg, "agent-board"), { recursive: true })
    writeFileSync(
      join(cfg, "agent-board", "config.toml"),
      encodeToml({ url: "http://127.0.0.1:1/api/board", machine: "m1", serve: ["implementer"], maxSessions: 1, defaultRoot: dir, token: TOKEN_REF }),
      { mode: 0o600 },
    )
    // The session's agent-board: this checkout's CLI, first on PATH, beside the fake op.
    const abBin = join(dir, "ab-bin")
    mkdirSync(abBin, { recursive: true })
    writeFileSync(join(abBin, "agent-board"), `#!/bin/sh\nexec '${BUN}' --no-env-file '${MAIN}' "$@"\n`)
    chmodSync(join(abBin, "agent-board"), 0o755)
    const sessionEnv = {
      PATH: `${abBin}:${fakeOp.PATH}`,
      HOME: dir,
      XDG_CONFIG_HOME: cfg,
      AGENT_BOARD_ROLE: "implementer",
      AGENT_BOARD_MACHINE: "m1",
      AGENT_BOARD_PROJECT: "p",
    }
    const spec = (env: Record<string, string>) =>
      new SessionSpec({ name: "p-1-implementer", cwd: dir, command: ["claude"], prompt: "x", env, role: "implementer" })

    test("with AGENT_BOARD_TOKEN from the runner, `context show` reads the settings without op", async () => {
      const proc = Bun.spawnSync([join(abBin, "agent-board"), "context", "show"], {
        env: { ...sessionEnv, AGENT_BOARD_TOKEN: TOKEN },
        stdout: "pipe",
        stderr: "pipe",
      })
      const said = proc.stdout.toString() + proc.stderr.toString()
      expect(said).not.toContain("1Password")
      expect(said).not.toContain(TOKEN)
      expect(calls()).toEqual([])
    }, 30_000)

    test("without it, the preflight fails the session with the reason, and op never runs", async () => {
      const r = await Effect.runPromise(Effect.result(preflight(spec(sessionEnv), { baseEnv: {} })))
      expect(Result.isFailure(r) && r.failure.reason).toContain(
        `token: ${TOKEN_REF} is a 1Password reference, and a session never runs op`,
      )
      expect(calls()).toEqual([])
    }, 30_000)
  })

  /**
   * The runner shares the config file's op:// values over a socket (opShare.ts), so the Rex palette,
   * the map, board serve and the owner's commands do not each run op (and prompt for 1Password).
   */
  describe("the runner shares op:// values", () => {
    const DB_REF = "op://Personal/Agent Board/DATABASE_URL"
    // A short directory: a unix socket's path must fit in 104 bytes on macOS.
    const state = mkdtempSync("/tmp/ab-opshare-")
    const share = (read: (ref: string) => Promise<Result.Result<string, string>>, allowed: ReadonlyArray<string> = [TOKEN_REF]) =>
      serveOpShare({ path: opSocketPath({ XDG_STATE_HOME: state })!, allowed: () => new Set(allowed), read })

    test("a reference in the config file gets the runner's value; concurrent asks share one read", async () => {
      let reads = 0
      const s = share(async () => {
        reads++
        await Bun.sleep(50)
        return Result.succeed(TOKEN)
      })
      try {
        const env = { XDG_STATE_HOME: state }
        expect(await Promise.all([askRunner(TOKEN_REF, env), askRunner(TOKEN_REF, env)])).toEqual([TOKEN, TOKEN])
        expect(reads).toBe(1)
        expect(statSync(opSocketPath(env)!).mode & 0o777).toBe(0o600)
        expect(statSync(join(state, "agent-board", "op")).mode & 0o777).toBe(0o700)
      } finally {
        s.stop()
      }
      expect(existsSync(opSocketPath({ XDG_STATE_HOME: state })!)).toBe(false)
    })

    test("any other 1Password item is refused, never read", async () => {
      let reads = 0
      const s = share(async () => {
        reads++
        return Result.succeed("other")
      })
      try {
        expect(await askRunner("op://Personal/Bank/password", { XDG_STATE_HOME: state })).toBeUndefined()
        expect(await askRunner("not a reference", { XDG_STATE_HOME: state })).toBeUndefined()
        expect(reads).toBe(0)
      } finally {
        s.stop()
      }
    })

    test("with a runner up, decoding the settings never runs op", async () => {
      const s = share(async () => Result.succeed(TOKEN))
      try {
        const r = await decode({ ...good, token: TOKEN_REF }, { PATH: fakeOp.PATH, XDG_STATE_HOME: state })
        expect(Result.isSuccess(r) && Redacted.value(r.success.token)).toBe(TOKEN)
        expect(calls()).toEqual([])
      } finally {
        s.stop()
      }
    })

    test("with no runner, or one that could not read it, op runs as before", async () => {
      expect(Result.isSuccess(await decode({ ...good, token: TOKEN_REF }, { PATH: fakeOp.PATH, XDG_STATE_HOME: state }))).toBe(true)
      expect(calls()).toHaveLength(1)
      clearOpCache()
      writeFileSync(fakeOp.log, "")
      const s = share(async () => Result.fail("1Password is signed out or locked"))
      try {
        expect(Result.isSuccess(await decode({ ...good, token: TOKEN_REF }, { PATH: fakeOp.PATH, XDG_STATE_HOME: state }))).toBe(true)
        expect(calls()).toHaveLength(1)
      } finally {
        s.stop()
      }
    })

    test("a session never asks the runner", async () => {
      let reads = 0
      const s = share(async () => {
        reads++
        return Result.succeed(TOKEN)
      })
      try {
        const r = await decode({ ...good, token: TOKEN_REF }, {
          PATH: fakeOp.PATH,
          XDG_STATE_HOME: state,
          AGENT_BOARD_ROLE: "implementer",
          AGENT_BOARD_MACHINE: "m1",
        })
        expect(Result.isFailure(r)).toBe(true)
        expect(reads).toBe(0)
        expect(calls()).toEqual([])
      } finally {
        s.stop()
      }
    })

    test("[board] databaseUrl comes from the runner too", async () => {
      const s = share(async (ref) => Result.succeed(ref === DB_REF ? "postgres://u@db.example/agent_board" : TOKEN), [TOKEN_REF, DB_REF])
      try {
        const raw = { url: "http://127.0.0.1:8788/api/board", board: { databaseUrl: DB_REF } }
        const r = await Effect.runPromise(decodeBoardConfig(raw, "/x/config.toml", { PATH: fakeOp.PATH, XDG_STATE_HOME: state }))
        expect(Option.isSome(r) && Redacted.value(r.value.databaseUrl)).toBe("postgres://u@db.example/agent_board")
        expect(calls()).toEqual([])
      } finally {
        s.stop()
      }
    })

    test("the runner's start reads every op:// value in the file, so [gateway] boardToken needs no op", async () => {
      const home = mkdtempSync("/tmp/ab-opstart-")
      const configPath = join(home, "config.toml")
      const raw = { ...good, token: TOKEN_REF, gateway: { boardToken: GATEWAY_REF }, env: { TYPESAFE_API_KEY: KEY_REF } }
      writeFileSync(configPath, encodeToml(raw), { mode: 0o600 })
      const runner = { PATH: fakeOp.PATH, XDG_STATE_HOME: join(home, "state") }
      const started = startOpShare({ configPath, env: runner })
      try {
        expect(started.failed).toEqual([])
        expect(calls().sort()).toEqual([GATEWAY_REF, KEY_REF, TOKEN_REF].map((ref) => `read --no-newline ${ref}`).sort())
        // Another process (gateway serve in up's pane): nothing read yet, and nobody there to unlock.
        clearOpCache()
        writeFileSync(fakeOp.log, "")
        const r = await Effect.runPromise(decodeGatewayConfig(raw, configPath, runner))
        expect(Option.isSome(r) && Redacted.value(r.value.boardToken)).toBe(GATEWAY_TOKEN)
        expect(calls()).toEqual([])
      } finally {
        started.share?.stop()
      }
    })

    // #17079 finding 4: a socket that could not be opened dropped the per-reference failures.
    test("the runner's start keeps each unread reference's reason when the socket cannot be opened", () => {
      const home = mkdtempSync("/tmp/ab-opstart-")
      const configPath = join(home, "config.toml")
      writeFileSync(configPath, encodeToml({ ...good, token: TOKEN_REF, gateway: { boardToken: "op://v/missing/field" } }), { mode: 0o600 })
      // The state folder's parent is a file, so the socket's folder cannot be made.
      writeFileSync(join(home, "state"), "")
      const started = startOpShare({ configPath, env: { PATH: fakeOp.PATH, XDG_STATE_HOME: join(home, "state") } })
      expect(started.share).toBeUndefined()
      expect(started.shareFailed).toBeString()
      expect(started.failed).toHaveLength(1)
      expect(started.failed[0]).toContain("op://v/missing/field")
    })

    test("only the config file's op:// values are shared", () => {
      expect([...opRefsIn({ token: TOKEN_REF, url: "http://x", board: { databaseUrl: DB_REF }, env: { K: KEY_REF, N: "$N" }, serve: ["lead"] })].sort())
        .toEqual([DB_REF, KEY_REF, TOKEN_REF].sort())
    })
  })

  /**
   * A client command (not board serve, up or the runner) reads only the token: never [board]
   * databaseUrl or the agents env, so it runs op at most once, and not at all with a runner up.
   */
  describe("a client command reads only the token", () => {
    const home = mkdtempSync("/tmp/ab-opclient-")
    const cfg = join(home, "cfg")
    mkdirSync(join(cfg, "agent-board"), { recursive: true })
    writeFileSync(
      join(cfg, "agent-board", "config.toml"),
      encodeToml({
        url: "http://127.0.0.1:1/api/board",
        machine: "m1",
        serve: ["implementer"],
        maxSessions: 1,
        defaultRoot: home,
        token: TOKEN_REF,
        board: { databaseUrl: "op://Personal/Agent Board/DATABASE_URL" },
        env: { TYPESAFE_API_KEY: KEY_REF },
      }),
      { mode: 0o600 },
    )
    const env = { PATH: fakeOp.PATH, HOME: home, XDG_CONFIG_HOME: cfg, XDG_STATE_HOME: join(home, "state") }
    const inbox = () => Bun.spawnSync([BUN, "--no-env-file", MAIN, "inbox"], { env, stdout: "pipe", stderr: "pipe" })

    test("with an op:// databaseUrl and agents env, `inbox` reads the token alone", () => {
      const said = (p: ReturnType<typeof inbox>) => p.stdout.toString() + p.stderr.toString()
      const proc = inbox()
      expect(said(proc)).not.toContain(TOKEN)
      expect(calls()).toEqual([`read --no-newline ${TOKEN_REF}`])
    }, 30_000)

    test("with a runner up, `inbox` runs no op at all", async () => {
      const s = serveOpShare({ path: opSocketPath(env)!, allowed: () => configOpRefs(join(cfg, "agent-board", "config.toml")), read: async () => Result.succeed(TOKEN) })
      try {
        const proc = Bun.spawn([BUN, "--no-env-file", MAIN, "inbox"], { env, stdout: "pipe", stderr: "pipe" })
        await proc.exited
        expect(calls()).toEqual([])
      } finally {
        s.stop()
      }
    }, 30_000)
  })
})

/** The config file: atomic mode-600 writes (also concurrent), config init/show and init --force, and an older layout refused. */
describe("cli-config-compat", () => {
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
        env: { PATH: process.env.PATH, HOME: process.env.HOME, XDG_CONFIG_HOME: dir, XDG_STATE_HOME: process.env.XDG_STATE_HOME }, stdout: "pipe", stderr: "pipe",
      })
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(stdout + stderr).not.toContain(token)
      return { code, stdout, stderr }
    }
    try {
      // No folder: help works; what needs the config names the fix.
      expect((await cli(["--help"])).code).toBe(0)
      for (const args of [["config", "show"], ["prompt", "show", "implementer"]]) {
        const failed = await cli(args)
        expect(failed.code).not.toBe(0)
        expect(failed.stderr).toContain(`no config file at ${path}; run agent-board config init --update`)
      }
      // config init writes the whole folder from the template: config.toml, phases/, the schema.
      const init = await cli(["config", "init"])
      expect(init.code).toBe(0)
      expect(readFileSync(path, "utf8")).toBe(templateConfigText)
      expect(templateConfigText.startsWith("#:schema ./config.schema.json\n# ")).toBe(true)
      for (const section of ["[prompt]\ntemplate = '''\n", "[pipeline]\norder = ", "[phases.review]\n", "[intents.work]\n", "[prompt.roles]\n"]) {
        expect(templateConfigText).toContain(section)
      }
      for (const [file, text] of Object.entries(templateFiles)) {
        expect(readFileSync(join(dir, "agent-board", file), "utf8")).toBe(text)
        expect(init.stdout).toContain(`wrote ${join(dir, "agent-board", file)}`)
      }
      expect(existsSync(join(dir, "agent-board", "config.schema.json"))).toBe(true)
      expect(statSync(path).mode & 0o777).toBe(0o600)
      // Again, without --update: refused, naming it.
      const again = await cli(["config", "init"])
      expect(again.code).not.toBe(0)
      expect(again.stderr).toContain("exists; run agent-board config init --update")
      const initArgs = ["init", "--url", "https://example.com/api/board", "--token", token, "--machine", "m1", "--json"]
      expect((await cli(initArgs)).code).toBe(0)
      const customized = readFileSync(path, "utf8")
        .replace("[roles]\n", "[roles]\n\n# my lead\n[roles.lead]\nmodel = \"opus\" # bigger\n") + "\n# kept\n[extra]\nretained = true\n"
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
      expect((await cli(["config", "init", "--update"])).stdout).toContain("has every key and file; nothing added")
      expect(readFileSync(path, "utf8")).toBe(text)
      const shown = await cli(["config", "show", "--json"])
      expect(shown.code).toBe(0)
      expect(JSON.parse(shown.stdout)).toMatchObject({ dir: join(dir, "agent-board"), path, missing: [], order: ["plan", "build", "verify", "review", "learn"] })
      expect(statSync(path).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  test("config init --update adds a missing [phases.review] and phases/review/project.md, never touching what the folder has", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-config-update-"))
    const cfg = join(dir, "agent-board")
    const path = join(cfg, "config.toml")
    const cli = async (args: string[]) => {
      const child = Bun.spawn([process.execPath, "--no-env-file", MAIN, ...args], {
        env: { PATH: process.env.PATH, HOME: process.env.HOME, XDG_CONFIG_HOME: dir, XDG_STATE_HOME: process.env.XDG_STATE_HOME }, stdout: "pipe", stderr: "pipe",
      })
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      return { code, stdout, stderr }
    }
    try {
      expect((await cli(["config", "init"])).code).toBe(0)
      // The owner's edits: a value with a comment, a phase prompt; a table and a file gone.
      const review = templateConfigText.slice(templateConfigText.indexOf("[phases.review]\n"), templateConfigText.indexOf("[phases.learn]\n"))
      const edited = templateConfigText
        .replace(review, "")
        .replace('[phases.build]\ntakes = "one row of the approved PRD\'s Tasks"\noutput = "an open PR that passes the repo\'s checks"\ntime_box = "45m"', '[phases.build]\n# mine\ntakes = "my row"\noutput = "an open PR that passes the repo\'s checks"\ntime_box = "90m"')
      expect(edited).not.toContain("[phases.review]")
      expect(edited).toContain('time_box = "90m"')
      writeFileSync(path, edited)
      writeFileSync(join(cfg, "phases", "build", "prompt.md"), "MY BUILD\n")
      rmSync(join(cfg, "phases", "review", "project.md"))
      // Without them the review phase names what is missing, with the fix.
      const broken = await cli(["prompt", "show", "review"])
      expect(broken.code).not.toBe(0)
      expect(broken.stderr).toContain(`${path} has no [phases.review]; run agent-board config init --update`)
      expect((await cli(["config", "show"])).stdout).toContain("# missing phases.review: run agent-board config init --update")

      const update = await cli(["config", "init", "--update"])
      expect(update.code).toBe(0)
      expect(update.stdout.split("\n").filter((l) => l.startsWith("added ") || l.startsWith("wrote ") && !l.endsWith("config.schema.json"))).toEqual([
        "added [phases.review]",
        `wrote ${join(cfg, "phases", "review", "project.md")}`,
      ])
      const text = readFileSync(path, "utf8")
      // Every edit kept, as written; only the table added, as the template writes it, at the end.
      expect(text.startsWith(edited.trimEnd())).toBe(true)
      expect(text.slice(edited.trimEnd().length)).toBe(`\n\n${review.trimEnd()}\n`)
      const saved = Bun.TOML.parse(text) as { phases: Record<string, { takes: string; time_box: string }> }
      expect(saved.phases.build).toMatchObject({ takes: "my row", time_box: "90m" })
      expect(saved.phases.review).toEqual((templateConfig.phases as Record<string, never>).review)
      expect(readFileSync(join(cfg, "phases", "build", "prompt.md"), "utf8")).toBe("MY BUILD\n")
      expect(readFileSync(join(cfg, "phases", "review", "project.md"), "utf8")).toBe(templateFiles["phases/review/project.md"]!)
      expect((await cli(["prompt", "show", "review"])).code).toBe(0)
      expect((await cli(["prompt", "show", "build"])).stdout).toContain("MY BUILD")
      // Nothing left to add.
      expect((await cli(["config", "init", "--update"])).stdout).toContain("nothing added")
      expect(readFileSync(path, "utf8")).toBe(text)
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
})

/**
 * The Claude Code PreToolUse hook the claude harness gives every session (the template config.toml): it
 * denies AskUserQuestion with "escalate with agent-board ask". The hook is plain sh, run as Claude
 * Code runs it, so it denies with no agent-board on the PATH and with an old one that has no `hook`.
 */
describe("cli-hook", () => {
  const input = (tool: string) =>
    JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", tool_name: tool, tool_input: {} })

  describe("the claude harness's hook, as Claude Code runs it", () => {
    /** The template's hooks every claude session gets, from config.toml through the agents file. */
    const builtInHooks = async () => {
      const loaded = await Effect.runPromise(
        loadAgents({ env: { XDG_CONFIG_HOME: completed(join(tempDir("cli-hook"), "cfg")) } }).pipe(Effect.provide(platformLayer)),
      )
      const command = Result.getOrThrow(resolveAgent(loaded, "orchestrator")).command
      const settings = JSON.parse(command[command.indexOf("--settings") + 1]!) as {
        hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }> }
      }
      return settings.hooks.PreToolUse
    }

    /** Run a hook command as Claude Code does: through the shell, the tool call's JSON on stdin. */
    const runHook = async (command: string, path: string, stdin = input("AskUserQuestion")) => {
      const p = Bun.spawn(["/bin/sh", "-c", command], {
        env: { PATH: path, HOME: tempDir("cli-hook") },
        stdin: new TextEncoder().encode(stdin),
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
      return { code, stdout, stderr }
    }

    test("two hooks, AskUserQuestion and Bash, neither of which runs agent-board", async () => {
      const hooks = await builtInHooks()
      expect(hooks.map((h) => h.matcher)).toEqual(["AskUserQuestion", "Bash"])
      for (const h of hooks) {
        expect(h.hooks).toHaveLength(1)
        expect(h.hooks[0]!.command).not.toContain("agent-board hook")
      }
    })

    test("denies (exit 2, the reason on stderr) with no agent-board on the PATH", async () => {
      const [hook] = (await builtInHooks())[0]!.hooks
      expect(Bun.which("agent-board", { PATH: "/usr/bin:/bin" })).toBeNull()
      expect(await runHook(hook!.command, "/usr/bin:/bin")).toEqual({ code: 2, stdout: "", stderr: "escalate with agent-board ask\n" })
    })

    test("denies with a stale agent-board first on the PATH (no hook command: usage, exit 1)", async () => {
      const [hook] = (await builtInHooks())[0]!.hooks
      const bin = tempDir("cli-hook-stale")
      const stale = join(bin, "agent-board")
      writeFileSync(stale, "#!/bin/sh\necho 'usage: agent-board <command>'\nexit 1\n")
      chmodSync(stale, 0o755)
      expect(await runHook(hook!.command, `${bin}:/usr/bin:/bin`)).toEqual({ code: 2, stdout: "", stderr: "escalate with agent-board ask\n" })
    })
  })

  describe("the claude harness's Bash hook: board traffic only through agent-board", () => {
    const bashHook = async () => {
      const loaded = await Effect.runPromise(
        loadAgents({ env: { XDG_CONFIG_HOME: completed(join(tempDir("cli-hook"), "cfg")) } }).pipe(Effect.provide(platformLayer)),
      )
      const command = Result.getOrThrow(resolveAgent(loaded, "implementer")).command
      const settings = JSON.parse(command[command.indexOf("--settings") + 1]!) as {
        hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> }
      }
      return settings.hooks.PreToolUse.find((h) => h.matcher === "Bash")!.hooks[0]!.command
    }
    const bash = (command: string, description = "x") =>
      JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, description } })
    const run = async (hook: string, command: string, path = "/usr/bin:/bin", description = "x") => {
      const p = Bun.spawn(["/bin/sh", "-c", hook], {
        env: { PATH: path, HOME: tempDir("cli-hook") },
        stdin: new TextEncoder().encode(bash(command, description)),
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stderr, code] = await Promise.all([new Response(p.stderr).text(), p.exited])
      return { code, stderr }
    }
    const reason = "talk to the board only with agent-board (ask, done, thread, ...), not vb or HTTP to the board\n"

    test("denies vb, however it is run, and curl/wget/fetch at the board", async () => {
      const hook = await bashHook()
      const checks: Array<Promise<void>> = []
      for (
        const c of [
          "vb tasks list",
          "bunx vb whoami",
          "npx vb post main hi",
          "bun x vb whoami",
          "cd /tmp && vb whoami",
          "echo hi\nvb post main x",
          "node_modules/.bin/vb whoami",
          "curl -s http://localhost:8788/api/board/tasks",
          "x=1; curl -H \"Authorization: Bearer $AGENT_BOARD_TOKEN\" http://127.0.0.1:8788/q",
          "wget -qO- \"$BOARD_URL/tasks\"",
          "bun -e \"await fetch(process.env.BOARD_URL + '/tasks')\"",
        ]
      ) checks.push(run(hook, c).then((r) => expect({ c, ...r }).toEqual({ c, code: 2, stderr: reason })))
      await Promise.all(checks)
    }, 30_000)

    test("denies vb and curl however a command starts: NAME=value words, env/command/time/exec/nohup/sudo, sh -c, braces, a tab (#12574 finding 1)", async () => {
      const hook = await bashHook()
      const checks: Array<Promise<void>> = []
      for (
        const c of [
          "BOARD_URL=http://localhost:8788/api/board BOARD_TOKEN=$T vb threads list",
          "BOARD_TOKEN=$T curl -H \"authorization: Bearer $BOARD_TOKEN\" http://localhost:8788/api/board/threads",
          "env vb threads list",
          "env -i BOARD_TOKEN=$T vb whoami",
          "time vb whoami",
          "command curl -s http://localhost:8788/api/board/threads",
          "exec vb whoami",
          "nohup vb whoami",
          "sudo -u me vb whoami",
          "bash -c 'vb whoami'",
          "sh -c \"curl -s http://localhost:8788/api/board/threads\"",
          "bash -lc 'cd /tmp && BOARD_TOKEN=x vb whoami'",
          "{ vb whoami; }",
          "\tvb whoami",
          "ls 2>&1 | vb post main x",
          "echo \"$(vb whoami)\"",
          "echo `vb whoami`",
          "eval \"vb whoami\"",
          "\"vb\" whoami",
          "if true; then vb whoami; fi",
          "bash <<EOF\nvb whoami\nEOF",
          "pnpm dlx vb whoami",
        ]
      ) checks.push(run(hook, c).then((r) => expect({ c, ...r }).toEqual({ c, code: 2, stderr: reason })))
      await Promise.all(checks)
    }, 30_000)

    test("allows quoted text, heredoc bodies, search patterns and descriptions that mention vb or the board (#12574 finding 4)", async () => {
      const hook = await bashHook()
      const checks: Array<Promise<void>> = []
      for (
        const c of [
          "git commit -m \"Bash hook: denies fetch( with /api/board\"",
          "git commit -m 'docs (vb is Vercel Board)'",
          "git commit -F - <<'EOF'\nBash hook\n\ncurl -s http://localhost:8788/api/board/threads\nvb whoami\nEOF",
          "git commit -m \"$(cat <<'EOF'\nIt's the hook: curl … /api/board (vb)\nEOF\n)\"",
          "rg 'fetch(' packages/api/board.ts",
          "grep -n 'BOARD_TOKEN=$T vb' test/cli-hook.test.ts",
          "echo 'bash -c vb'",
        ]
      ) checks.push(run(hook, c).then((r) => expect({ c, ...r }).toEqual({ c, code: 0, stderr: "" })))
      // The description is not the command: only tool_input.command is read.
      checks.push(run(hook, "ls", "/usr/bin:/bin", "List files (vb notes, curl /api/board)").then((r) => expect(r).toEqual({ code: 0, stderr: "" })))
      await Promise.all(checks)
    }, 30_000)

    test("the template config.toml carries packages/cli/hooks/bash-board.awk as it is (bun packages/cli/scripts/bash-hook.ts writes it)", async () => {
      const loaded = await Effect.runPromise(
        loadAgents({ env: { XDG_CONFIG_HOME: completed(join(tempDir("cli-hook"), "cfg")) } }).pipe(Effect.provide(platformLayer)),
      )
      const command = Result.getOrThrow(resolveAgent(loaded, "implementer")).command
      expect(command[command.indexOf("--settings") + 1]).toBe(hookSettings(await Bun.file(awkPath).text()))
    })

    test("allows normal Bash, agent-board itself, and searches that only mention vb or the board's path", async () => {
      const hook = await bashHook()
      const checks: Array<Promise<void>> = []
      for (
        const c of [
          "bun test",
          "agent-board thread 12548",
          "agent-board ask \"vb or curl?\"",
          "git fetch origin && git rebase origin/main",
          "grep -rn \"vb \" packages",
          "rg \"http://localhost:8788/api/board\" docs",
          "cat vb.md; echo vbx",
          "curl -s https://example.com",
        ]
      ) checks.push(run(hook, c).then((r) => expect({ c, ...r }).toEqual({ c, code: 0, stderr: "" })))
      await Promise.all(checks)
    }, 30_000)

    test("fails closed: with no awk on the PATH it denies; so does input with no tool_input.command", async () => {
      const hook = await bashHook()
      expect(await run(hook, "ls", "/nonexistent")).toEqual({ code: 2, stderr: expect.stringContaining(reason) })
      const p = Bun.spawn(["/bin/sh", "-c", hook], {
        env: { PATH: "/usr/bin:/bin" },
        stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Bash", tool_input: {} })),
        stderr: "pipe",
      })
      expect(await p.exited).toBe(2)
    })
  })

  describe("up's standing orchestrator", () => {
    test("its PATH has this agent-board's directory first, as a runner session's does, then the agent env's PATH or the host's", () => {
      const base = { AGENT_BOARD_ROLE: "orchestrator", AGENT_BOARD_MACHINE: "m1" }
      const env = orchestratorEnv(base, { TYPESAFE_API_KEY: "k" }, "/runner/bin", "/usr/bin:/runner/bin:/Users/me/.local/bin")
      expect(env).toEqual({ ...base, TYPESAFE_API_KEY: "k", PATH: "/runner/bin:/usr/bin:/Users/me/.local/bin" })
      expect(env.PATH).toBe(sessionPath("/runner/bin", "/usr/bin:/runner/bin:/Users/me/.local/bin"))
      expect(orchestratorEnv(base, { PATH: "/agent/path" }, "/runner/bin", "/usr/bin").PATH).toBe("/runner/bin:/agent/path")
      expect(orchestratorEnv(base, {}, "/runner/bin", undefined).PATH).toBe("/runner/bin")
    })
  })
})

describe("postgres-up", () => {
  /** Fake pg_isready, brew, psql and createdb: each answers from `state`, and every call is recorded. */
  const fake = (state: { up: boolean; installed?: boolean; startFails?: boolean; startsUp?: boolean; db?: boolean }) => {
    const calls: Array<string> = []
    const ok = (stdout = ""): RunResult => ({ exitCode: 0, stdout, stderr: "" })
    const tools: Tools = {
      find: (name) => `/bin/${name}`,
      sleep: () => Effect.void,
      run: (argv) =>
        Effect.sync(() => {
          const [bin, ...args] = argv
          const line = [bin!.slice("/bin/".length), ...args].join(" ")
          calls.push(line)
          if (line.startsWith("pg_isready")) return { exitCode: state.up ? 0 : 2, stdout: "", stderr: "" }
          if (line.startsWith("brew list")) return state.installed === false ? { exitCode: 1, stdout: "", stderr: "" } : ok("postgresql@18 17.6")
          if (line.startsWith("brew services start")) {
            if (state.startFails) return { exitCode: 1, stdout: "", stderr: "Error: Failure while executing launchctl bootstrap" }
            if (state.startsUp !== false) state.up = true
            return ok()
          }
          if (line.startsWith("psql")) {
            return state.db ? ok("1") : { exitCode: 2, stdout: "", stderr: "psql: error: FATAL:  database \"agent_board\" does not exist" }
          }
          if (line.startsWith("createdb")) {
            state.db = true
            return ok()
          }
          return { exitCode: 127, stdout: "", stderr: "unknown" }
        }),
    }
    return { tools, calls }
  }

  const url = "postgres://kevin@localhost:5432/agent_board"

  describe("the board's Postgres programs", () => {
    test("pg_dump comes from the pinned major's keg, even when another major's is first on the PATH", () => {
      const keg = "/opt/homebrew/opt/postgresql@18/bin/pg_dump"
      expect(findPgTool("pg_dump", (p) => p === keg, () => "/opt/homebrew/bin/pg_dump")).toBe(keg)
    })
    test("without the keg, the one on the PATH; with neither, none", () => {
      expect(findPgTool("pg_dump", () => false, () => "/usr/bin/pg_dump")).toBe("/usr/bin/pg_dump")
      expect(findPgTool("pg_dump", () => false, () => null)).toBeUndefined()
    })
  })

  describe("up's Postgres check", () => {
    test("running, database there: nothing started or created", async () => {
      const { tools, calls } = fake({ up: true, db: true })
      const check = await Effect.runPromise(ensurePostgres(url, tools))
      expect(describeCheck(check)).toBe("postgres: running")
      expect(calls).toEqual(["pg_isready -h localhost -p 5432 -t 2", "psql --no-password -h localhost -p 5432 -U kevin -d agent_board -Atc select 1"])
    })

    test("down: brew services start, wait, then createdb a missing database", async () => {
      const { tools, calls } = fake({ up: false, db: false })
      const check = await Effect.runPromise(ensurePostgres(url, tools))
      expect(describeCheck(check)).toBe("postgres: started (brew services start postgresql@18); created database agent_board")
      expect(calls).toContain("brew services start postgresql@18")
      expect(calls.at(-1)).toBe("createdb --no-password -h localhost -p 5432 -U kevin agent_board")
    })

    test("failed: brew cannot start it, it never comes up, it is not installed, or it is remote", async () => {
      const said = async (state: Parameters<typeof fake>[0], at = url) =>
        describeCheck(await Effect.runPromise(ensurePostgres(at, fake(state).tools)))
      expect(await said({ up: false, startFails: true })).toBe(
        "postgres: failed: brew services start postgresql@18: Error: Failure while executing launchctl bootstrap",
      )
      expect(await said({ up: false, startsUp: false })).toStartWith(
        "postgres: failed: started postgresql@18, but localhost:5432 is not accepting connections after 20s",
      )
      expect(await said({ up: false, installed: false })).toBe(
        "postgres: failed: Postgres at localhost:5432 is not accepting connections; brew install postgresql@18",
      )
      expect(await said({ up: false }, "postgres://db.example:5432/agent_board")).toBe(
        "postgres: failed: Postgres at db.example:5432 is not accepting connections",
      )
    })

    test("a password goes to PGPASSWORD, never into argv or a reason", async () => {
      const seen: Array<Readonly<Record<string, string>> | undefined> = []
      const { tools, calls } = fake({ up: true, db: false })
      const watching: Tools = { ...tools, run: (argv, env) => (seen.push(env), tools.run(argv, env)) }
      await Effect.runPromise(ensurePostgres("postgres://kevin:s3cret@localhost:5432/agent_board", watching))
      expect(calls.join(" ")).not.toContain("s3cret")
      expect(seen.at(-1)).toEqual({ PGPASSWORD: "s3cret" })
    })
  })
})
