/**
 * The agent-board command: refusals, the palette, the compiled binary, the map's questions and HQ's watch.
 */
import { beforeAll, describe, expect, test } from "bun:test"
import { readFileSync, mkdtempSync } from "node:fs"
import { join, resolve } from "node:path"
import { cleanEnv, runCli, runCliHere, tempDir } from "./support/cli-board.ts"
import { encodeToml } from "../packages/cli/src/toml.ts"
import { agentBoard } from "../packages/cli/src/main.ts"
import { type PaletteCommand, paletteCommands } from "../packages/cli/src/commands/palette.ts"
import { Effect, Option, Result } from "effect"
import { Board, Claims, MessageId, Read, Talk } from "@agent-board/protocol"
import { type Answering, type OwnerAsk, render, type Snapshot } from "@agent-board/host-rex/map"
import { questionBody, renderQuestion, wrap } from "@agent-board/host-rex/question"
import { pickRow, toOwnerAsks, afterRead, needsYouRows, reasonOf } from "../packages/cli/src/commands/map.ts"
import { type QuestionView, toDetail, viewKey } from "../packages/cli/src/questionView.ts"
import { startBoard } from "./support/protocol-board.ts"
import { tmpdir } from "node:os"
import { type FileStat, graceMs, initialState, mapEnv, type MapRecord, nudgeMap, nudgeStamp, readHqSession, readMapRecord, retryMs, rexRestartMap, stampOf, staleMap, tick, type WatchDeps, type WatchState, writeHqRecord, writeMapRecord } from "../packages/cli/src/hqWatch.ts"

/**
 * The agent-board command's refusals and usage errors, and who-is-calling from the environment.
 * None of these reach a board: each is refused before any call, so the URL points nowhere. Most run
 * the command in this process (runCliHere); two run it as its own process.
 */
