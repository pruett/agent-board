import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Effect, Exit } from "effect"
import { fill, launchArgv, loadOrg, metadataEnv, planLaunch, resolveRole, writeSkillsPlugin } from "@board/agent"

const values = { owner: "pruett", repo: "/repo", project: "fleet2", profile: "implementer-test" }
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runSync(effect)
const fails = <A, E>(effect: Effect.Effect<A, E>) => Exit.isFailure(Effect.runSyncExit(effect))

/** A throwaway repo with an `org/` folder built from `files` (paths under org/). */
const withOrg = (files: Record<string, string>, body: (dir: string, repo: string) => void) => {
  const repo = mkdtempSync(join(tmpdir(), "org-"))
  const dir = join(repo, "org")
  for (const [path, text] of Object.entries(files)) {
    const file = path.startsWith("../") ? join(repo, path.slice(3)) : join(dir, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  try {
    body(dir, repo)
  } finally {
    rmSync(repo, { recursive: true })
  }
}

describe("the repo's org files", () => {
  test("every role resolves, with every placeholder filled", () => {
    for (const role of ["orchestrator", "lead", "researcher", "implementer", "reviewer"]) {
      const resolved = run(resolveRole(role, values))
      expect(resolved.instructions).not.toContain("{{")
      expect(resolved.sources.at(-1)).toEndWith("org/defaults.yaml")
    }
    expect(run(resolveRole("orchestrator", values)).instructions).toStartWith("You are the orchestrator.")
    expect(run(resolveRole("reviewer", values)).agent).toBe("codex")
    expect(run(loadOrg(values))).not.toContain("{{")
  })
})

describe("resolving a role", () => {
  const role = (frontmatter: string, body = "You are {{owner}}'s {{meta.team}} helper.") =>
    `---\nrole: helper\nanswers_to: lead\n${frontmatter}---\n${body}`

  test("each setting comes from the nearest level that sets it; built-in under everything", () => {
    withOrg({
      "org.md": "Rules.",
      "defaults.yaml": "model: default-model\nskills: [board]\neffort: low\nmetadata: { team: platform, tier: one }\n",
      "roles/helper.md": role("model: role-model\nmetadata: { tier: two }\n"),
      "projects/fleet2/roles/helper.md": "---\nskills: [board, pr]\nmetadata: { team: web }\n---\nOnly in fleet2.",
    }, (dir) => {
      const org = run(resolveRole("helper", values, { dir }))
      expect([org.model, org.skills, org.effort, org.agent, org.tools_denied]).toEqual(["role-model", ["board"], "low", "claude", []])
      expect(org.metadata).toEqual({ team: "platform", tier: "two" })
      expect(org.instructions).toBe("You are pruett's platform helper.")

      const fleet2 = run(resolveRole("helper", values, { dir, project: "fleet2" }))
      expect([fleet2.model, fleet2.skills]).toEqual(["role-model", ["board", "pr"]])
      expect(fleet2.metadata).toEqual({ team: "web", tier: "two" })
      expect(fleet2.instructions).toBe("You are pruett's web helper.\n\n## In project fleet2\n\nOnly in fleet2.")
      expect(fleet2.sources.map((s) => s.slice(dir.length))).toEqual(["/projects/fleet2/roles/helper.md", "/roles/helper.md", "/defaults.yaml"])
    })
  })

  test("with only a role file, the built-in defaults fill the rest", () => {
    withOrg({ "org.md": "Rules.", "roles/helper.md": role("model: m\n", "Hi.") }, (dir) => {
      const resolved = run(resolveRole("helper", values, { dir }))
      expect(resolved).toMatchObject({ agent: "claude", model: "m", skills: [], context: [], metadata: {}, tools_denied: [] })
      expect(resolved.effort).toBeUndefined()
      expect(run(resolveRole("helper", values, { dir })).model).toBe("m")
      withOrg({ "org.md": "Rules.", "roles/helper.md": role("", "Hi.") }, (bare) => {
        expect(run(resolveRole("helper", values, { dir: bare })).model).toBe("claude-opus-5-5")
      })
    })
  })

  test("context files follow the instructions; one outside the repo is refused", () => {
    withOrg({ "org.md": "Rules.", "roles/helper.md": role("context: [notes/style.md]\n", "Hi."), "../notes/style.md": "Short sentences." }, (dir) => {
      expect(run(resolveRole("helper", values, { dir })).instructions).toBe("Hi.\n\n## Context: notes/style.md\n\nShort sentences.")
    })
    withOrg({ "org.md": "Rules.", "roles/helper.md": role("context: [../etc/passwd]\n", "Hi.") }, (dir) => {
      expect(fails(resolveRole("helper", values, { dir }))).toBe(true)
    })
  })

  test("bad files stop the launch: no frontmatter, a bad field, the wrong role, a message label as metadata, a typo'd placeholder", () => {
    for (const text of [
      "You are plain.",
      role("model: m\neffort: extreme\n", "Hi."),
      "---\nrole: other\nanswers_to: lead\n---\nHi.",
      role("metadata: { msg: owner }\n", "Hi."),
      role("", "Hi {{projct}}."),
    ]) {
      withOrg({ "org.md": "Rules.", "roles/helper.md": text }, (dir) => expect(fails(resolveRole("helper", values, { dir }))).toBe(true))
    }
    expect(fails(resolveRole("missing", values))).toBe(true)
  })

  test("a placeholder with no value names itself", () => {
    expect(run(fill("f", "hi {{owner}} {{meta.team}}", { owner: "pruett", "meta.team": "web" }))).toBe("hi pruett web")
    const exit = Effect.runSyncExit(fill("f", "{{owner}} {{projct}}", values))
    expect(Exit.isFailure(exit) && String(exit.cause)).toContain("{{projct}}")
  })
})

describe("rules", () => {
  test("a project's rules follow the org's, only for that project", () => {
    withOrg({ "org.md": "Org rule for {{owner}}.", "projects/fleet2/rules.md": "No deploys on Fridays." }, (dir) => {
      expect(run(loadOrg(values, { dir }))).toBe("Org rule for pruett.")
      expect(run(loadOrg(values, { dir, project: "lumen" }))).toBe("Org rule for pruett.")
      expect(run(loadOrg(values, { dir, project: "fleet2" }))).toBe("Org rule for pruett.\n\n# Rules for project fleet2\n\nNo deploys on Fridays.")
    })
  })
})

describe("launching", () => {
  test("the skills plugin holds only the listed skills this machine has; the rest are reported", () => {
    withOrg({ "skills/house-style/SKILL.md": "---\nname: house-style\n---\nx" }, (dir, repo) => {
      const plugin = join(repo, ".agent", "p", "skills-plugin")
      const { missing } = run(writeSkillsPlugin(plugin, ["house-style", "no-such-skill"], dir))
      expect(missing).toEqual(["no-such-skill"])
      expect(readlinkSync(join(plugin, "skills", "house-style"))).toBe(join(dir, "skills", "house-style"))
      expect(existsSync(join(plugin, ".claude-plugin", "plugin.json"))).toBe(true)
    })
  })

  test("claude gets the plugin, its own settings only, denied tools and effort; metadata becomes env", () => {
    withOrg({}, (_dir, repo) => {
      const role = { ...run(resolveRole("implementer", values)), skills: [], tools_denied: ["WebFetch"], effort: "high" as const, metadata: { team: "web" } }
      const launch = run(planLaunch({ role, prompt: "go", labels: {}, exe: { claude: "claude", codex: "codex" }, repo, profile: "p" }))
      expect(launch.argv).toEqual([
        "claude", "--model", "claude-opus-5-5", "--permission-mode", "auto", "--output-format", "stream-json", "--verbose",
        "--setting-sources", "project,local", "--strict-mcp-config", "--plugin-dir", join(repo, ".agent", "p", "skills-plugin"),
        "--disallowedTools", "WebFetch", "--effort", "high", "-p", "go",
      ])
      expect(launch.env).toEqual({ AGENT_META_TEAM: "web", AGENT_LABELS: '{"team":"web"}' })
    })
    withOrg({}, (_dir, repo) => {
      const role = run(resolveRole("implementer", values))
      const exe = { claude: "claude", codex: "codex", claudeConfigDir: "/agents/claude" }
      expect(run(planLaunch({ role, prompt: "go", labels: {}, exe, repo, profile: "p" })).env.CLAUDE_CONFIG_DIR).toBe("/agents/claude")
      const reviewer = run(resolveRole("reviewer", values))
      expect(run(planLaunch({ role: reviewer, prompt: "go", labels: {}, exe, repo, profile: "p" })).env.CLAUDE_CONFIG_DIR).toBeUndefined()
    })
    expect(metadataEnv({})).toEqual({})
    expect(launchArgv({ kind: "codex", model: "g" }, "go", { claude: "c", codex: "x" }, { effort: "high" }).includes("--effort")).toBe(false)
  })
})
