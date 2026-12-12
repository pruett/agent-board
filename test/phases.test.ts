/**
 * Phases (docs/design/phases.md): the config folder's [pipeline], [phases.<name>] and [intents]
 * in config.toml with the phase files under phases/, [agents] and [routes] in config.toml, and a
 * phase's prompt as the whole head of a session's prompt.
 */
import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DateTime, Effect, type FileSystem, Layer, Option, type Path, Result } from "effect"
import {
  ClosingTask,
  intentKinds,
  meaningsOf,
  MessageId,
  parseProposalLine,
  ProjectReport,
  proposalLine,
  RowReport,
  Task,
  TaskId,
  Thread,
  ThreadMessage,
} from "@agent-board/protocol"
import { agentPhasePrompt, type AgentsFile, buildPhasePrompt, type PhaseSet, routesText, skillsText } from "@agent-board/runner"
import { captureLogs } from "./support/runner/fakes.ts"
import { loadAgents } from "../packages/cli/src/agentsConfig.ts"
import { loadPhases } from "../packages/cli/src/phases.ts"
import { request as jevRequest } from "../packages/cli/src/jev.ts"
import { platformLayer } from "../packages/cli/src/settings.ts"
import { parseToml } from "../packages/cli/src/toml.ts"
import { cleanEnv, runCli, tempDir } from "./support/cli-board.ts"
import { seedConfig, templateConfig, templateMeanings } from "./support/config-folder.ts"

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  Effect.runPromise(effect.pipe(Effect.provide(platformLayer)))

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures/phases", name), "utf8")

/** Text with every run of whitespace as one space: the fixtures wrap some lines differently. */
const flat = (text: string) => text.replace(/\s+/g, " ").trim()

/** The placeholders left in a text. */
const placeholders = (text: string) => [...text.matchAll(/\{\{([a-z_]+)\}\}/g)].map((m) => m[1])

/** A file in a config folder, written before the folder is seeded (so it is the folder's own). */
const put = (dir: string, file: string, text: string) => {
  mkdirSync(join(dir, file, ".."), { recursive: true })
  writeFileSync(join(dir, file), text)
}

/** The phases of the config folder under `home` (its XDG_CONFIG_HOME). */
const phasesOf = (home: string, layers: Layer.Layer<FileSystem.FileSystem | Path.Path> = platformLayer) => {
  const path = join(home, "agent-board", "config.toml")
  const raw = Result.getOrThrow(parseToml(readFileSync(path, "utf8")))
  return Effect.runPromise(loadPhases(raw, path).pipe(Effect.provide(layers)))
}

/** A config folder with `own` keys in config.toml, the template's for the rest; its phases. */
const folder = (name: string, own = "", files: Record<string, string> = {}) => {
  const home = tempDir(name)
  for (const [file, text] of Object.entries(files)) put(join(home, "agent-board"), file, text)
  seedConfig(home, own)
  return { home, dir: join(home, "agent-board") }
}

const shipped = () => phasesOf(folder("ab-phases-template").home)