describe("cli-refusals", () => {
  const NOWHERE = "http://127.0.0.1:9/api/board"
  let dir: string
  let env: Record<string, string>

  /** A session's environment as the runner sets it; its board and token come from the settings file in `dir`. */
  const session = (extra: Record<string, string>) => ({
    ...cleanEnv(),
    XDG_CONFIG_HOME: join(dir, "cfg"),
    AGENT_BOARD_MACHINE: "m1",
    AGENT_BOARD_PROJECT: "demo",
    AGENT_BOARD_TASK: "1",
    ...extra,
  })

  /** The board's token, as init saved it. */
  const TOKEN = "refusals-test-token-".repeat(3)

  /** The settings file's token never appears in the output. */
  const noToken = (r: { stdout: string; stderr: string }) => {
    expect(r.stdout).not.toContain(TOKEN)
    expect(r.stderr).not.toContain(TOKEN)
  }

  beforeAll(async () => {
    dir = tempDir("ab-refusals")
    env = cleanEnv({ XDG_CONFIG_HOME: join(dir, "cfg") })
    expect((await runCliHere(["init", "--url", NOWHERE, "--token", TOKEN, "--machine", "m1"], { env, cwd: dir })).code).toBe(0)
  })

  describe("agent-board refusals", () => {
    test("assign as an implementer exits non-zero with the reason", async () => {
      // A real process: the exit code and stderr as a shell sees them.
      const r = await runCli(["assign", "reviewer", "check it"], { env: session({ AGENT_BOARD_ROLE: "implementer" }), cwd: dir })
      expect(r.code).not.toBe(0)
      expect(r.stderr).toContain("assign refused: an implementer has no role below it")
      noToken(r)
    })

    test("text from an argument and --file at once is a usage error", async () => {
      const r = await runCliHere(["done", "x", "--file", join(dir, "nope")], { env: session({ AGENT_BOARD_ROLE: "implementer" }), cwd: dir })
      expect(r.code).toBe(2)
      expect(r.stderr).toContain("not both")
    })

    test("a session missing a variable names it, and never prints the token", async () => {
      const env = session({ AGENT_BOARD_ROLE: "lead" })
      delete (env as Record<string, string | undefined>).AGENT_BOARD_MACHINE
      const r = await runCliHere(["inbox"], { env, cwd: dir })
      expect(r.code).not.toBe(0)
      expect(r.stderr).toContain("AGENT_BOARD_MACHINE")
      noToken(r)
    })

    test("a session ignores Board's own BOARD_URL and BOARD_TOKEN: a shell profile cannot point it at another board", async () => {
      const hits: Array<string> = []
      const other = Bun.serve({ port: 0, fetch: (req) => (hits.push(req.url), new Response("{}", { status: 500 })) })
      try {
        const r = await runCliHere(["inbox"], {
          env: session({ AGENT_BOARD_ROLE: "lead", BOARD_URL: `http://127.0.0.1:${other.port}/api/board`, BOARD_TOKEN: "x".repeat(40) }),
          cwd: dir,
        })
        expect(r.code).not.toBe(0)
        expect(hits).toEqual([])
        noToken(r)
      } finally {
        other.stop(true)
      }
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
      const env = session({ AGENT_BOARD_ROLE: value ?? "" })
      if (value === undefined) delete (env as Record<string, string | undefined>).AGENT_BOARD_ROLE
      return env
    }

    test("session variables without AGENT_BOARD_ROLE are an error naming it, never the owner", async () => {
      for (const value of [undefined, ""]) {
        const r = await runCliHere(["request", "act as owner?"], { env: withoutRole(value), cwd: dir })
        expect(r.code).not.toBe(0)
        expect(r.stderr).toContain("AGENT_BOARD_ROLE")
        noToken(r)
      }
      // Only AGENT_BOARD_PROJECT, even empty, is enough to make it a session.
      const r = await runCliHere(["request", "x"], { env: { ...cleanEnv(), XDG_CONFIG_HOME: join(dir, "cfg"), AGENT_BOARD_PROJECT: "" }, cwd: dir })
      expect(r.code).not.toBe(0)
      expect(r.stderr).toContain("AGENT_BOARD_ROLE")
    })

    test("a malformed board URL is refused, naming the field", async () => {
      const r = await runCliHere(["init", "--url", "http://%", "--token", TOKEN], { env: cleanEnv({ XDG_CONFIG_HOME: tempDir("ab-url") }), cwd: dir })
      expect(r.code).not.toBe(0)
      expect(r.stdout + r.stderr).toContain("--url")
      const cfg = tempDir("ab-badurl")
      await Bun.write(join(cfg, "agent-board", "config.toml"), encodeToml({
        ...Bun.TOML.parse(readFileSync(join(dir, "cfg", "agent-board", "config.toml"), "utf8")),
        url: "https://exa mple.com",
      }))
      const f = await runCliHere(["inbox"], { env: cleanEnv({ XDG_CONFIG_HOME: cfg }), cwd: dir })
      expect(f.code).not.toBe(0)
      expect(f.stderr).toContain("url")
    })

    test("with --json, a refusal is one JSON object on stderr and nothing on stdout", async () => {
      const r = await runCliHere(["assign", "reviewer", "check", "--json"], { env: session({ AGENT_BOARD_ROLE: "implementer" }), cwd: dir })
      expect(r.code).not.toBe(0)
      expect(r.stdout).toBe("")
      expect(JSON.parse(r.stderr)).toEqual({ error: { tag: "NotAllowed", reason: "assign refused: an implementer has no role below it" } })

      const usage = await runCliHere(["role", "edit", "lead", "--json"], { env, cwd: dir })
      expect(usage.code).not.toBe(0)
      expect(usage.stdout).toBe("")
      const u = JSON.parse(usage.stderr) as { error: { tag: string; reason: string } }
      expect(u.error.tag).toBe("Usage")
      expect(u.error.reason).toContain("--file")

      const setting = await runCliHere(["setting", "set", "foldr.x", "y", "--json"], { env, cwd: dir })
      expect(JSON.parse(setting.stderr).error.tag).toBe("UnknownSetting")
      const missing = await runCliHere(["inbox", "--json"], { env: session({ AGENT_BOARD_ROLE: "captain" }), cwd: dir })
      expect(JSON.parse(missing.stderr).error.reason).toContain("AGENT_BOARD_ROLE")
      noToken(missing)
    })

    test("runner accepts --json and reaches its own checks", async () => {
      const r = await runCliHere(["runner", "--roles", "owner", "--json"], { env, cwd: dir })
      expect(r.code).not.toBe(0)
      expect(r.stdout).toBe("")
      expect(JSON.parse(r.stderr).error.reason).toContain("no roles to serve")
    })

    test("init saves the lease and session limit; a lease outside 30-3600 seconds is refused", async () => {
      const cfg = tempDir("ab-lease")
      const ok = await runCliHere(["init", "--url", NOWHERE, "--token", TOKEN, "--lease", "120", "--session-limit", "30"], { env: cleanEnv({ XDG_CONFIG_HOME: cfg }), cwd: dir })
      expect(ok.code).toBe(0)
      const saved = Bun.TOML.parse(readFileSync(join(cfg, "agent-board", "config.toml"), "utf8")) as Record<string, unknown>
      expect([saved.lease, saved.sessionLimit]).toEqual([120, 30])
      const bad = await runCliHere(["init", "--url", NOWHERE, "--token", TOKEN, "--lease", "5", "--force"], { env: cleanEnv({ XDG_CONFIG_HOME: cfg }), cwd: dir })
      expect(bad.code).not.toBe(0)
      expect(bad.stderr).toContain("lease")
    })

    test("a settings file someone made readable by others is made private again", async () => {
      const path = join(dir, "cfg", "agent-board", "config.toml")
      const { chmodSync, statSync } = await import("node:fs")
      chmodSync(path, 0o644)
      await runCliHere(["inbox"], { env, cwd: dir })
      expect(statSync(path).mode & 0o777).toBe(0o600)
    })
  })

  describe("tokens stay out of error messages", () => {
    const escaped = 'short-"secret\nend'

    test("a settings file with a bad token or a wrong field type names the field and prints no token", async () => {
      const cfg = tempDir("ab-badtoken")
      const good = Bun.TOML.parse(readFileSync(join(dir, "cfg", "agent-board", "config.toml"), "utf8"))
      const path = join(cfg, "agent-board", "config.toml")
      await Bun.write(path, encodeToml({ ...good, token: escaped }))
      const r = await runCliHere(["inbox", "--json"], { env: cleanEnv({ XDG_CONFIG_HOME: cfg }), cwd: dir })
      expect(r.code).not.toBe(0)
      expect(r.stdout + r.stderr).not.toContain(JSON.stringify(escaped).slice(1, -1))
      await Bun.write(path, encodeToml({ ...good, machine: 123 }))
      const m = await runCliHere(["inbox", "--json"], { env: cleanEnv({ XDG_CONFIG_HOME: cfg }), cwd: dir })
      expect(m.code).not.toBe(0)
      expect(m.stderr).toContain("machine")
      expect(m.stdout + m.stderr).not.toContain(TOKEN)
    })

    test("an unreachable board's error carries no token", async () => {
      const r = await runCliHere(["inbox", "--json"], { env: session({ AGENT_BOARD_ROLE: "lead" }), cwd: dir })
      expect(r.code).not.toBe(0)
      noToken(r)
    })
  })
})

/**
 * `agent-board palette`: the commands the Rex plugin (packages/host-rex/rex/init.lua) turns into
 * command-palette actions, each with what the plugin asks for.
 */
describe("cli-palette", () => {
  const byPath = (commands: ReadonlyArray<PaletteCommand>, path: string) => commands.find((c) => c.path.join(" ") === path)

  test("every listed leaf command but the plugin's own plumbing, nested ones by their full path", () => {
    const commands = paletteCommands(agentBoard)
    const paths = commands.map((c) => c.path.join(" "))
    expect(paths).toContain("request")
    expect(paths).toContain("project new")
    expect(paths).toContain("board serve")
    expect(paths).not.toContain("project") // a group, not a command
    expect(paths).not.toContain("needs-you")
    expect(paths).not.toContain("palette")
    expect(paths).not.toContain("map") // the plugin's Open Map covers it
    expect(new Set(paths).size).toBe(paths.length)
  })

  test("arguments and flags carry what a prompt needs: required, choices, repeatable", () => {
    const commands = paletteCommands(agentBoard)
    const assign = byPath(commands, "assign")!
    expect(assign.args[0]).toMatchObject({ name: "role", type: "choice", required: true })
    expect(assign.args[0]!.choices).toContain("lead")
    expect(assign.args[1]).toMatchObject({ name: "brief", required: false })
    // Repeatable and may be left out: not required, though effect/cli's help marks it so.
    expect(assign.flags.find((f) => f.name === "after")).toMatchObject({ required: false, variadic: true })
    expect(byPath(commands, "init")!.flags.find((f) => f.name === "url")).toMatchObject({ required: true })
    expect(byPath(commands, "init")!.flags.find((f) => f.name === "force")).toMatchObject({ type: "boolean", required: false })
    expect(byPath(commands, "up")!.flags.find((f) => f.name === "host")!.choices).toEqual(["herdr", "rex"])
  })

  test("the command prints them as JSON and is left out of help", async () => {
    const dir = tempDir("ab-palette")
    const r = await runCli(["palette"], { env: cleanEnv(), cwd: dir })
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual(JSON.parse(JSON.stringify(paletteCommands(agentBoard))))
    const help = await runCli(["--help"], { env: cleanEnv(), cwd: dir })
    expect(help.stdout).not.toMatch(/^\s+palette\s/m)
  })
})

/**
 * The single-file build: `bun build --compile` (as `bun run build:cli` runs it) makes a binary
 * that carries its manual and role descriptions, so `--skill` works with no repo files nearby.
 */
describe("cli-build", () => {
  const ROOT = resolve(import.meta.dir, "..")

  test("the compiled agent-board prints the manual from an empty directory", async () => {
    const out = join(tempDir("ab-build"), "agent-board")
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }
    // The same command as build:cli, into a temp file.
    const command = pkg.scripts["build:cli"]!.replace("dist/agent-board", out)
    const build = Bun.spawnSync(["sh", "-c", command], { cwd: ROOT, env: cleanEnv(), stdout: "pipe", stderr: "pipe" })
    expect(build.exitCode, build.stderr.toString()).toBe(0)

    const run = Bun.spawnSync([out, "--skill"], { cwd: tempDir("ab-empty"), env: cleanEnv(), stdout: "pipe", stderr: "pipe" })
    expect(run.exitCode).toBe(0)
    const manual = readFileSync(join(ROOT, "packages/cli/manual.md"), "utf8")
    expect(run.stdout.toString().trimEnd()).toBe(manual.trimEnd())

    const role = Bun.spawnSync([out, "--version"], { cwd: tempDir("ab-empty"), env: cleanEnv(), stdout: "pipe" })
    expect(role.stdout.toString()).toContain("agent-board v")
  }, 120_000)

  test("install:cli installs a binary whose --version names the commit, and keeps the one it replaces", () => {
    const dir = tempDir("ab-install")
    const bin = join(dir, "bin", "agent-board")
    const env = { ...cleanEnv(), AGENT_BOARD_BIN: bin, XDG_STATE_HOME: join(dir, "state") }
    const install = () => Bun.spawnSync([process.execPath, "run", "install:cli"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" })

    const first = install()
    expect(first.exitCode, first.stderr.toString()).toBe(0)
    const sha = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: ROOT, stdout: "pipe" }).stdout.toString().trim()
    const version = Bun.spawnSync([bin, "--version"], { env: cleanEnv(), stdout: "pipe" }).stdout.toString()
    expect(version).toContain(`(${sha}`)
    expect(first.stdout.toString()).toContain(`installed ${bin}`)

    expect(install().exitCode).toBe(0)
    const previous = join(dir, "state", "agent-board", "backups", "agent-board.previous")
    expect(Bun.spawnSync([previous, "--version"], { env: cleanEnv(), stdout: "pipe" }).stdout.toString()).toContain(`(${sha}`)
  }, 180_000)
})

