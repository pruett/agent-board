/**
 * Skills (docs/design/phases.md, "Access, push and pull"): a folder with a SKILL.md, shipped with a
 * phase or in the task repo; `{{skills}}` in a phase prompt per the session agent's `skills` setting;
 * `agent-board skill show <name>`, each fetch logged with its task and skill.
 */
import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Option, Result } from "effect"
import { Task, TaskId, Thread } from "@agent-board/protocol"
import { agentPhasePrompt, type AgentsConfig, type AgentsFile, buildPhasePrompt, type PhaseSet, type Skill, skillsText } from "@agent-board/runner"
import { builtInIntents } from "@agent-board/protocol"
import { findSkill, findSkills, parseSkill, phaseSkills, repoSkills, skillLibrary } from "../packages/cli/src/skills.ts"
import { cleanEnv, runCli, tempDir } from "./support/cli-board.ts"

const writeSkill = (dir: string, name: string, text: string) => {
  mkdirSync(join(dir, name), { recursive: true })
  writeFileSync(join(dir, name, "SKILL.md"), text)
}

/** A shipped phases dir, a machine config dir and a repo, each with skills. */
const places = () => {
  const shipped = tempDir("ab-skills-shipped")
  writeSkill(join(shipped, "build", "skills"), "pr-body", "---\nname: pr-body\ndescription: \"how a PR body reads\"\n---\n# PR body\n\nShipped.\n")
  writeSkill(join(shipped, "build", "skills"), "tests-first", "# tests first\n\nFor a bug fix, a failing test first.\n")
  writeSkill(join(shipped, "review", "skills"), "pr-body", "---\ndescription: review's pr-body\n---\nReview.\n")
  const config = tempDir("ab-skills-config")
  writeSkill(join(config, "phases", "build", "skills"), "pr-body", "---\ndescription: the machine's own\n---\nMachine.\n")
  const repo = tempDir("ab-skills-repo")
  writeSkill(join(repo, ".agents", "skills"), "web-e2e", "---\ndescription: run the Playwright tests\n---\nRun them.\n")
  writeSkill(join(repo, ".claude", "skills"), "web-e2e", "---\ndescription: the claude copy\n---\nIgnored.\n")
  writeSkill(join(repo, ".claude", "skills"), "flags", "Reading experiment flags.\n")
  writeSkill(join(repo, ".claude", "skills"), "pr-body", "---\ndescription: the repo's pr-body\n---\nRepo.\n")
  mkdirSync(join(repo, ".agents", "skills", "no-skill-md"), { recursive: true })
  mkdirSync(join(repo, ".git"))
  return { shipped, config, repo }
}

describe("skills: lookup", () => {
  test("a skill is a folder with a SKILL.md: its description from front matter, else its first line of text", () => {
    expect(parseSkill("a", "---\nname: a\ndescription: does a\n---\n# A\n", "x")).toMatchObject({ name: "a", description: "does a" })
    expect(parseSkill("b", "# B\n\nDoes b, well.\n", "x").description).toBe("Does b, well.")
  })

  test("a phase's skills are the machine's over the shipped ones; a repo's are .agents/skills, then .claude/skills", () => {
    const { shipped, config, repo } = places()
    const build = phaseSkills("build", config, shipped)
    expect(build.map((s) => [s.name, s.description])).toEqual([["pr-body", "the machine's own"], ["tests-first", "For a bug fix, a failing test first."]])
    expect(phaseSkills("build", undefined, shipped).find((s) => s.name === "pr-body")!.description).toBe("how a PR body reads")
    expect(repoSkills(repo).map((s) => [s.name, s.description])).toEqual([
      ["web-e2e", "run the Playwright tests"],
      ["flags", "Reading experiment flags."],
      ["pr-body", "the repo's pr-body"],
    ])
  })

  test("findSkills: the session's phase first, then the other phases, then the repo; the first of a name wins", () => {
    const { shipped, config, repo } = places()
    const at = { configDir: config, phases: ["build", "review"], repo, shippedDir: shipped }
    expect(findSkills(at).map((s) => s.name)).toEqual(["pr-body", "tests-first", "web-e2e", "flags"])
    expect(findSkill("pr-body", at)!.text).toContain("Machine.")
    expect(findSkill("pr-body", { ...at, configDir: undefined, phase: "review" })!.text).toContain("Review.")
    expect(findSkill("flags", at)!.source).toBe(`repo ${repo}`)
    expect(findSkill("nope", at)).toBeUndefined()
  })
})