describe("phases", () => {
  describe("the template", () => {
    test("five phases in the pipeline's order, each [phases.<name>] with takes, output and time_box", async () => {
      const set = await shipped()
      expect(set.order).toEqual(["plan", "build", "verify", "review", "learn"])
      expect(Object.keys(set.phases).sort()).toEqual([...set.order].sort())
      for (const name of set.order) {
        const phase = set.phases[name]!
        expect(Object.keys(phase.config).sort()).toEqual(["name", "output", "takes", "time_box"])
        expect(phase.config.name).toBe(name)
        expect(phase.prompt.length).toBeGreaterThan(0)
      }
      expect(set.phases.build!.config.time_box).toBe("45m")
      expect(Object.keys(set.phases.plan!.files)).toEqual(["prd"])
      expect(set.phases.plan!.files.prd).toContain("Tasks*         One row per build task: id | slice | what | files | after | agent | base | verify.")
      expect(Object.keys(set.phases.review!.files)).toEqual(["project"])
    })

    test("no [phases.<name>] names an agent", () => {
      for (const table of Object.values(templateConfig.phases as Record<string, object>)) {
        expect(Object.keys(table)).not.toContain("agent")
      }
    })

    test("[intents] holds the six intents with meaning, goes_to and do", async () => {
      const set = await shipped()
      expect(Object.keys(set.intents)).toEqual([...intentKinds])
      for (const k of intentKinds) {
        expect(Object.keys(set.intents[k]).sort()).toEqual(["do", "goes_to", "meaning"])
        expect(meaningsOf(set.intents)[k]).toBe(templateMeanings[k])
      }
      expect(set.intents).toEqual(templateConfig.intents as PhaseSet["intents"])
    })

    test("[agents] and [routes] are in config.toml", async () => {
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: folder("ab-phases-cfg").home } }))
      expect(loaded.file.agents?.claude).toEqual({ reach: "local", harness: "claude", skills: "cli", about: "Claude, this machine" })
      expect(loaded.file.agents?.codex).toMatchObject({ reach: "local", harness: "codex" })
      expect(loaded.file.agents?.["devin-cloud"]).toMatchObject({ reach: "push", skills: "mcp" })
      expect(loaded.file.routes).toEqual({ build: { web: "devin-cloud", backend: "claude" }, verify: "claude", review: "codex" })
      expect(loaded.phases?.order).toEqual(["plan", "build", "verify", "review", "learn"])
    })
  })

  describe("the machine's folder is what loads", () => {
    test("phases/<name>/ files and [phases.<name>] tables; [pipeline] and [intents]; a new phase", async () => {
      const { home } = folder(
        "ab-phases-own",
        [
          "[pipeline]",
          'order = ["plan", "build", "watch"]',
          "",
          "[phases.build]",
          'time_box = "60m"',
          "",
          "[phases.watch]",
          'takes = "a deploy"',
          'output = "alerts"',
          'time_box = "10m"',
          "",
          "[intents.rule]",
          'do = "MY RULE STEP"',
          "",
        ].join("\n"),
        { "phases/build/prompt.md": "MY BUILD {{task_row}}", "phases/plan/prd.md": "MY PRD TEMPLATE", "phases/watch/prompt.md": "WATCH" },
      )
      const set = await phasesOf(home)
      const intents = templateConfig.intents as PhaseSet["intents"]

      expect(set.phases.build!.prompt).toBe("MY BUILD {{task_row}}")
      expect(set.phases.build!.config).toMatchObject({ name: "build", time_box: "60m", takes: "one row of the approved PRD's Tasks" })
      expect(set.phases.plan!.files.prd).toBe("MY PRD TEMPLATE")
      expect(set.phases.plan!.prompt).toContain("You are at the plan phase")
      expect(set.phases.watch!.config.takes).toBe("a deploy")
      expect(set.order).toEqual(["plan", "build", "watch"])
      expect(set.intents.rule).toEqual({ ...intents.rule, do: "MY RULE STEP" })
      expect(set.intents.work).toEqual(intents.work)
    })

    test("a bad phase is kept as broken, naming its table or file and the fix; only that phase's prompt fails", async () => {
      const { home, dir } = folder(
        "ab-phases-bad",
        ["[phases.build]", 'time_box = "soon"', "", "[phases.watch]", 'takes = "a"', 'output = "b"', 'time_box = "1m"', ""].join("\n"),
      )
      const set = await phasesOf(home)
      expect(set.broken?.build).toContain("[phases.build]")
      expect(set.broken?.build).toContain("time_box")
      expect(set.broken?.watch).toContain(`no ${join(dir, "phases", "watch", "prompt.md")}; run agent-board config init --update`)
      expect(set.phases.plan).toBeDefined()
      const failed = buildPhasePrompt({ phases: set, phase: "build", file: {} })
      expect(Result.isFailure(failed) && failed.failure.reason).toContain("time_box")
      expect(Result.isSuccess(buildPhasePrompt({ phases: set, phase: "plan", file: {} }))).toBe(true)

      const order = folder("ab-phases-order", '[pipeline]\norder = ["plan", "nope"]\n')
      expect((await phasesOf(order.home)).broken?.nope).toContain("has no [phases.nope]; run agent-board config init --update")
    })

    test("a folder under phases/ with no [phases.<name>] is skipped, with a warning naming it", async () => {
      const { home, dir } = folder("ab-phases-stray", "", { "phases/drafts/notes.md": "ideas" })
      const logs = captureLogs()
      const set = await phasesOf(home, Layer.mergeAll(platformLayer, logs.layer))
      expect(Object.keys(set.phases)).not.toContain("drafts")
      expect(set.broken).toEqual({})
      expect(logs.lines.some((l) => JSON.stringify(l).includes(join(dir, "phases", "drafts")))).toBe(true)
    })

    test("a [phases.<name>] with an agent key is refused: phases never name their agent", async () => {
      const set = await phasesOf(folder("ab-phases-agent", '[phases.build]\nagent = "claude"\n').home)
      expect(set.broken?.build).toContain("a phase never names its agent ([routes] picks it)")
    })

    test("role sessions with no phase never fail on the phases; one that uses a broken phase does, with why", async () => {
      const home = tempDir("ab-phases-roles")
      const dir = join(home, "agent-board")
      mkdirSync(join(dir, "phases", "drafts"), { recursive: true })
      seedConfig(
        home,
        ['url = "http://127.0.0.1:1"', `token = "${"t".repeat(40)}"`, 'machine = "mac-1"', 'serve = ["implementer"]', "maxSessions = 1", `defaultRoot = "${home}"`, "",
          "[phases.build]", 'time_box = "soon"', "", "[roles.lead]", 'phase = "build"', "", "[roles.reviewer]", 'phase = "nope"', ""].join("\n"),
      )
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: home } }))
      expect(Result.isFailure(agentPhasePrompt(loaded, { phase: "nope" }))).toBe(true)
      const show = (name: string) => runCli(["prompt", "show", name], { env: cleanEnv({ XDG_CONFIG_HOME: home }), cwd: home })
      const implementer = await show("implementer")
      expect(implementer.stderr).toBe("")
      expect(implementer.stdout).toContain(`skipped ${join(dir, "phases", "drafts")}: no [phases.drafts]`)
      expect(implementer.code).toBe(0)
      expect(implementer.stdout).toContain("You are the implementer")
      const lead = await show("lead")
      expect(lead.code).not.toBe(0)
      expect(lead.stderr).toContain("time_box")
      const reviewer = await show("reviewer")
      expect(reviewer.code).not.toBe(0)
      expect(reviewer.stderr).toContain("no phase nope")
      const build = await show("build")
      expect(build.code).not.toBe(0)
      expect(build.stderr).toContain("[phases.build]")
    })

    test("config.toml's [agents] and [routes] are the file's; phase files live beside it", async () => {
      const { home } = folder(
        "ab-phases-home",
        ['[agents.grok-cloud]', 'reach = "pull"', 'skills = "mcp"', '', '[routes]', 'review = "grok-cloud"', 'build.web = "claude"', '',
          '[roles.lead]', 'phase = "plan"', ''].join("\n"),
        { "phases/plan/prompt.md": "MINE" },
      )
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: home } }))
      expect(Object.keys(loaded.file.agents ?? {}).sort()).toEqual(["claude", "codex", "devin-cloud", "grok-cloud"])
      expect(loaded.file.routes).toEqual({ build: { web: "claude", backend: "claude" }, verify: "claude", review: "grok-cloud" })
      expect(loaded.file.roles?.lead?.phase).toBe("plan")
      expect(loaded.phases?.phases.plan!.prompt).toBe("MINE")
    })

  })

  describe("the phase prompt", () => {
    const at = DateTime.makeUnsafe("2026-12-10T09:00:00Z")
    const task = (kind: "request" | "assign", brief: string, project?: string) =>
      new Task({
        id: TaskId.make("501"),
        channel: project === undefined ? "main" : `p/${project}/work`,
        for: kind === "request" ? "orchestrator" : "implementer",
        from: kind === "request" ? "owner" : "lead",
        kind,
        project: Option.fromNullishOr(project),
        parent: Option.none(),
        state: "ready",
        brief,
        result: Option.none(),
      })

    /** Example routes and agents. */
    const file: AgentsFile = {
      agents: {
        claude: { reach: "local", skills: "cli", about: "Claude, this machine" },
        codex: { reach: "local", skills: "cli", about: "a different model family from build" },
        "devin-cloud": { reach: "push", skills: "mcp", about: "Devin, cloud" },
      },
      routes: { build: { web: "devin-cloud", backend: "claude" }, review: "codex", verify: "claude" },
    }

    test("every shipped phase prompt, rendered for a realistic task, leaves no {{placeholder}}", async () => {
      const set = await shipped()
      expect(set.order).toEqual(["plan", "build", "verify", "review", "learn"])
      const row = "T1 | Picker in the drawers | web/drawers.tsx | - | claude | origin/main | pnpm test drawers"
      const sha = "4f1c2a9e0b7d3c6a5e8f9b0a1c2d3e4f5a6b7c8d"
      const phaseTask = (id: string, phase: string, brief: string, extra: Partial<ConstructorParameters<typeof Thread>[0]> = {}) =>
        new Thread({
          task: new Task({ ...task("assign", brief, "web"), id: TaskId.make(id) }),
          messages: [],
          phase,
          branch: "sup-1-picker",
          workspace: "/w/picker",
          base: "origin/main",
          ...extra,
        })
      const request = "Let people pick a frequency in the drawers. SUP-1"
      const proposal = { intent: "work" as const, probability: 0.93, project: Option.some("web") }
      const report = new ProjectReport({
        project: "web",
        rows: [new RowReport({ row: "T1", task: TaskId.make("14"), phase: "review", state: "completed", pr: "https://example.com/acme/web/pull/7", head: sha, failures: 1, timedOut: 0, returns: 1 })],
        closing: [new ClosingTask({ task: TaskId.make("15"), phase: "review", state: "completed" })],
        misses: ["#12 T1 verify failed: item 2: the picker is missing in the reorder drawer"],
      })
      const threads: Record<string, Thread> = {
        plan: new Thread({
          task: task("request", request),
          messages: [
            new ThreadMessage({ id: MessageId.make("501"), from: "owner", at, text: request }),
            new ThreadMessage({ id: MessageId.make("502"), from: "orchestrator", at, text: proposalLine(proposal) }),
          ],
          phase: "plan",
        }),
        build: phaseTask("11", "build", row, { returned: "item 2: the picker is missing in the reorder drawer" }),
        verify: phaseTask("12", "verify", `${row}\n\nbuild #11 done: PR https://example.com/acme/web/pull/7 at ${sha}`, { row: "T1", pr: "https://example.com/acme/web/pull/7", head: sha }),
        review: phaseTask("13", "review", `${row}\n\nverify #12 done: proven`, { row: "T1", pr: "https://example.com/acme/web/pull/7", head: sha, proof: "item 1: proven (shot-1.png)" }),
        "review (project)": phaseTask("15", "review", "review of web: every task's review is done."),
        learn: phaseTask("16", "learn", "review of web: every task's review is done.\n\nreview #15 done: merged"),
      }
      for (const [name, thread] of Object.entries(threads)) {
        const phase = name.split(" ")[0]!
        const prompt = Result.getOrThrow(buildPhasePrompt({
          phases: set,
          phase,
          file,
          role: phase === "plan" || phase === "learn" ? "orchestrator" : phase === "build" ? "implementer" : "reviewer",
          thread,
          prd: { text: "## Goal *\n\nPick a frequency.\n", version: 3 },
          rules: "- Never deploy.",
          openProjects: [{ name: "web", goal: "Pick a frequency", ticket: "SUP-1" }],
          report,
        }))
        expect({ name, left: prompt.match(/\{\{[^}]*\}\}/g) ?? [] }).toEqual({ name, left: [] })
      }
      const project = Result.getOrThrow(buildPhasePrompt({ phases: set, phase: "review", file, thread: threads["review (project)"]!, report }))
      expect(project.startsWith("You are at the review phase of agent-board, for the whole project.")).toBe(true)
      expect(project).toContain(`<prs>\nT1: https://example.com/acme/web/pull/7 at ${sha} (task #14, review completed)\n</prs>`)
      const learn = Result.getOrThrow(buildPhasePrompt({ phases: set, phase: "learn", file, thread: threads.learn!, report }))
      expect(learn).toContain("<misses>\n- #12 T1 verify failed: item 2: the picker is missing in the reorder drawer\n</misses>")
      const build = Result.getOrThrow(buildPhasePrompt({ phases: set, phase: "build", file, thread: threads.build! }))
      expect(build).toContain("## Sent back\n\nVerify or review sent this task back. Its findings:\n\n<findings>\nitem 2: the picker is missing in the reorder drawer\n</findings>")
      const review = Result.getOrThrow(buildPhasePrompt({ phases: set, phase: "review", file, thread: threads.review! }))
      expect(review).toContain(`<proof>\nitem 1: proven (shot-1.png)\n</proof>`)
      expect(review).toContain(`https://example.com/acme/web/pull/7 at commit ${sha}.`)
    })

    test("a request's closing review and learn say the request: its report, its PRD's Log; without a request, the text as before (T1 round 3)", async () => {
      const set = await shipped()
      const closingTask = (id: string, phase: string, brief: string, request?: string, merge?: string) =>
        new Thread({
          task: new Task({ ...task("assign", brief, "web"), id: TaskId.make(id) }),
          messages: [],
          phase,
          ...(request === undefined ? {} : { request }),
          ...(merge === undefined ? {} : { merge }),
        })
      const row = (request?: string) =>
        new RowReport({ row: "T1", ...(request === undefined ? {} : { request }), task: TaskId.make("14"), phase: "review", state: "completed", failures: 0, timedOut: 0, returns: 0 })
      const whole = new ProjectReport({ project: "web", rows: [row("40"), row("50"), row()], closing: [], misses: ["#21 T1 verify failed: ONLY_B_MISS"] })
      const ofA = new ProjectReport({ project: "web", request: "40", rows: [row("40")], closing: [], misses: ["#31 T1 build failed: ONLY_A_MISS"] })
      const render = (phase: string, thread: Thread, report: ProjectReport) =>
        Result.getOrThrow(buildPhasePrompt({ phases: set, phase, file, thread, report, prd: { text: "## Goal *\n\nA.\n", version: 1 } }))

      // A's closing review: its scope, its report command, its own tasks' worktrees; never the project's ticket.
      const review = render("review", closingTask("60", "review", "review of request #40 in web", "40"), ofA)
      expect(review.startsWith("You are at the review phase of agent-board, for request #40 in web only: close the request, not the project.")).toBe(true)
      expect(review).not.toContain("the whole project")
      expect(review).toContain("`agent-board report --project web --request 40`")
      expect(review).toContain("branches request #40's tasks made")
      expect(review).not.toContain("this project made")
      expect(review).toContain("Leave the project's ticket open (this closes request #40, not the project)")
      expect(review).not.toContain("Move the ticket to done")
      expect(placeholders(review)).toEqual([])

      // How it merges, from ab.merge: auto merges in order without asking the owner; owner (or none) asks once.
      for (const merge of [undefined, "owner"]) {
        const asks = render("review", closingTask("60", "review", "review of request #40 in web", "40", merge), ofA)
        expect(asks).toContain("Your job is to ask the owner once to merge them all, merge them on the owner's yes, and close the loop.")
        expect(asks).toContain("`agent-board ask --owner-call`")
        expect(asks).toContain("3. On the owner's yes, merge in the order the tasks' \"after\" gives.")
      }
      const auto = render("review", closingTask("60", "review", "review of request #40 in web", "40", "auto"), ofA)
      expect(auto).toContain("Your job is to merge them all without asking the owner, and close the loop.")
      expect(auto).toContain("its `merge` setting\n   is auto): no `ask` for the merge. Go on to step 3.")
      expect(auto).toContain("3. Merge in the order the tasks' \"after\" gives. Read each merge back")
      expect(auto).not.toContain("--owner-call")
      expect(auto).not.toContain("owner's yes")
      expect(placeholders(auto)).toEqual([])

      // A's learn: only A's misses (a whole-project report gives none of them), and its Log line goes to A's PRD.
      const learn = render("learn", closingTask("61", "learn", "review of request #40 in web\n\nreview #60 done", "40"), ofA)
      expect(learn).toContain("<misses>\n- #31 T1 build failed: ONLY_A_MISS\n</misses>")
      expect(learn).toContain("`agent-board prd append --request 40`")
      expect(learn).toContain("what went wrong in the closed request #40 below")
      expect(learn).not.toContain("the closed project")
      const unscoped = render("learn", closingTask("61", "learn", "review of request #40 in web", "40"), whole)
      expect(unscoped).not.toContain("ONLY_B_MISS")
      expect(unscoped).toContain("The board has no report of request #40's misses.")

      // No request: the render is byte for byte the one from the templates before the request placeholders.
      const before = (text: string) =>
        text.replace("for {{review_scope}}.", "for the whole project.")
          .replace("{{close_ticket}}", "Move the ticket to done with a summary comment.")
          .replace("branches {{made_by}} made", "branches this project made")
          .replace("{{closed_scope}} below", "the closed project below")
          .replace(/\{\{request_flag\}\}/g, "")
          .replace("{{merge_job}}", "ask the owner once to merge them all, merge them on the owner's yes")
          .replace(
            "{{merge_ask}}",
            "Ask the owner once, for all the PRs together: `agent-board ask --owner-call` with one line\n   per PR (link, checks passed, threads resolved, flag state). Then stop.",
          )
          .replace("{{merge_start}}", "On the owner's yes, merge")
      const old: PhaseSet = {
        ...set,
        phases: {
          ...set.phases,
          review: { ...set.phases.review!, files: { ...set.phases.review!.files, project: before(set.phases.review!.files.project!) } },
          learn: { ...set.phases.learn!, prompt: before(set.phases.learn!.prompt) },
        },
      }
      expect(old.phases.review!.files.project).toContain("Move the ticket to done with a summary comment. Remove the worktrees")
      expect(old.phases.learn!.prompt).toContain("`agent-board prd append`, and log")
      expect(old.phases.learn!.prompt).toContain("what went wrong in the closed project below")
      for (const [phase, brief] of [["review", "review of web: every task's review is done."], ["learn", "review of web\n\nreview #15 done"]] as const) {
        const thread = closingTask("70", phase, brief)
        const input = { phase, file, thread, report: whole, prd: { text: "## Goal *\n\nA.\n", version: 1 } }
        const now = Result.getOrThrow(buildPhasePrompt({ ...input, phases: set }))
        expect(now).toBe(Result.getOrThrow(buildPhasePrompt({ ...input, phases: old })))
        expect(now).toContain(phase === "review" ? "`agent-board report --project web` and post" : "- #21 T1 verify failed: ONLY_B_MISS")
      }
    })

    test("routes: one line per kind of task in the pipeline's order, then anything else", () => {
      expect(routesText(file, ["plan", "build", "verify", "review"])).toBe([
        "- build in web      → devin-cloud  (Devin, cloud)",
        "- build in backend  → claude       (Claude, this machine)",
        "- verify            → claude       (Claude, this machine)",
        "- review            → codex        (a different model family from build)",
        "- anything else     → open for any bot to claim",
      ].join("\n"))
      expect(routesText({ routes: { review: "ghost" } })).toContain("ghost  (no [agents] entry)")
    })

    test("plan: the prompt is the whole head, with the request, Jev's proposal, routes, the PRD template and the other intents", async () => {
      const loaded = await shipped()
      // Example words work this way; the shipped meaning is Jev's criterion.
      const set: PhaseSet = {
        ...loaded,
        intents: { ...loaded.intents, work: { ...loaded.intents.work, meaning: "new work to build, fix, research or write." } },
      }
      const request = "Let people pick a subscription frequency in the quick-add drawers, like on the product page. SUP-1234"
      const proposal = { intent: "work" as const, probability: 0.93, project: Option.none<string>() }
      const thread = new Thread({
        task: task("request", request),
        messages: [
          new ThreadMessage({ id: MessageId.make("501"), from: "owner", at, text: request }),
          new ThreadMessage({ id: MessageId.make("502"), from: "orchestrator", at, text: proposalLine(proposal) }),
        ],
      })
      const prompt = Result.getOrThrow(buildPhasePrompt({ phases: set, phase: "plan", file, role: "orchestrator", thread }))

      expect(prompt.startsWith("You are at the plan phase of agent-board.")).toBe(true)
      for (const gone of ["## Environment", "## Commands", "## Your role", "You are the orchestrator"]) expect(prompt).not.toContain(gone)
      // What the runner cannot fill yet stays as it is; the rest matches the fixture.
      expect(placeholders(prompt)).toEqual(["open_projects"])
      const openProjects = "## Open projects\n\n- checkout-v2: New checkout flow · SUP-1190\n- club-pricing: Member pricing on club picks · SUP-1201\n"
      const orgRules = "## Org rules (v7)\n\n- Name branches sup-<ticket id>-<slug>.\n" +
        "- A change that touches checkout gets a review from a different model family.\n- Never deploy; the owner deploys.\n"
      const filled = prompt.replace("{{open_projects}}", `${openProjects}\n${orgRules}`)
      expect(flat(filled)).toBe(flat(fixture("prompt-plan-full.md")))
    })

    test("plan: notes fill {{org_rules}} until the rules doc exists; a request with no proposal keeps Jev's placeholders", async () => {
      const set = await shipped()
      const thread = new Thread({ task: task("request", "What's the status of checkout?"), messages: [] })
      const prompt = Result.getOrThrow(buildPhasePrompt({
        phases: set,
        phase: "plan",
        file,
        role: "orchestrator",
        notes: [{ kind: "note", id: "n1", text: "Never deploy." }, { kind: "note", id: "n2", text: "Lead only.", role: "lead" }],
        thread,
      }))
      expect(prompt).toContain("<owner_request>\nWhat's the status of checkout?\n</owner_request>")
      expect(prompt).toContain("## Notes\n\n- Never deploy.")
      expect(prompt).not.toContain("Lead only.")
      expect(placeholders(prompt)).toEqual(["intent", "probability", "jev_project", "intent_meaning", "open_projects"])
    })

    test("build: the task row, its id, the workspace and the skills; the PRD and branch stay for later", async () => {
      const set = await shipped()
      const row = "T1 | Picker in the three drawers, behind the flag | web: drawers/* | after: none | agent: devin-cloud | base: main | verify: pnpm test drawers"
      const thread = new Thread({ task: task("assign", row, "web"), messages: [], base: "origin/main" })
      const skills = [
        { name: "frontend-design", description: "building or reshaping UI.", text: "# frontend-design\n", source: "repo" },
        { name: "web-e2e", description: "running the Playwright tests.", text: "# web-e2e\n", source: "repo" },
      ]
      const prompt = Result.getOrThrow(buildPhasePrompt({
        phases: set,
        phase: "build",
        file,
        role: "implementer",
        thread,
        workspace: "~/work/web/worktrees/sup-1234-drawer-picker",
        skills,
      }))
      expect(prompt.startsWith("You are at the build phase of agent-board.")).toBe(true)
      expect(prompt).not.toContain("## Environment")
      expect(placeholders(prompt)).toEqual(["branch", "prd"])
      // The row's agent is devin-cloud, whose skills setting is mcp: an index and the get_skill tool.
      const index = skillsText("mcp", skills)
      expect(prompt).toContain(`## Skills\n\n${index}\n\n## Finishing`)
      // Not sent back: no findings section.
      expect(prompt).not.toContain("## Sent back")
      const full = fixture("prompt-build-full.md")
      const between = (from: string, to: string) => full.slice(full.indexOf(from) + from.length, full.indexOf(to)).trim()
      const filled = prompt
        .replace("{{branch}}", "sup-1234-drawer-picker")
        .replace("{{prd}}", between("<prd>\n", "</prd>"))
        .replace(index, between("## Skills\n", "## Org rules"))
        .replace("## Finishing", `${full.slice(full.indexOf("## Org rules"), full.indexOf("## Finishing"))}## Finishing`)
      expect(flat(filled)).toBe(flat(full))
    })

    test("filled from the board: {{prd}}, {{prd_version}}, {{org_rules}} from the rules doc, {{open_projects}}, and {{branch}}/{{workspace}} from the task's labels", async () => {
      const set = await shipped()
      const row = "T1 | Picker | web/drawers.tsx | - | claude"
      const thread = new Thread({ task: task("assign", row, "web"), messages: [], branch: "sup-1-picker", workspace: "/w/picker" })
      const prd = "## Goal\n\nPick a frequency.\n"
      const build = Result.getOrThrow(buildPhasePrompt({
        phases: set,
        phase: "build",
        file,
        role: "implementer",
        thread,
        workspace: "/elsewhere",
        prd: { text: prd, version: 4 },
        rules: "- Never deploy.",
        notes: [{ kind: "note", id: "n1", text: "an interim note" }],
      }))
      expect(placeholders(build)).toEqual([])
      expect(build).toContain("You are in /w/picker, on branch sup-1-picker")
      expect(build).toContain("<prd>\n## Goal\n\nPick a frequency.\n</prd>")
      expect(build).toContain("## Org rules\n\n- Never deploy.")
      expect(build).not.toContain("an interim note")

      const plan = Result.getOrThrow(buildPhasePrompt({
        phases: { ...set, phases: { ...set.phases, plan: { ...set.phases.plan!, prompt: "{{open_projects}}\nv{{prd_version}}" } } },
        phase: "plan",
        file,
        openProjects: [{ name: "checkout-v2", goal: "New checkout flow", ticket: "SUP-1190" }, { name: "bare" }],
        prd: { text: "x", version: 2 },
      }))
      expect(plan).toBe("## Open projects\n\n- checkout-v2: New checkout flow · SUP-1190\n- bare\nv2\n")
    })

    test("Jev's criteria and triage --schema read the meanings from config.toml's [intents]", async () => {
      const { home } = folder("ab-phases-intents", '[intents.rule]\nmeaning = "A standing instruction, machine wording."\n')
      const set = await phasesOf(home)
      const meanings = meaningsOf(set.intents)
      expect(meanings.rule).toBe("A standing instruction, machine wording.")
      expect(meanings.work).toBe(templateMeanings.work)
      expect(jevRequest("x", [], meanings).questions.intent.criteria.rule).toBe("A standing instruction, machine wording.")
      const schema = await runCli(["triage", "--schema"], { env: cleanEnv({ XDG_CONFIG_HOME: home }), cwd: home })
      expect(schema.code).toBe(0)
      expect(JSON.parse(schema.stdout).meanings.rule).toBe("A standing instruction, machine wording.")
    })

    test("an unknown phase is refused", async () => {
      const failed = buildPhasePrompt({ phases: await shipped(), phase: "nope", file })
      expect(Result.isFailure(failed) && failed.failure.reason).toContain("no phase nope")
    })

    test("agent-board prompt show <phase> prints the assembled prompt, with the machine's files", async () => {
      const { home } = folder("ab-phases-cli", "", { "phases/verify/prompt.md": "VERIFY with\n{{routes}}\n" })
      const show = (phase: string) =>
        runCli(["prompt", "show", phase], { env: cleanEnv({ XDG_CONFIG_HOME: home }), cwd: home })
      const plan = await show("plan")
      expect(plan.code).toBe(0)
      expect(plan.stdout).toContain("# phase: plan · takes: the owner's request")
      expect(plan.stdout).toContain("You are at the plan phase of agent-board.")
      expect(plan.stdout).toContain("- build in web      → devin-cloud  (Devin, cloud)")
      expect(plan.stdout).toContain("## PRD template (v2)")
      const verify = await show("verify")
      expect(verify.stdout).toContain("VERIFY with\n- build in web")
      const nope = await show("nope")
      expect(nope.code).not.toBe(0)
      expect(nope.stderr).toContain("nope is neither a role")
    })

    test("the classifier's line in a thread reads back as its proposal", () => {
      const p = { intent: "change" as const, probability: 0.81, project: Option.some("api") }
      expect(parseProposalLine(proposalLine(p))).toEqual(Option.some(p))
      expect(Option.isNone(parseProposalLine("hello"))).toBe(true)
    })
  })
})
