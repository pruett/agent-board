/**
 * Phases (docs/design/phases.md): the shipped phase folders, pipeline.toml and intents.toml, the
 * machine's files over them, [agents] and [routes] in config.toml, and a phase's prompt as the whole
 * head of a session's prompt.
 */
import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DateTime, Effect, type FileSystem, Layer, Option, type Path, Result } from "effect"
import {
  builtInIntents,
  intentKinds,
  intentMeaning,
  meaningsOf,
  MessageId,
  parseProposalLine,
  proposalLine,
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
import { cleanEnv, runCli, tempDir } from "./support/cli-board.ts"

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  Effect.runPromise(effect.pipe(Effect.provide(platformLayer)))

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures/phases", name), "utf8")

/** Text with every run of whitespace as one space: the fixtures wrap some lines differently. */
const flat = (text: string) => text.replace(/\s+/g, " ").trim()

/** The placeholders left in a text. */
const placeholders = (text: string) => [...text.matchAll(/\{\{([a-z_]+)\}\}/g)].map((m) => m[1])

const shipped = () => run(loadPhases(tempDir("ab-phases-none")))

describe("phases", () => {
  describe("the shipped defaults", () => {
    test("six phase folders in the pipeline's order, each phase.toml with name, takes, output and time_box", async () => {
      const set = await shipped()
      expect(set.order).toEqual(["intake", "build", "verify", "review", "ship", "learn"])
      expect(Object.keys(set.phases).sort()).toEqual([...set.order].sort())
      for (const name of set.order) {
        const phase = set.phases[name]!
        expect(Object.keys(phase.config).sort()).toEqual(["name", "output", "takes", "time_box"])
        expect(phase.config.name).toBe(name)
        expect(phase.prompt.length).toBeGreaterThan(0)
      }
      expect(set.phases.build!.config.time_box).toBe("45m")
      expect(Object.keys(set.phases.intake!.files)).toEqual(["prd"])
      expect(set.phases.intake!.files.prd).toContain("Tasks*         One row per build task: id | what | files | after | agent.")
    })

    test("no phase.toml names an agent", () => {
      for (const name of ["intake", "build", "verify", "review", "ship", "learn"]) {
        const toml = Bun.TOML.parse(readFileSync(join(import.meta.dir, "../packages/cli/phases", name, "phase.toml"), "utf8"))
        expect(Object.keys(toml as object)).not.toContain("agent")
      }
    })

    test("intents.toml holds the six intents with meaning, goes_to and do; Intent.ts reads them", async () => {
      const set = await shipped()
      expect(Object.keys(builtInIntents)).toEqual([...intentKinds])
      for (const k of intentKinds) {
        expect(Object.keys(builtInIntents[k]).sort()).toEqual(["do", "goes_to", "meaning"])
        expect(intentMeaning[k]).toBe(builtInIntents[k].meaning)
      }
      expect(set.intents).toEqual(builtInIntents)
    })

    test("[agents] and [routes] come from config.defaults.toml", async () => {
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: tempDir("ab-phases-cfg") } }))
      expect(loaded.file.agents?.claude).toEqual({ reach: "local", skills: "cli", about: "Claude, this machine" })
      expect(loaded.file.agents?.["devin-cloud"]).toMatchObject({ reach: "push", skills: "mcp" })
      expect(loaded.file.routes).toEqual({ build: { web: "devin-cloud", backend: "claude" }, verify: "claude", review: "codex" })
      expect(loaded.phases?.order).toEqual(["intake", "build", "verify", "review", "ship", "learn"])
    })
  })

  describe("the machine's files win", () => {
    test("phases/<name>/ files over the shipped ones; pipeline.toml and intents.toml key by key; a new phase folder", async () => {
      const dir = tempDir("ab-phases-own")
      mkdirSync(join(dir, "phases", "build"), { recursive: true })
      writeFileSync(join(dir, "phases", "build", "prompt.md"), "MY BUILD {{task_row}}")
      writeFileSync(join(dir, "phases", "build", "phase.toml"), 'time_box = "60m"\n')
      mkdirSync(join(dir, "phases", "intake"), { recursive: true })
      writeFileSync(join(dir, "phases", "intake", "prd.md"), "MY PRD TEMPLATE")
      mkdirSync(join(dir, "phases", "watch"), { recursive: true })
      writeFileSync(join(dir, "phases", "watch", "phase.toml"), 'name = "watch"\ntakes = "a deploy"\noutput = "alerts"\ntime_box = "10m"\n')
      writeFileSync(join(dir, "phases", "watch", "prompt.md"), "WATCH")
      writeFileSync(join(dir, "pipeline.toml"), 'order = ["intake", "build", "watch"]\n')
      writeFileSync(join(dir, "intents.toml"), '[rule]\ndo = "MY RULE STEP"\n')
      const set = await run(loadPhases(dir))

      expect(set.phases.build!.prompt).toBe("MY BUILD {{task_row}}")
      expect(set.phases.build!.config).toMatchObject({ name: "build", time_box: "60m", takes: "one row of the approved PRD's Tasks" })
      expect(set.phases.intake!.files.prd).toBe("MY PRD TEMPLATE")
      expect(set.phases.intake!.prompt).toContain("You are at the intake phase")
      expect(set.phases.watch!.config.takes).toBe("a deploy")
      expect(set.order).toEqual(["intake", "build", "watch"])
      expect(set.intents.rule).toEqual({ ...builtInIntents.rule, do: "MY RULE STEP" })
      expect(set.intents.work).toEqual(builtInIntents.work)
    })

    test("a bad phase is kept as broken, naming its file; only that phase's prompt fails", async () => {
      const dir = tempDir("ab-phases-bad")
      mkdirSync(join(dir, "phases", "build"), { recursive: true })
      writeFileSync(join(dir, "phases", "build", "phase.toml"), 'time_box = "soon"\n')
      mkdirSync(join(dir, "phases", "watch"), { recursive: true })
      writeFileSync(join(dir, "phases", "watch", "phase.toml"), 'name = "watch"\ntakes = "a"\noutput = "b"\ntime_box = "1m"\n')
      const set = await run(loadPhases(dir))
      expect(set.broken?.build).toContain(join(dir, "phases", "build", "phase.toml"))
      expect(set.broken?.build).toContain("time_box")
      expect(set.broken?.watch).toContain("no prompt.md")
      expect(set.phases.intake).toBeDefined()
      const failed = buildPhasePrompt({ phases: set, phase: "build", file: {} })
      expect(Result.isFailure(failed) && failed.failure.reason).toContain("time_box")
      expect(Result.isSuccess(buildPhasePrompt({ phases: set, phase: "intake", file: {} }))).toBe(true)

      const dir2 = tempDir("ab-phases-order")
      writeFileSync(join(dir2, "pipeline.toml"), 'order = ["intake", "nope"]\n')
      expect((await run(Effect.flip(loadPhases(dir2)))).reason).toContain("no such phase: nope")
    })

    test("a folder with no phase.toml that ships with nothing is skipped, with a warning naming it", async () => {
      const dir = tempDir("ab-phases-stray")
      mkdirSync(join(dir, "phases", "drafts"), { recursive: true })
      writeFileSync(join(dir, "phases", "drafts", "notes.md"), "ideas")
      const logs = captureLogs()
      const set = await Effect.runPromise(loadPhases(dir).pipe(Effect.provide(Layer.mergeAll(platformLayer, logs.layer))))
      expect(Object.keys(set.phases)).not.toContain("drafts")
      expect(set.broken).toEqual({})
      expect(logs.lines.some((l) => JSON.stringify(l).includes(join(dir, "phases", "drafts")))).toBe(true)
    })

    test("a phase.toml with an agent key is refused: phases never name their agent", async () => {
      const dir = tempDir("ab-phases-agent")
      mkdirSync(join(dir, "phases", "build"), { recursive: true })
      writeFileSync(join(dir, "phases", "build", "phase.toml"), 'agent = "claude"\n')
      const set = await run(loadPhases(dir))
      expect(set.broken?.build).toContain("a phase never names its agent ([routes] in config.toml picks it)")
    })

    test("role sessions with no phase never fail on the phases; one that uses a broken phase does, with why", async () => {
      const home = tempDir("ab-phases-roles")
      const dir = join(home, "agent-board")
      mkdirSync(join(dir, "phases", "drafts"), { recursive: true })
      mkdirSync(join(dir, "phases", "build"), { recursive: true })
      writeFileSync(join(dir, "phases", "build", "phase.toml"), 'time_box = "soon"\n')
      writeFileSync(
        join(dir, "config.toml"),
        ['url = "http://127.0.0.1:1"', `token = "${"t".repeat(40)}"`, 'machine = "mac-1"', 'serve = ["implementer"]', "maxSessions = 1", `defaultRoot = "${home}"`, "", "[roles.lead]", 'phase = "build"',
          "", "[roles.reviewer]", 'phase = "nope"', ""].join("\n"),
      )
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: home } }))
      expect(Result.isFailure(agentPhasePrompt(loaded, { phase: "nope" }))).toBe(true)
      const show = (name: string) => runCli(["prompt", "show", name], { env: cleanEnv({ XDG_CONFIG_HOME: home }), cwd: home })
      const implementer = await show("implementer")
      expect(implementer.stderr).toBe("")
      expect(implementer.stdout).toContain(`skipped ${join(dir, "phases", "drafts")}: no phase.toml`)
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
      expect(build.stderr).toContain(join(dir, "phases", "build", "phase.toml"))
    })

    test("config.toml's [agents] and [routes] layer over the defaults key by key; phase files live beside it", async () => {
      const home = tempDir("ab-phases-home")
      const dir = join(home, "agent-board")
      mkdirSync(join(dir, "phases", "intake"), { recursive: true })
      writeFileSync(join(dir, "phases", "intake", "prompt.md"), "MINE")
      writeFileSync(
        join(dir, "config.toml"),
        ['[agents.grok-cloud]', 'reach = "pull"', 'skills = "mcp"', '', '[routes]', 'review = "grok-cloud"', 'build.web = "claude"', '',
          '[roles.lead]', 'phase = "intake"', ''].join("\n"),
      )
      const loaded = await run(loadAgents({ env: { XDG_CONFIG_HOME: home } }))
      expect(Object.keys(loaded.file.agents ?? {}).sort()).toEqual(["claude", "codex", "devin-cloud", "grok-cloud"])
      expect(loaded.file.routes).toEqual({ build: { web: "claude", backend: "claude" }, verify: "claude", review: "grok-cloud" })
      expect(loaded.file.roles?.lead?.phase).toBe("intake")
      expect(loaded.phases?.phases.intake!.prompt).toBe("MINE")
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

    /** The routes and agents the review page's examples show. */
    const file: AgentsFile = {
      agents: {
        claude: { reach: "local", skills: "cli", about: "Claude, this machine" },
        codex: { reach: "local", skills: "cli", about: "a different model family from build" },
        "devin-cloud": { reach: "push", skills: "mcp", about: "Devin, cloud" },
      },
      routes: { build: { web: "devin-cloud", backend: "claude" }, review: "codex", verify: "claude" },
    }

    test("routes: one line per kind of task in the pipeline's order, then anything else", () => {
      expect(routesText(file, ["intake", "build", "verify", "review"])).toBe([
        "- build in web      → devin-cloud  (Devin, cloud)",
        "- build in backend  → claude       (Claude, this machine)",
        "- verify            → claude       (Claude, this machine)",
        "- review            → codex        (a different model family from build)",
        "- anything else     → open for any bot to claim",
      ].join("\n"))
      expect(routesText({ routes: { review: "ghost" } })).toContain("ghost  (no [agents] entry)")
    })

    test("intake: the prompt is the whole head, with the request, Jev's proposal, routes, the PRD template and the other intents", async () => {
      const loaded = await shipped()
      // The review page's example words work this way; the shipped meaning is Jev's criterion.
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
      const prompt = Result.getOrThrow(buildPhasePrompt({ phases: set, phase: "intake", file, role: "orchestrator", thread }))

      expect(prompt.startsWith("You are at the intake phase of agent-board.")).toBe(true)
      for (const gone of ["## Environment", "## Commands", "## Your role", "You are the orchestrator"]) expect(prompt).not.toContain(gone)
      // What the runner cannot fill yet stays as it is; the rest matches the review page's example.
      expect(placeholders(prompt)).toEqual(["open_projects"])
      const openProjects = "## Open projects\n\n- checkout-v2: New checkout flow · SUP-1190\n- club-pricing: Member pricing on club picks · SUP-1201\n"
      const orgRules = "## Org rules (v7)\n\n- Name branches sup-<ticket id>-<slug>.\n" +
        "- A change that touches checkout gets a review from a different model family.\n- Never deploy; the owner deploys.\n"
      const filled = prompt.replace("{{open_projects}}", `${openProjects}\n${orgRules}`)
      expect(flat(filled)).toBe(flat(fixture("prompt-intake-full.md")))
    })

    test("intake: notes fill {{org_rules}} until the rules doc exists; a request with no proposal keeps Jev's placeholders", async () => {
      const set = await shipped()
      const thread = new Thread({ task: task("request", "What's the status of checkout?"), messages: [] })
      const prompt = Result.getOrThrow(buildPhasePrompt({
        phases: set,
        phase: "intake",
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
      const row = "T1 | Picker in the three drawers, behind the flag | web: drawers/* | after: none | agent: devin-cloud"
      const thread = new Thread({ task: task("assign", row, "web"), messages: [] })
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
      expect(prompt).toContain(`## Skills\n\n${index}\n\n## Questions`)
      const full = fixture("prompt-build-full.md")
      const between = (from: string, to: string) => full.slice(full.indexOf(from) + from.length, full.indexOf(to)).trim()
      const filled = prompt
        .replace("{{branch}}", "sup-1234-drawer-picker")
        .replace("{{prd}}", between("<prd>\n", "</prd>"))
        .replace(index, between("## Skills\n", "## Questions"))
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
      expect(placeholders(build)).toEqual(["skills"])
      expect(build).toContain("You are in /w/picker, on branch sup-1-picker")
      expect(build).toContain("<prd>\n## Goal\n\nPick a frequency.\n</prd>")
      expect(build).toContain("## Org rules\n\n- Never deploy.")
      expect(build).not.toContain("an interim note")

      const intake = Result.getOrThrow(buildPhasePrompt({
        phases: { ...set, phases: { ...set.phases, intake: { ...set.phases.intake!, prompt: "{{open_projects}}\nv{{prd_version}}" } } },
        phase: "intake",
        file,
        openProjects: [{ name: "checkout-v2", goal: "New checkout flow", ticket: "SUP-1190" }, { name: "bare" }],
        prd: { text: "x", version: 2 },
      }))
      expect(intake).toBe("## Open projects\n\n- checkout-v2: New checkout flow · SUP-1190\n- bare\nv2\n")
    })

    test("Jev's criteria and triage --schema read the meanings from the loaded intents.toml", async () => {
      const home = tempDir("ab-phases-intents")
      mkdirSync(join(home, "agent-board"), { recursive: true })
      writeFileSync(join(home, "agent-board", "intents.toml"), '[rule]\nmeaning = "A standing instruction, machine wording."\n')
      const set = await run(loadPhases(join(home, "agent-board")))
      const meanings = meaningsOf(set.intents)
      expect(meanings.rule).toBe("A standing instruction, machine wording.")
      expect(meanings.work).toBe(intentMeaning.work)
      expect(jevRequest("x", [], meanings).questions.intent.criteria.rule).toBe("A standing instruction, machine wording.")
      expect(jevRequest("x", []).questions.intent.criteria.rule).toBe(intentMeaning.rule)
      const schema = await runCli(["triage", "--schema"], { env: cleanEnv({ XDG_CONFIG_HOME: home }), cwd: home })
      expect(schema.code).toBe(0)
      expect(JSON.parse(schema.stdout).meanings.rule).toBe("A standing instruction, machine wording.")
    })

    test("an unknown phase is refused", async () => {
      const failed = buildPhasePrompt({ phases: await shipped(), phase: "nope", file })
      expect(Result.isFailure(failed) && failed.failure.reason).toContain("no phase nope")
    })

    test("agent-board prompt show <phase> prints the assembled prompt, with the machine's files", async () => {
      const home = tempDir("ab-phases-cli")
      mkdirSync(join(home, "agent-board", "phases", "verify"), { recursive: true })
      writeFileSync(join(home, "agent-board", "phases", "verify", "prompt.md"), "VERIFY with\n{{routes}}\n")
      const show = (phase: string) =>
        runCli(["prompt", "show", phase], { env: cleanEnv({ XDG_CONFIG_HOME: home }), cwd: home })
      const intake = await show("intake")
      expect(intake.code).toBe(0)
      expect(intake.stdout).toContain("# phase: intake · takes: the owner's request")
      expect(intake.stdout).toContain("You are at the intake phase of agent-board.")
      expect(intake.stdout).toContain("- build in web      → devin-cloud  (Devin, cloud)")
      expect(intake.stdout).toContain("## PRD template (v1)")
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
