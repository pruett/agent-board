/**
 * Skill stub management (`agent-board skill setup|status|remove|show`), mirroring `rex skill`.
 * Installs the `agent-board` skill and the five `phase-*` skills; every stub prints its guide from this CLI.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { guides, phaseDocs, skillDoc } from "../assets.ts"
import { Refused, Usage } from "../errors.ts"
import { jsonFlag, printJson } from "../io.ts"

export const SKILL_NAME = "agent-board"
export const STUB_VERSION = "1"
const STUB_MARKER = /^\s*agent-board-stub:\s*["']?(\d+)["']?\s*$/m
const claudeRelativeLink = (name: string) => `../../.agents/skills/${name}`

const extractDescription = (doc: string): string => {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(doc)
  const line = fm?.[1]?.match(/^description:\s*(.+)$/m)?.[1]?.trim()
  return line ?? '"Control and work on Agent Board via the `agent-board` CLI or MCP gateway."'
}

export const skillStub = (doc: string = skillDoc): string =>
  [
    "---",
    `name: ${SKILL_NAME}`,
    `description: ${extractDescription(doc)}`,
    "metadata:",
    `  agent-board-stub: "${STUB_VERSION}"`,
    "---",
    `<!-- Installed by "agent-board skill setup". Remove it with "agent-board skill remove". -->`,
    "",
    "Run `agent-board skill show` (or `agent-board --skill`) and follow the guide it prints. The guide comes from",
    "the installed `agent-board` CLI, so it describes the commands available in that version.",
    "",
    "If `agent-board` is not on `PATH` and you are connected via MCP (`/mcp`), use the `agent-board` MCP tools",
    "directly (`inbox`, `claim`, `thread`, `prd_show`, `rules_show`, `done`, `fail`, `ask`, `request`, `plan_*`, `project_*`).",
    "",
  ].join("\n")

/** A phase skill is typed by the user, never picked by the model; the stub keeps that flag and Codex's twin of it. */
export const phaseStub = (name: string, doc: string): string =>
  [
    "---",
    `name: ${name}`,
    `description: ${extractDescription(doc)}`,
    "disable-model-invocation: true",
    "metadata:",
    `  agent-board-stub: "${STUB_VERSION}"`,
    "---",
    `<!-- Installed by "agent-board skill setup". Remove it with "agent-board skill remove". -->`,
    "",
    `Run \`agent-board skill show ${name}\` and follow the guide it prints. The user's message is the guide's input.`,
    "The guide comes from the installed `agent-board` CLI, so every harness and cloud bot reads the same text.",
    "",
  ].join("\n")

const CODEX_NO_IMPLICIT = "policy:\n  allow_implicit_invocation: false\n"

/** One skill folder this command owns: its name, its `SKILL.md`, and any other file in the folder. */
interface ManagedSkill {
  readonly name: string
  readonly stub: string
  readonly files: ReadonlyArray<readonly [path: string, content: string]>
}

export const managedSkills = (): ReadonlyArray<ManagedSkill> => [
  { name: SKILL_NAME, stub: skillStub(), files: [] },
  ...phaseDocs.map(([name, doc]) => ({ name, stub: phaseStub(name, doc), files: [["agents/openai.yaml", CODEX_NO_IMPLICIT] as const] })),
]

const writeSkill = (dir: string, skill: ManagedSkill): void => {
  for (const [path, content] of [["SKILL.md", skill.stub] as const, ...skill.files]) {
    const file = join(dir, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content, "utf8")
  }
}

export const agentNames = ["claude", "codex", "opencode", "pi", "shared"] as const
export type AgentName = (typeof agentNames)[number]

interface AgentSpec {
  readonly id: AgentName
  readonly label: string
  readonly detect: (root: string, project: boolean) => boolean
  readonly skillDir: (root: string, name: string) => string
}

const sharedSkillDir = (root: string, name: string) => join(root, ".agents", "skills", name)
const claudeSkillDir = (root: string, name: string) => join(root, ".claude", "skills", name)