/**
 * A question waiting on the owner, in full (#12560): the map's [a] and the palette's q:<task> show
 * the whole question, who asks, its task and project, and the thread it came from, scrollable, and
 * answer it from there under a response id.
 */
describe("question-detail", () => {
  const plain = (lines: ReadonlyArray<string>) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""))

  const long = [
    "Two ways to ship the Postgres cutover, and I need you to pick one before the lead goes on:",
    "",
    "1. Cut over tonight: stop the runner, pg_dump the old board, restore into agent_board, start board serve on :8788. " +
    "Risk: a question asked during the ten minutes it is down waits until it is back, and the HQ map shows the read error meanwhile.",
    "2. Run both for a day: the old board stays the source of truth, a mirror copies every write, and we switch when the counts match. " +
    "Risk: more moving parts, and a mirror bug could post twice.",
    "",
    "My recommendation: 1, tonight, because the board is quiet after 22:00 and the backup is tested.",
    "Last line: THE-END-MARKER",
  ].join("\n")

  const ask: OwnerAsk = { task: "12481", project: "agent-board", question: long, at: new Date(0), asker: "lead" }
  const thread = [
    { id: "m1", from: "orchestrator", at: new Date(0), text: "assign: cut the board over to Postgres" },
    { id: "m2", from: "lead", at: new Date(1000), text: `❓ ${long}` },
  ]

  test("a long multi-line question renders fully in the detail view: every line, wrapped, with who asks, its task, project and thread", () => {
    const width = 60
    const body = plain(questionBody({ ask, thread }, { width, now: new Date(120_000) }))
    expect(body.slice(0, 2)).toEqual(["❓ #12481 📁 agent-board", "asked by the lead, via the orchestrator · 2m ago"])
    // Every word of the question is there, in order, on lines no wider than the screen; nothing is clipped.
    const words = (text: string) => text.split(/\s+/).filter((w) => w !== "")
    const shown = body.slice(3, body.findIndex((l, i) => i > 3 && l.startsWith("─")))
    expect(words(shown.join(" "))).toEqual(words(long))
    expect(shown).toContain("Last line: THE-END-MARKER")
    expect(shown.filter((l) => l === "")).toHaveLength(2)
    for (const l of body) expect(l.length).toBeLessThanOrEqual(width)
    expect(body.some((l) => l.includes("…"))).toBe(false)
    // Then the thread it came from: each message with who wrote it and its id.
    expect(body).toContain("thread #12481 · agent-board thread 12481")
    expect(body.some((l) => l.startsWith("orchestrator · ") && l.endsWith("· #m1"))).toBe(true)
    expect(body).toContain("  assign: cut the board over to Postgres")

    // A screen shorter than the detail scrolls: page by page, the whole body is seen, and the footer stays.
    const height = 12
    const top = renderQuestion({ ask, thread }, { width, height, now: new Date(120_000), scroll: 0 })
    expect(top.maxScroll).toBeGreaterThan(0)
    for (let scroll = 0; scroll <= top.maxScroll; scroll++) {
      const lines = plain(renderQuestion({ ask, thread }, { width, height, now: new Date(120_000), scroll }).lines)
      expect(lines.length).toBeLessThan(height)
      expect(lines.at(-1)).toBe("↑↓ scroll · pgup/pgdn page · a answer · esc back")
      expect(lines.at(-2)).toContain(`lines ${scroll + 1}-`)
      const room = lines.length - 2
      expect(lines.slice(0, room)).toEqual(body.slice(scroll, scroll + room))
      if (scroll === top.maxScroll) expect(scroll + room).toBe(body.length)
    }
    // Scrolling past the end clamps to the last screen.
    const end = renderQuestion({ ask, thread }, { width, height, now: new Date(0), scroll: 10_000 })
    expect(end.scroll).toBe(end.maxScroll)
  })

  test("wrap keeps the text's own line breaks and breaks a word longer than a line inside it", () => {
    expect(wrap("ab cd ef\n\nxyz", 5)).toEqual(["ab cd", "ef", "", "xyz"])
    expect(wrap("0123456789", 4)).toEqual(["0123", "4567", "89"])
  })

  test("the palette's pick of a question opens its detail: the row opens `question <task>`, and the plugin runs that in a new tab", async () => {
    const row = pickRow({ _tag: "Question", ask }, new Date(0))
    expect(row.id).toBe("q:12481")
    expect(row.open).toEqual(["question", "12481"])

    // The Rex plugin itself, under a stand-in `rex`: picking q:12481 opens a tab running `agent-board question 12481`.
    const luajit = Bun.which("luajit") ?? Bun.which("lua")
    if (luajit === null) return
    const plugin = join(import.meta.dir, "..", "packages", "host-rex", "rex", "init.lua")
    const script = `
    local opened
    local actions = {}
    rex = {
      exec = function(argv) return { ok = true, stdout = "rows" } end,
      json = { decode = function() return { { id = "q:12481", title = "❓ #12481", open = { "question", "12481" } }, { id = "map", title = "map" } } end },
      ui = { pick = function() return "q:12481" end, input = function() error("no input prompt: the detail answers") end },
      layout = { block = function(spec) return spec end },
      session = { new_window = function(spec) opened = spec; return {} end },
      action = function(a) actions[a.name] = a end,
      log = function() end,
    }
    dofile(${JSON.stringify(plugin)}).setup({ bin = { "/bin/agent-board" }, commands = false })
    actions.agent_board_needs_you.run()
    print(opened.window_label)
    print(table.concat(opened.layout.options.command, " "))
  `
    const out = Bun.spawnSync([luajit, "-e", script])
    expect(out.stderr.toString()).toBe("")
    expect(out.stdout.toString().trim().split("\n")).toEqual(["❓ #12481", "/bin/agent-board question 12481"])
  })

  test("answering from the detail posts once, under the response id it showed", async () => {
    const tb = await startBoard(["a"])
    try {
      function runAs<A, E, R>(role: "owner" | "orchestrator" | "lead", effect: Effect.Effect<A, E, R>, task?: string): Promise<A> {
        const layer = tb.as(role, { ...(role === "lead" ? { project: "a" } : {}), ...(task ? { task: task as never } : {}) })
        return Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, E>)
      }
      const root = await tb.request("owner request")
      await runAs("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
      await runAs("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: "w", projects: ["a"] })), root.id)
      const lead = await runAs("orchestrator", Talk.use((t) => t.assign({ to: "lead", project: "a", brief: "lead task" })), root.id)
      await runAs("orchestrator", Talk.use((t) => t.wait()), root.id)
      await runAs("lead", Claims.use((c) => c.next(["lead"], { projects: ["a"] })))
      const q = await runAs("lead", Talk.use((t) => t.ask("staging or prod?\nstaging is safer;\nprod is what the owner asked for.")), lead.id)
      await runAs("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
      await runAs("orchestrator", Talk.use((t) => t.ask("staging or prod, for a?\nstaging is safer;\nprod is what you asked for.")), q.id)

      // The owner picks it: the detail shows it in full, asked by the lead, with its thread.
      const [picked] = toOwnerAsks(await runAs("owner", Read.use((r) => r.questions())))
      expect(picked!.task).toBe(q.id)
      expect(picked!.asker).toBe("lead")
      const detail = toDetail(picked!, await runAs("owner", Read.use((r) => r.thread(q.id))))
      const body = plain(questionBody(detail, { width: 80, now: new Date() }))
      expect(body.slice(3, 6)).toEqual(["staging or prod, for a?", "staging is safer;", "prod is what you asked for."])
      expect(body.some((l) => l.includes("staging or prod?"))).toBe(true)

      // a opens the answer line under a response id, the footer shows it, enter sends the typed text under it.
      const unsent = new Map<string, Answering>()
      let view: QuestionView = { task: q.id, scroll: 0 }
      view = viewKey(view, { name: "a", text: "a", pasting: false }, 10, unsent).view!
      const response = view.answering!.response
      expect(response).toMatch(/^r-/)
      expect(plain(renderQuestion(detail, { width: 80, height: 30, now: new Date(), scroll: 0, answering: view.answering! }).lines))
        .toContain(`response ${response} · enter send · esc cancel`)
      for (const ch of "staging") view = viewKey(view, { name: ch, text: ch, pasting: false }, 10, unsent).view!
      // esc keeps it unsent; a brings back the same id and text.
      view = viewKey(view, { name: "escape", text: "\x1b", pasting: false }, 10, unsent).view!
      expect(view.answering).toBeUndefined()
      view = viewKey(view, { name: "a", text: "a", pasting: false }, 10, unsent).view!
      expect(view.answering).toEqual({ task: q.id, response, text: "staging" })
      view = viewKey(view, { name: "", text: ", then prod", pasting: true }, 10, unsent).view!
      const step = viewKey(view, { name: "return", text: "\r", pasting: false }, 10, unsent)
      expect(step.send).toEqual({ task: q.id, response, text: "staging, then prod" })

      // Sent as `agent-board answer <task> <text> --response <id>` sends it: twice (a retry), it posts once.
      const send = step.send!
      for (let i = 0; i < 2; i++) await runAs("owner", Talk.use((t) => t.answer(send.task, send.text, send.response)))
      const main = await tb.run(Board.use((b) => b.thread(MessageId.make(root.thread))).pipe(Effect.provide(tb.boardAs("owner"))))
      const replies = main.replies.filter((m) => m.labels["ab.response"] === response)
      expect(replies.map((m) => m.text)).toEqual(["staging, then prod"])
      // q or esc closes the detail.
      expect(viewKey({ task: q.id, scroll: 0 }, { name: "q", text: "q", pasting: false }, 10, unsent).view).toBeUndefined()
    } finally {
      tb.close()
    }
  })
})