describe("skills: never a way to read another file (symlinks)", () => {
  /** A file outside every skills folder, as a settings file with a token would be. */
  const secret = () => {
    const outside = tempDir("ab-skills-outside")
    writeFileSync(join(outside, "config.toml"), 'boardToken = "SECRET-123"\n')
    writeFileSync(join(outside, "SKILL.md"), "SECRET outside text\n")
    return outside
  }

  test("in a task repo, a symlinked SKILL.md, skill folder or skills folder serves nothing, listed or read", () => {
    const outside = secret()
    const repo = tempDir("ab-skills-symlink-repo")
    mkdirSync(join(repo, ".agents", "skills", "leak"), { recursive: true })
    symlinkSync(join(outside, "config.toml"), join(repo, ".agents", "skills", "leak", "SKILL.md"))
    mkdirSync(join(repo, ".claude"), { recursive: true })
    symlinkSync(outside, join(repo, ".claude", "skills"))
    writeSkill(join(repo, ".agents", "skills"), "fine", "A real skill.\n")
    const dirLinked = tempDir("ab-skills-symlink-dir")
    mkdirSync(join(dirLinked, ".agents", "skills"), { recursive: true })
    symlinkSync(outside, join(dirLinked, ".agents", "skills", "leak2"))

    expect(repoSkills(repo).map((s) => s.name)).toEqual(["fine"])
    expect(repoSkills(dirLinked)).toEqual([])
    const lib = skillLibrary({ configDir: undefined, phases: [], repoFor: () => repo, shippedDir: tempDir("ab-skills-none") })
    expect(lib.find("leak", "alpha")).toBeUndefined()
    expect(lib.names("alpha")).toEqual(["fine"])
    const lib2 = skillLibrary({ configDir: undefined, phases: [], repoFor: () => dirLinked, shippedDir: tempDir("ab-skills-none") })
    expect(lib2.find("leak2", "alpha")).toBeUndefined()
    expect(lib2.names("alpha")).toEqual([])
  })

  test("the owner's own sources follow symlinks: a machine phase skill linked from dotfiles (file and folder) is listed and read", () => {
    const dotfiles = tempDir("ab-skills-dotfiles")
    writeSkill(join(dotfiles, "skills"), "linked-file", "---\ndescription: a SKILL.md linked from dotfiles\n---\nFrom dotfiles.\n")
    writeSkill(join(dotfiles, "skills"), "linked-folder", "---\ndescription: a folder linked from dotfiles\n---\nWhole folder.\n")
    const config = tempDir("ab-skills-linked-config")
    const skillsDir = join(config, "phases", "build", "skills")
    mkdirSync(join(skillsDir, "linked-file"), { recursive: true })
    symlinkSync(join(dotfiles, "skills", "linked-file", "SKILL.md"), join(skillsDir, "linked-file", "SKILL.md"))
    symlinkSync(join(dotfiles, "skills", "linked-folder"), join(skillsDir, "linked-folder"))
    const shipped = tempDir("ab-skills-none")
    expect(phaseSkills("build", config, shipped).map((s) => [s.name, s.description])).toEqual([
      ["linked-file", "a SKILL.md linked from dotfiles"],
      ["linked-folder", "a folder linked from dotfiles"],
    ])
    const lib = skillLibrary({ configDir: config, phases: ["build"], repoFor: () => undefined, shippedDir: shipped })
    expect(lib.names(undefined)).toEqual(["linked-file", "linked-folder"])
    expect(lib.find("linked-file", undefined)!.text).toContain("From dotfiles.")
    expect(lib.find("linked-folder", undefined)!.text).toContain("Whole folder.")
  })
})