const AGENTS: ReadonlyArray<AgentSpec> = [
  { id: "claude", label: "Claude Code", detect: (r) => existsSync(join(r, ".claude")), skillDir: claudeSkillDir },
  { id: "codex", label: "Codex", detect: (r) => existsSync(join(r, ".codex")), skillDir: sharedSkillDir },
  {
    id: "opencode",
    label: "OpenCode",
    detect: (r, project) => existsSync(project ? join(r, ".opencode") : join(r, ".config", "opencode")),
    skillDir: sharedSkillDir,
  },
  { id: "pi", label: "Pi", detect: (r) => existsSync(join(r, ".pi")), skillDir: sharedSkillDir },
  { id: "shared", label: "Shared (.agents)", detect: (r) => existsSync(join(r, ".agents")), skillDir: sharedSkillDir },
]

export type SkillState = "current" | "outdated" | "missing" | "conflict"
export type SetupAction = "installed" | "linked" | "updated" | "current" | "conflict"
export type RemoveAction = "removed" | "absent" | "conflict"

const shortenPath = (p: string, home: string): string => (p === home ? "~" : p.startsWith(`${home}/`) ? `~/${p.slice(home.length + 1)}` : p)

const safeRealpath = (p: string): string | undefined => {
  try { return realpathSync(p) } catch { return undefined }
}

const isSymlink = (p: string): boolean => {
  try { return lstatSync(p).isSymbolicLink() } catch { return false }
}

const inspectSkillDir = (dir: string, expectedStub: string): SkillState => {
  const file = join(dir, "SKILL.md")
  if (!existsSync(file)) {
    return existsSync(dir) || isSymlink(dir) ? "conflict" : "missing"
  }
  const content = readFileSync(file, "utf8")
  if (content === expectedStub) return "current"
  if (STUB_MARKER.test(content)) return "outdated"
  return "conflict"
}

const parseAgents = Effect.fnUntraced(function*(raw: ReadonlyArray<string>): Effect.fn.Return<ReadonlyArray<AgentName>, Usage> {
  const out: Array<AgentName> = []
  for (const name of raw) {
    const lower = name.toLowerCase()
    if (!(agentNames as ReadonlyArray<string>).includes(lower)) {
      return yield* new Usage({ message: `unknown --agent "${name}": choose from ${agentNames.join(", ")}` })
    }
    if (!out.includes(lower as AgentName)) out.push(lower as AgentName)
  }
  return out
})

const baseRoot = (project: boolean, env: Record<string, string | undefined> = process.env): { readonly root: string; readonly home: string } => {
  const home = env.HOME || homedir()
  return { root: project ? process.cwd() : home, home }
}

interface Target {
  readonly skill: ManagedSkill
  readonly agents: ReadonlyArray<AgentSpec>
  readonly dir: string
  readonly preferLinkToShared: boolean
}

const resolveTargets = (
  root: string,
  project: boolean,
  explicit: ReadonlyArray<AgentName>,
  skill: ManagedSkill,
): ReadonlyArray<Target> => {
  const name = skill.name
  const selected =
    explicit.length > 0
      ? AGENTS.filter((a) => explicit.includes(a.id))
      : AGENTS.filter((a) => a.detect(root, project))
  const list = selected.length > 0 ? selected : [AGENTS.find((a) => a.id === "shared")!]
  // Always ensure shared is present when no explicit --agent filter was given (so Codex/Pi/Agy/dotfiles get it too)
  const withShared =
    explicit.length === 0 && !list.some((a) => a.skillDir(root, name) === sharedSkillDir(root, name))
      ? [...list, AGENTS.find((a) => a.id === "shared")!]
      : list

  const hasShared = withShared.some((a) => a.skillDir(root, name) === sharedSkillDir(root, name))
  const byDir = new Map<string, Array<AgentSpec>>()
  for (const agent of withShared) {
    const dir = agent.skillDir(root, name)
    const group = byDir.get(dir) ?? []
    group.push(agent)
    byDir.set(dir, group)
  }

  // Write shared first so any relative Claude symlink resolves immediately
  const entries = [...byDir.entries()].sort(([a], [b]) => (a === sharedSkillDir(root, name) ? -1 : b === sharedSkillDir(root, name) ? 1 : a.localeCompare(b)))
  return entries.map(([dir, agents]) => ({
    skill,
    agents,
    dir,
    preferLinkToShared: hasShared && dir === claudeSkillDir(root, name),
  }))
}