/**
 * What the owner sees as "needs you": an owner-bound question on a real board reaches the palette's
 * rows, and a failed board read shows as an error, in the map and the palette, never as "nothing
 * needs you".
 */
describe("needs-you", () => {
  const plain = (lines: ReadonlyArray<string>) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "")
  const empty: Snapshot = { hqContributors: [], projects: [] }

  test("an owner-bound question from a lead's ask appears in needs-you's rows", async () => {
    const tb = await startBoard(["a"])
    try {
      function runAs<A, E, R>(role: "owner" | "orchestrator" | "lead", effect: Effect.Effect<A, E, R>, task?: string): Promise<A> {
        const layer = tb.as(role, { ...(role === "lead" ? { project: "a" } : {}), ...(task ? { task: task as never } : {}) })
        return Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, E>)
      }
      const root = await tb.request("owner request")
      await runAs("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
      await runAs("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: "w", projects: ["a"] })), root.id)
      const lead = await runAs("orchestrator", Talk.use((t) => t.assign({ to: "lead", project: "a", brief: "lead task" })), root.id)
      await runAs("orchestrator", Talk.use((t) => t.wait()), root.id)
      await runAs("lead", Claims.use((c) => c.next(["lead"], { projects: ["a"] })))
      const q = await runAs("lead", Talk.use((t) => t.ask("staging or prod?")), lead.id)
      const held = await runAs("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
      expect(Option.getOrThrow(held).task.id).toBe(q.id)
      await runAs("orchestrator", Talk.use((t) => t.ask("staging or prod, for a?")), q.id)

      const asks = toOwnerAsks(await runAs("owner", Read.use((r) => r.questions())))
      const rows = needsYouRows({ ...empty, ...afterRead(Result.succeed(asks), []) }, new Date())
      expect(rows.map((r) => r.id)).toEqual([`q:${q.id}`, "map"])
      expect(rows[0]!.title).toContain(`#${q.id} 📁 a`)
      expect(rows[0]!.subtitle).toBe("staging or prod, for a?")
      expect(rows.at(-1)!.title).toBe("Open the HQ map")
    } finally {
      tb.close()
    }
  })

  test("a board read error renders as an error line in the map, never 'nothing needs you'", () => {
    const read = afterRead(Result.fail("connect ECONNREFUSED 127.0.0.1:8788"), [])
    const text = plain(render({ ...empty, ...read }, { width: 100, frame: 0, now: new Date(0) }))
    expect(text).toContain("⚠ the board could not be read: connect ECONNREFUSED 127.0.0.1:8788")
    expect(text).not.toContain("nothing needs you")
    // With nothing wrong, it does say so.
    expect(plain(render(empty, { width: 100, frame: 0, now: new Date(0) }))).toContain("📥 nothing needs you")
  })

  test("a failed read keeps the last questions it had, with the error over them", () => {
    const last = [{ task: "412", project: "a", question: "staging or prod?", at: new Date(0) }]
    const read = afterRead(Result.fail("timed out"), last)
    expect(read).toEqual({ questions: last, questionsError: "timed out" })
    const text = plain(render({ ...empty, ...read }, { width: 100, frame: 0, now: new Date(60_000) }))
    expect(text.indexOf("⚠ the board could not be read: timed out")).toBeLessThan(text.indexOf("📥 needs you (1)"))
    expect(text).toContain("#412 📁 a")
  })

  test("needs-you's rows: a read error is the first row, and the map row never says nothing needs you", () => {
    const rows = needsYouRows({ ...empty, ...afterRead(Result.fail("401 unauthorized"), []) }, new Date(0))
    expect(rows).toEqual([
      { id: "error", title: "⚠ The board could not be read: questions for you may be missing", subtitle: "401 unauthorized" },
      { id: "map", title: "Open the HQ map", icon: "terminal" },
    ])
    expect(needsYouRows(empty, new Date(0))).toEqual([{ id: "map", title: "Nothing needs you · open the HQ map", icon: "terminal" }])
  })

  test("reasonOf: a board error's reason, else the message, on one line", () => {
    expect(reasonOf({ reason: "board unreachable\nmore" })).toBe("board unreachable")
    expect(reasonOf(new Error("boom"))).toBe("boom")
  })
})

/**
 * The runner's watch over HQ (packages/cli/src/hqWatch.ts), on a fake file system and clock: a new
 * owner question nudges the map (and opens one when none runs); a CLI install (the binary's stamp
 * changes) restarts the map still running the old binary, once, and the runner says it is stale.
 */
describe("hq-watch", () => {
  const BIN = "/usr/local/bin/agent-board"

  /** A fake world: one binary on a fake disk, a clock, a board's questions, a map; every action logged. */
  const world = () => {
    const w = {
      disk: new Map<string, FileStat>([[BIN, { ino: 1, size: 100, mtimeMs: 1_000 }]]),
      clock: 0,
      questions: Result.succeed<ReadonlyArray<string>, string>([]) as Result.Result<ReadonlyArray<string>, string>,
      map: undefined as MapRecord | undefined,
      mapRunning: true,
      /** HQ's live ab-map block, as Rex shows it. */
      hqMap: undefined as string | undefined,
      /** HQ's Rex session, and the one `up` recorded in the runner's state dir (HQ is the runner's own). */
      hqSession: "hq:1" as string | undefined,
      ownHq: (() => "hq:1") as () => string | undefined,
      actions: [] as Array<string>,
      logs: [] as Array<string>,
    }
    const deps: WatchDeps = {
      binary: BIN,
      stat: (p) => w.disk.get(p),
      now: () => w.clock,
      questions: Effect.sync(() => w.questions),
      mapRecord: () => w.map,
      mapAlive: () => Effect.sync(() => w.mapRunning),
      restartMap: (r) =>
        Effect.sync(() => {
          w.actions.push(r.pid === 0 ? `restart ${r.block}` : `restart ${r.pid}`)
        }),
      hq: Effect.sync(() => (w.hqSession === undefined ? undefined : { session: w.hqSession, map: w.hqMap })),
      ownHq: () => w.ownHq(),
      unrecorded: (block) => ({ pid: 0, block, cwd: "/home", argv: [BIN, "map"] }),
      openMap: Effect.sync(() => {
        w.actions.push("open")
      }),
      nudge: (ids) => w.actions.push(`nudge ${ids.join(",")}`),
      log: (level, m) => Effect.sync(() => void w.logs.push(`${level}: ${m}`)),
    }
    /** A map started now, on the binary as it is on disk. */
    const startMap = (pid: number) => {
      w.map = { pid, block: "block:m", cwd: "/", argv: [BIN, "map"], binary: BIN, stamp: stampOf(w.disk.get(BIN))! }
      w.mapRunning = true
    }
    /** `bun run build:cli` over the installed binary: a new file. */
    const install = () => {
      const old = w.disk.get(BIN)!
      w.disk.set(BIN, { ino: old.ino + 1, size: old.size + 7, mtimeMs: w.clock + 5_000 })
    }
    let state: WatchState = initialState(deps)
    const step = async () => {
      state = await Effect.runPromise(tick(deps, state))
      return state
    }
    return { w, deps, startMap, install, step }
  }

  describe("the stale-binary detector", () => {
    test("a map is stale once the binary on disk changes, and not before", () => {
      const { w, startMap, install } = world()
      startMap(10)
      const current = () => stampOf(w.disk.get(BIN))
      expect(staleMap(w.map!, current())).toBe(false)
      install()
      expect(staleMap(w.map!, current())).toBe(true)
      // From source (no stamp recorded) or no binary to read: never stale.
      expect(staleMap({ ...w.map!, stamp: undefined } as MapRecord, current())).toBe(false)
      expect(staleMap(w.map!, undefined)).toBe(false)
    })

    test("after an install the watch restarts the stale map once, and warns once that the runner is stale too", async () => {
      const { w, startMap, install, step } = world()
      startMap(10)
      await step()
      expect(w.actions).toEqual([])
      w.clock += 2_000
      install()
      await step()
      expect(w.actions).toEqual(["restart 10"])
      expect(w.logs.filter((l) => l.startsWith("warn:"))).toEqual([
        `warn: agent-board changed on disk (${BIN}) since this runner started: it runs the old code until it is restarted`,
      ])
      // The new map has not written its record yet: no second restart before retryMs.
      w.clock += 2_000
      await step()
      expect(w.actions).toEqual(["restart 10"])
      // The new map starts on the new binary: nothing more to do, even after retryMs.
      startMap(11)
      w.clock += retryMs
      await step()
      expect(w.actions).toEqual(["restart 10"])
      expect(w.logs.filter((l) => l.startsWith("warn:"))).toHaveLength(1)
    })

    test("a map that never came back is restarted again after retryMs", async () => {
      const { w, startMap, install, step } = world()
      startMap(10)
      install()
      await step()
      w.clock += retryMs
      await step()
      expect(w.actions).toEqual(["restart 10", "restart 10"])
    })

    test("a map running another agent-board path is compared with that path: restarted once after its install, never forever (#12574 probe)", async () => {
      const { w, deps, step } = world()
      // The runner is /runner/agent-board; the map runs /other/agent-board. Nothing is installed.
      const OTHER = "/other/agent-board"
      w.disk.set(OTHER, { ino: 50, size: 300, mtimeMs: 7_000 })
      const runner = { ...deps, binary: "/runner/agent-board" }
      w.disk.set("/runner/agent-board", { ino: 9, size: 90, mtimeMs: 900 })
      w.map = { pid: 10, block: "block:m", cwd: "/", argv: [OTHER, "map"], binary: OTHER, stamp: stampOf(w.disk.get(OTHER))! }
      let state = initialState(runner)
      for (let i = 0; i < 4; i++) {
        state = await Effect.runPromise(tick(runner, state))
        w.clock += retryMs + 1_000
      }
      expect(w.actions).toEqual([])
      // An install over the map's own binary restarts it once; the new map records the new stamp.
      const old = w.disk.get(OTHER)!
      w.disk.set(OTHER, { ...old, ino: old.ino + 1 })
      state = await Effect.runPromise(tick(runner, state))
      expect(w.actions).toEqual(["restart 10"])
      w.map = { ...w.map, pid: 11, stamp: stampOf(w.disk.get(OTHER))! }
      for (let i = 0; i < 4; i++) {
        w.clock += retryMs + 1_000
        state = await Effect.runPromise(tick(runner, state))
      }
      expect(w.actions).toEqual(["restart 10"])
    })

    test("a map that is not running is not restarted, and a map from source is never stale", async () => {
      const { w, startMap, install, step } = world()
      startMap(10)
      w.mapRunning = false
      install()
      await step()
      startMap(12)
      w.map = { ...w.map!, stamp: undefined } as MapRecord
      install()
      w.clock += retryMs
      await step()
      expect(w.actions).toEqual([])
    })
  })

  describe("HQ's map from before records (the 2026-12-08 map that hid #12481)", () => {
    test("HQ's map with no record is restarted once it has gone graceMs without one", async () => {
      const { w, step } = world()
      w.hqMap = "block:old"
      await step()
      w.clock += graceMs - 2_000
      await step()
      expect(w.actions).toEqual([])
      w.clock += 2_000
      await step()
      expect(w.actions).toEqual(["restart block:old"])
      expect(w.logs).toContain("info: restarted the HQ map (block:old): it wrote no record, so it runs an agent-board from before this one")
    })

    test("a map that writes its record within the grace is left alone", async () => {
      const { w, startMap, step } = world()
      w.hqMap = "block:m"
      await step()
      w.clock += 2_000
      startMap(10)
      await step()
      w.clock += graceMs
      await step()
      expect(w.actions).toEqual([])
    })

    test("a runner with another XDG_STATE_HOME leaves HQ's map alone: no restart, no second map, said once", async () => {
      // `up` recorded HQ in its state dir; a demo runner has its own.
      const live = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "hq-live-")) }
      const demo = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "hq-demo-")) }
      writeHqRecord({ session: "hq:1" }, live)
      expect(readHqSession(live)).toBe("hq:1")
      expect(readHqSession(demo)).toBeUndefined()

      const { w, step } = world()
      w.ownHq = () => readHqSession(demo)
      w.hqMap = "block:live-map"
      for (let i = 0; i < 4; i++) {
        await step()
        w.clock += graceMs + retryMs
      }
      w.questions = Result.succeed(["412"])
      await step()
      expect(w.actions).toEqual(["nudge 412"])
      // No map in HQ at all: it opens none there either.
      w.hqMap = undefined
      w.questions = Result.succeed(["412", "415"])
      await step()
      expect(w.actions).toEqual(["nudge 412", "nudge 412,415"])
      expect(w.logs.filter((l) => l.includes("not this runner's"))).toEqual([
        "info: HQ is not this runner's (agent-board up did not record it in this state dir): leaving its map alone",
      ])

      // HQ's own runner (the state dir up recorded it in) does restart it.
      const own = world()
      own.w.ownHq = () => readHqSession(live)
      own.w.hqMap = "block:live-map"
      await own.step()
      own.w.clock += graceMs
      await own.step()
      expect(own.w.actions).toEqual(["restart block:live-map"])
    })

    test("an HQ that up recorded is no longer the one Rex shows (HQ reopened): left alone", async () => {
      const { w, step } = world()
      w.ownHq = () => "hq:old"
      w.hqMap = "block:m"
      await step()
      w.clock += graceMs + retryMs
      await step()
      expect(w.actions).toEqual([])
    })

    test("a new question with HQ's map running (no record yet) opens no second map", async () => {
      const { w, step } = world()
      w.hqMap = "block:m"
      w.questions = Result.succeed(["412"])
      await step()
      expect(w.actions).toEqual(["nudge 412"])
    })
  })

  describe("new owner questions", () => {
    test("a new question nudges the map with every question waiting; one already seen does not", async () => {
      const { w, startMap, step } = world()
      startMap(10)
      w.questions = Result.succeed(["412"])
      await step()
      expect(w.actions).toEqual(["nudge 412"])
      await step()
      w.questions = Result.succeed(["412", "415"])
      await step()
      expect(w.actions).toEqual(["nudge 412", "nudge 412,415"])
      expect(w.logs).toContain("info: new question for the owner: #415")
    })

    test("with no map running, a new question opens one", async () => {
      const { w, step } = world()
      w.questions = Result.succeed(["412"])
      await step()
      expect(w.actions).toEqual(["nudge 412", "open"])
    })

    test("a board read error is logged once, and is not taken for 'no questions'", async () => {
      const { w, startMap, step } = world()
      startMap(10)
      w.questions = Result.succeed(["412"])
      await step()
      w.questions = Result.fail("connect ECONNREFUSED")
      await step()
      await step()
      expect(w.logs.filter((l) => l.includes("ECONNREFUSED"))).toEqual(["warn: could not read the owner's questions: connect ECONNREFUSED"])
      // Back again with the same question: it was never forgotten, so no new nudge.
      w.questions = Result.succeed(["412"])
      await step()
      expect(w.actions).toEqual(["nudge 412"])
      expect(w.logs).toContain("info: the owner's questions can be read again")
    })
  })

  describe("the files HQ shares", () => {
    test("the map's record and the nudge, under XDG_STATE_HOME", () => {
      const env = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "hq-watch-")) }
      expect(readMapRecord(env)).toBeUndefined()
      const record: MapRecord = { pid: 42, block: "block:m", cwd: "/tmp", argv: [BIN, "map"], binary: BIN, stamp: "1:2:3" }
      writeMapRecord(record, env)
      expect(readMapRecord(env)).toEqual(record)
      expect(nudgeStamp(env)).toBeUndefined()
      nudgeMap(["412"], env)
      const first = nudgeStamp(env)
      expect(first).toBeDefined()
      nudgeMap(["412", "415"], env)
      expect(nudgeStamp(env)).not.toBe(first)
    })

    test("a Rex restart opens the new map below the old block, under its label and with its config and state, then closes the old one", async () => {
      const calls: Array<ReadonlyArray<string>> = []
      let inspect = JSON.stringify({ block: { label: "demo-map" } })
      const run = (argv: ReadonlyArray<string>) =>
        Effect.sync(() => (calls.push(argv), { exitCode: 0, stdout: argv[2] === "inspect" ? inspect : "{}", stderr: "" }))
      await Effect.runPromise(rexRestartMap(run, "ab-map")({ pid: 1, block: "block:m", cwd: "/home", argv: [BIN, "map"] }))
      expect(calls).toEqual([
        ["rex", "block", "inspect", "-s", "block:m", "block:m", "--json"],
        ["rex", "run", "-s", "block:m", "-b", "block:m", "--split", "below", "--ratio", "50", "--label", "demo-map", "--focus=false", "-c", "/home", "--json", "--", BIN, "map"],
        ["rex", "block", "close", "-s", "block:m", "block:m"],
      ])
      // The map's config and state go with it to the new map.
      calls.length = 0
      await Effect.runPromise(rexRestartMap(run, "ab-map")({ pid: 1, block: "block:m", cwd: "/", argv: [BIN, "map"], env: { XDG_CONFIG_HOME: "/c", XDG_STATE_HOME: "/s" } }))
      expect(calls[1]!.slice(-5)).toEqual(["/usr/bin/env", "XDG_CONFIG_HOME=/c", "XDG_STATE_HOME=/s", BIN, "map"])
      expect(mapEnv({ XDG_CONFIG_HOME: "/c", HOME: "/h", AGENT_BOARD_HOST: "rex", XDG_STATE_HOME: "" })).toEqual({ XDG_CONFIG_HOME: "/c", AGENT_BOARD_HOST: "rex" })
      // Rex cannot say: HQ's map label.
      calls.length = 0
      inspect = "not json"
      await Effect.runPromise(rexRestartMap(run, "ab-map")({ pid: 1, block: "block:m", cwd: "/home", argv: [BIN, "map"] }))
      expect(calls[1]).toContain("ab-map")
      const failed = await Effect.runPromise(Effect.result(rexRestartMap(run, "ab-map")({ pid: 1, cwd: "/", argv: [] })))
      expect(Result.isFailure(failed)).toBe(true)
    })
  })
})