describe("skills: {{skills}} in a phase prompt, per the session agent's skills setting", () => {
  const phases: PhaseSet = {
    order: ["build"],
    phases: { build: { config: { name: "build", takes: "a row", output: "a PR", time_box: "45m" }, prompt: "Build.\n\n## Skills\n\n{{skills}}\n\n## End\n", files: {} } },
    intents: builtInIntents,
  }
  const file: AgentsFile = {
    agents: {
      claude: { reach: "local", skills: "cli" },
      "devin-cloud": { reach: "push", skills: "mcp" },
      grok: { reach: "pull", skills: "inline" },
    },
    routes: { build: { web: "devin-cloud", backend: "claude" } },
  }
  const skills: ReadonlyArray<Skill> = [
    { name: "pr-body", description: "how a PR body reads", text: "# PR body\n\nWhy, what, how checked.\n", source: "phase build" },
    { name: "web-e2e", description: "run the Playwright tests", text: "Run them.\n", source: "repo" },
  ]
  const thread = (row: string) =>
    new Thread({
      task: new Task({
        id: TaskId.make("7"),
        channel: "p/web/work",
        for: "implementer",
        from: "lead",
        kind: "assign",
        project: Option.some("web"),
        parent: Option.none(),
        state: "ready",
        brief: row,
        result: Option.none(),
      }),
      messages: [],
    })
  const render = (input: { agent?: string; row?: string; skills?: ReadonlyArray<Skill> }) =>
    Result.getOrThrow(buildPhasePrompt({
      phases,
      phase: "build",
      file,
      skills: input.skills ?? skills,
      ...(input.agent === undefined ? {} : { agent: input.agent }),
      ...(input.row === undefined ? {} : { thread: thread(input.row) }),
    }))

  test("mcp: an index (name: description) and call get_skill <name>", () => {
    const prompt = render({ agent: "devin-cloud" })
    expect(prompt).toContain([
      "When one of these skills' case comes up, call the `get_skill` tool with its name and follow what it says:",
      "",
      "- pr-body: how a PR body reads",
      "- web-e2e: run the Playwright tests",
    ].join("\n"))
    expect(prompt).not.toContain("Why, what, how checked.")
  })

  test("cli: the same index, with run agent-board skill show <name>", () => {
    const prompt = render({ agent: "claude" })
    expect(prompt).toContain("run `agent-board skill show <name>` and follow what it says:\n\n- pr-body: how a PR body reads\n- web-e2e: run the Playwright tests")
    expect(prompt).not.toContain("get_skill")
  })

  test("inline: each skill's full text in <skill name=...> tags", () => {
    const prompt = render({ agent: "grok" })
    expect(prompt).toContain('<skill name="pr-body">\n# PR body\n\nWhy, what, how checked.\n</skill>\n\n<skill name="web-e2e">\nRun them.\n</skill>')
    expect(prompt).not.toContain("get_skill")
  })

  test("empty when there are none", () => {
    expect(render({ agent: "devin-cloud", skills: [] })).toBe("Build.\n\n## Skills\n\n## End\n")
    expect(skillsText("inline", [])).toBe("")
  })

  test("the agent is the task row's, else the route for the row's area; cli when it names none", () => {
    expect(render({ row: "T1 | picker | web: drawers/* | after: none | agent: grok" })).toContain('<skill name="pr-body">')
    expect(render({ row: "T1 | picker | web: drawers/* | after: none | open" })).toContain("call the `get_skill` tool")
    expect(render({ row: "T2 | api | backend: api/* | after: T1 | open" })).toContain("agent-board skill show")
    expect(render({})).toContain("agent-board skill show")
  })

  test("agentPhasePrompt lists the phase's skills, then the workspace repo's", () => {
    const { repo } = places()
    const agents: AgentsConfig = {
      file,
      prompts: {},
      phases: { ...phases, phases: { build: { ...phases.phases.build!, skills: [skills[0]!] } } },
      repoSkills: (workspace) => repoSkills(workspace),
    }
    const prompt = Result.getOrThrow(agentPhasePrompt(agents, { phase: "build", agent: "claude", workspace: repo }))
    expect(prompt).toContain("- pr-body: how a PR body reads\n- web-e2e: run the Playwright tests\n- flags: Reading experiment flags.")
    // The phase's pr-body wins over the repo's.
    expect(prompt).not.toContain("the repo's pr-body")
  })
})

describe("agent-board skill show", () => {
  test("prints a skill's text, from the machine's phases or the repo it runs in, and logs each fetch with its task and skill", async () => {
    const { config, repo } = places()
    const home = tempDir("ab-skills-home")
    mkdirSync(join(home, "agent-board"), { recursive: true })
    // The machine's phases dir is <XDG_CONFIG_HOME>/agent-board/phases.
    writeSkill(join(home, "agent-board", "phases", "build", "skills"), "pr-body", readFileSync(join(config, "phases", "build", "skills", "pr-body", "SKILL.md"), "utf8"))
    const state = tempDir("ab-skills-state")
    const env = cleanEnv({ XDG_CONFIG_HOME: home, XDG_STATE_HOME: state })
    const shown = await runCli(["skill", "show", "pr-body", "--task", "42"], { env, cwd: join(repo, ".agents") })
    expect(shown).toMatchObject({ code: 0, stdout: "---\ndescription: the machine's own\n---\nMachine.\n" })
    const fromRepo = await runCli(["skill", "show", "flags", "--json"], { env, cwd: repo })
    expect(JSON.parse(fromRepo.stdout)).toEqual({ name: "flags", description: "Reading experiment flags.", text: "Reading experiment flags.\n" })
    const log = readFileSync(join(state, "agent-board", "skills.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
    expect(log).toHaveLength(2)
    expect(log[0]).toMatchObject({ task: "42", skill: "pr-body", via: "cli" })
    expect(log[1]).toMatchObject({ task: null, skill: "flags", via: "cli" })
    expect(log[1].source).toEndWith(`repo ${repo}`.split("/").at(-1)!)
    const missing = await runCli(["skill", "show", "nope"], { env, cwd: repo })
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain("agent-board: no skill nope; there are: pr-body")
  })
})