const applySetup = (
  target: Target,
  sharedDir: string,
  options: { readonly dryRun: boolean; readonly force: boolean },
): SetupAction => {
  const { dir, preferLinkToShared, skill } = target
  const expectedStub = skill.stub
  const CLAUDE_RELATIVE_LINK = claudeRelativeLink(skill.name)
  const { dryRun, force } = options

  if (preferLinkToShared) {
    if (isSymlink(dir)) {
      const linkTarget = readlinkSync(dir)
      const resolvedLink = safeRealpath(dir)
      const resolvedShared = safeRealpath(sharedDir)
      if (linkTarget === CLAUDE_RELATIVE_LINK || (resolvedLink && resolvedShared && resolvedLink === resolvedShared)) {
        return "current"
      }
      if (!force) return "conflict"
      if (!dryRun) {
        rmSync(dir, { force: true })
        symlinkSync(CLAUDE_RELATIVE_LINK, dir)
      }
      return "linked"
    }
    if (!existsSync(dir)) {
      if (!dryRun) {
        mkdirSync(dirname(dir), { recursive: true })
        symlinkSync(CLAUDE_RELATIVE_LINK, dir)
      }
      return "linked"
    }
    // Existing real directory at .claude/skills/agent-board
    const state = inspectSkillDir(dir, expectedStub)
    if (state === "current") return "current"
    if (state === "conflict" && !force) return "conflict"
    if (!dryRun) writeSkill(dir, skill)
    return "updated"
  }

  const state = inspectSkillDir(dir, expectedStub)
  if (state === "current") return "current"
  if (state === "conflict" && !force) return "conflict"
  if (!dryRun) writeSkill(dir, skill)
  return state === "missing" ? "installed" : "updated"
}

const applyRemove = (
  target: Target,
  sharedDir: string,
  options: { readonly dryRun: boolean; readonly force: boolean },
): RemoveAction => {
  const { dir, skill } = target
  const expectedStub = skill.stub
  const CLAUDE_RELATIVE_LINK = claudeRelativeLink(skill.name)
  const { dryRun, force } = options
  if (isSymlink(dir)) {
    const linkTarget = readlinkSync(dir)
    const resolvedLink = safeRealpath(dir)
    const resolvedShared = safeRealpath(sharedDir)
    const isManagedLink =
      linkTarget === CLAUDE_RELATIVE_LINK ||
      (resolvedLink !== undefined && resolvedShared !== undefined && resolvedLink === resolvedShared) ||
      resolve(dirname(dir), linkTarget) === resolve(sharedDir)
    if (!isManagedLink && !force) return "conflict"
    if (!dryRun) rmSync(dir, { force: true })
    return "removed"
  }
  if (!existsSync(dir)) return "absent"
  const state = inspectSkillDir(dir, expectedStub)
  if (state === "conflict" && !force) return "conflict"
  if (!dryRun) rmSync(dir, { recursive: true, force: true })
  return "removed"
}

const agentFlag = Flag.String("agent").pipe(
  Flag.withDescription(`Target agent (${agentNames.join(", ")}; repeatable)`),
  Flag.between(0, 8),
)
const projectScopeFlag = Flag.Boolean("project").pipe(
  Flag.withDescription("Target the current repository instead of your account"),
  Flag.withDefault(false),
)
const dryRunFlag = Flag.Boolean("dry-run").pipe(
  Flag.withDescription("Report what would change without modifying files"),
  Flag.withDefault(false),
)
const forceFlag = Flag.Boolean("force").pipe(
  Flag.withDescription("Overwrite or remove an existing unmanaged skill of the same name"),
  Flag.withDefault(false),
)

const skillShow = Command.make(
  "show",
  { name: Argument.String("name").pipe(Argument.withDescription(`Guide to print (${[...guides.keys()].join(", ")}); default agent-board`), Argument.optional) },
  Effect.fn(function*({ name }) {
    const key = Option.getOrElse(name, () => SKILL_NAME)
    const doc = guides.get(key)
    if (doc === undefined) return yield* new Usage({ message: `unknown guide "${key}": choose from ${[...guides.keys()].join(", ")}` })
    yield* Console.log(doc.trimEnd())
  }),
).pipe(Command.withDescription("Print a skill guide embedded in this CLI: the Agent Board skill, or one phase"))

