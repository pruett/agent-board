/**
 * Turns a resolved role into what the Launcher runs: the argv, the extra environment, and the
 * plugin folder that carries the role's skills.
 */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { findSkill, OrgError, orgDir, type ResolvedRole } from "./org.ts"
import { agentFor, type AgentChoice, type Executables, launchArgv } from "./roles.ts"

export interface Launch {
  readonly argv: Array<string>
  readonly env: Record<string, string>
  readonly agent: AgentChoice
  /** Skills the role lists that this machine doesn't have: left out, and worth a log line. */
  readonly missingSkills: ReadonlyArray<string>
}

/**
 * The environment the agent gets from the role's metadata: `AGENT_META_<KEY>` per key, and
 * `AGENT_LABELS` (JSON), which `bun run vb` adds as labels to each post, reply and task it creates.
 */
export const metadataEnv = (metadata: Readonly<Record<string, string>>): Record<string, string> => {
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(metadata).map(([key, value]) => [`AGENT_META_${key.toUpperCase()}`, value]),
  )
  if (Object.keys(metadata).length > 0) env.AGENT_LABELS = JSON.stringify(metadata)
  return env
}

/**
 * Writes `dir` as a Claude plugin holding exactly the `skills` this machine has (links to each
 * skill's folder), replacing what was there. A skill found nowhere is left out, not fatal: the agent
 * still runs, and the caller logs it.
 */
export const writeSkillsPlugin = (dir: string, skills: ReadonlyArray<string>, org: string = orgDir) =>
  Effect.gen(function*() {
    const found: Array<[string, string]> = []
    const missing: Array<string> = []
    for (const name of skills) {
      const path = findSkill(name, org)
      if (path === undefined) missing.push(name)
      else found.push([name, path])
    }
    yield* Effect.try({
      try: () => {
        rmSync(dir, { recursive: true, force: true })
        mkdirSync(join(dir, ".claude-plugin"), { recursive: true })
        mkdirSync(join(dir, "skills"))
        writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "role-skills", version: "0.0.0" }))
        for (const [name, path] of found) symlinkSync(path, join(dir, "skills", name))
      },
      catch: (cause) => new OrgError({ file: dir, message: `can't write the skills plugin: ${String(cause)}` }),
    })
    return { dir, missing }
  })

/**
 * What to run for one prompt. A claude agent gets the role's skills (and only those) through a plugin
 * folder under `.agent/<profile>/`, its denied tools and effort; any agent gets the metadata env.
 */
export const planLaunch = (options: {
  readonly role: ResolvedRole
  readonly prompt: string
  readonly labels: Readonly<Record<string, string>>
  readonly exe: Executables
  readonly repo: string
  readonly profile: string
}) =>
  Effect.gen(function*() {
    const agent = agentFor(options.role, options.labels)
    const plugin = agent.kind === "claude"
      ? yield* writeSkillsPlugin(join(options.repo, ".agent", options.profile, "skills-plugin"), options.role.skills)
      : undefined
    const pluginDir = plugin?.dir
    const argv = launchArgv(agent, options.prompt, options.exe, {
      ...(pluginDir === undefined ? {} : { pluginDir }),
      toolsDenied: options.role.tools_denied,
      ...(options.role.effort === undefined ? {} : { effort: options.role.effort }),
    })
    const env = {
      ...metadataEnv(options.role.metadata),
      ...(agent.kind === "claude" && options.exe.claudeConfigDir !== undefined ? { CLAUDE_CONFIG_DIR: options.exe.claudeConfigDir } : {}),
    }
    return { argv, env, agent, missingSkills: plugin?.missing ?? [] } satisfies Launch
  })