const skillStatus = Command.make(
  "status",
  { project: projectScopeFlag, json: jsonFlag },
  Effect.fn(function*({ project, json }) {
    const { root, home } = baseRoot(project)
    const detected = AGENTS.filter((a) => a.detect(root, project))
    const list = detected.length > 0 ? detected : [AGENTS.find((a) => a.id === "shared")!]
    const rows = list.flatMap((a) =>
      managedSkills().map((skill) => {
        const dir = a.skillDir(root, skill.name)
        return {
          agent: a.id,
          label: a.label,
          skill: skill.name,
          state: inspectSkillDir(dir, skill.stub),
          path: shortenPath(dir, home),
        }
      }),
    )
    if (json) return yield* printJson(rows)
    for (const a of list) {
      yield* Console.log(`${a.label}`)
      for (const r of rows.filter((row) => row.agent === a.id)) yield* Console.log(`  ${r.state.padEnd(10)} ${r.path}`)
    }
  }),
).pipe(Command.withDescription("Report whether the Agent Board and phase skill stubs are installed"))

const skillSetup = Command.make(
  "setup",
  { agent: agentFlag, project: projectScopeFlag, dryRun: dryRunFlag, force: forceFlag, json: jsonFlag },
  Effect.fn(function*({ agent, project, dryRun, force, json }) {
    const explicit = yield* parseAgents(agent)
    const { root, home } = baseRoot(project)
    const results = managedSkills().flatMap((skill) =>
      resolveTargets(root, project, explicit, skill).map((t) => ({
        skill: skill.name,
        agents: t.agents.map((a) => a.id),
        action: applySetup(t, sharedSkillDir(root, skill.name), { dryRun, force }),
        path: shortenPath(t.dir, home),
      })),
    )
    if (json) {
      yield* printJson({ dryRun, results })
    } else {
      for (const r of results) {
        const prefix = dryRun ? "[dry-run] " : ""
        yield* Console.log(`${prefix}${r.action.padEnd(10)} ${r.path} (${r.agents.join(", ")})`)
      }
    }
    const conflicts = results.filter((r) => r.action === "conflict")
    if (conflicts.length > 0) {
      return yield* new Refused({
        reason: "Conflict",
        message: `an unmanaged skill already exists at ${conflicts.map((r) => r.path).join(", ")}; pass --force to replace it`,
      })
    }
  }),
).pipe(Command.withDescription("Install or update the Agent Board and phase skill stubs for coding harnesses"))

const skillRemove = Command.make(
  "remove",
  { agent: agentFlag, project: projectScopeFlag, dryRun: dryRunFlag, force: forceFlag, json: jsonFlag },
  Effect.fn(function*({ agent, project, dryRun, force, json }) {
    const explicit = yield* parseAgents(agent)
    const { root, home } = baseRoot(project)
    const results = managedSkills().flatMap((skill) =>
      // Remove Claude symlink before shared dir so realpath checks work cleanly
      [...resolveTargets(root, project, explicit, skill)].reverse().map((t) => ({
        skill: skill.name,
        agents: t.agents.map((a) => a.id),
        action: applyRemove(t, sharedSkillDir(root, skill.name), { dryRun, force }),
        path: shortenPath(t.dir, home),
      })),
    )
    if (json) {
      yield* printJson({ dryRun, results })
    } else {
      for (const r of results) {
        const prefix = dryRun ? "[dry-run] " : ""
        yield* Console.log(`${prefix}${r.action.padEnd(10)} ${r.path} (${r.agents.join(", ")})`)
      }
    }
    const conflicts = results.filter((r) => r.action === "conflict")
    if (conflicts.length > 0) {
      return yield* new Refused({
        reason: "Conflict",
        message: `refusing to remove an unmanaged skill at ${conflicts.map((r) => r.path).join(", ")}; pass --force to remove it`,
      })
    }
  }),
).pipe(Command.withDescription("Remove the Agent Board and phase skill stubs from coding harnesses"))

export const skillCmd = Command.make("skill").pipe(
  Command.withDescription("Install, inspect, or remove the Agent Board and phase skills for coding harnesses"),
  Command.withSubcommands([skillSetup, skillStatus, skillRemove, skillShow]),
)
