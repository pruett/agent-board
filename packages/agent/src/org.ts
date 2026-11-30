/**
 * The organization's files (`org/` at the repo root) and how a role's settings resolve.
 *
 * Each setting comes from the first place that sets it:
 *   org/projects/<project>/roles/<role>.md   (optional, per project)
 *   org/roles/<role>.md                      (required: what the role is)
 *   org/defaults.yaml                        (optional, every role)
 *   `builtin` below                          (always there, so a launch never lacks a setting)
 * `metadata` merges key by key instead (nearer wins per key). A project file's body is added after
 * the role's instructions. A bad value anywhere stops the launch, naming the file.
 */
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, normalize } from "node:path"
import { Effect, Schema } from "effect"

/** `org/` in this repo, next to the code that reads it. */
export const orgDir = join(import.meta.dir, "..", "..", "..", "org")

/** Label keys the message kinds use (see @board/messages): metadata may not take them over. */
const reservedLabels = new Set(["msg", "intent", "project", "due", "goal", "ask", "outcome", "role", "type", "risk", "kind"])

const MetaKey = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]*$/))
const RepoPath = Schema.String.check(Schema.isPattern(/^(?!\/)(?!.*\.\.)[\w./-]+$/))

/** What any level may set; every field optional. */
export const RoleSettings = Schema.Struct({
  /** The coding agent that runs the role. */
  agent: Schema.optionalKey(Schema.Literals(["claude", "codex"])),
  model: Schema.optionalKey(Schema.String),
  /** A different model for tasks of a type, e.g. `design: claude-fable-5-1`. */
  models_by_type: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** The only skills the agent can load (claude): from `org/skills/<name>`, else `~/.claude/skills/<name>`. */
  skills: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Repo files added to the prompt after the instructions. */
  context: Schema.optionalKey(Schema.Array(RepoPath)),
  /** Your own key/values: `{{meta.<key>}}` in instructions, `AGENT_META_<KEY>` in the agent's env, and labels on what it posts. */
  metadata: Schema.optionalKey(Schema.Record(MetaKey, Schema.String)),
  /** Tools the agent may not use (claude). */
  tools_denied: Schema.optionalKey(Schema.Array(Schema.String)),
  /** How hard the agent thinks (claude). */
  effort: Schema.optionalKey(Schema.Literals(["low", "medium", "high", "xhigh", "max"])),
})
export type RoleSettings = typeof RoleSettings.Type

/** A role file's frontmatter: who the role is, plus any settings. */
export const RoleMeta = Schema.Struct({
  ...RoleSettings.fields,
  role: Schema.String,
  answers_to: Schema.Literals(["owner", "orchestrator", "lead"]),
})
export type RoleMeta = typeof RoleMeta.Type

/** The fallback under every file: a plain claude agent with nothing extra. */
export const builtin = {
  agent: "claude",
  model: "claude-opus-5-5",
  models_by_type: {},
  skills: [],
  context: [],
  metadata: {},
  tools_denied: [],
} as const satisfies RoleSettings

/** A role with every setting resolved, its instructions filled, and the files they came from. */
export interface ResolvedRole {
  readonly role: string
  readonly answers_to: RoleMeta["answers_to"]
  readonly agent: "claude" | "codex"
  readonly model: string
  readonly models_by_type: Readonly<Record<string, string>>
  readonly skills: ReadonlyArray<string>
  readonly context: ReadonlyArray<string>
  readonly metadata: Readonly<Record<string, string>>
  readonly tools_denied: ReadonlyArray<string>
  readonly effort?: RoleSettings["effort"]
  /** The role's instructions, then the project's additions, then each context file. */
  readonly instructions: string
  /** The files read, nearest first. */
  readonly sources: ReadonlyArray<string>
}

export class OrgError extends Schema.TaggedError<OrgError>()("OrgError", {
  file: Schema.String,
  message: Schema.String,
}) {}

/** Sync on purpose: these are small local files, and a launch reads them without yielding to the clock. */
const read = (file: string) =>
  Effect.try({
    try: () => readFileSync(file, "utf8"),
    catch: (cause) => new OrgError({ file, message: `can't read: ${String(cause)}` }),
  })

const parseYaml = (file: string, text: string) =>
  Effect.try({
    try: () => (Bun.YAML.parse(text) ?? {}) as unknown,
    catch: (cause) => new OrgError({ file, message: `bad YAML: ${String(cause)}` }),
  })

/** Splits `---\nyaml\n---\nbody`; a file without frontmatter is an error. */
const frontmatter = (file: string, text: string) => {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)
  return match === null
    ? Effect.fail(new OrgError({ file, message: "no frontmatter (--- yaml --- body)" }))
    : parseYaml(file, match[1]!).pipe(Effect.map((yaml) => ({ yaml, body: match[2]!.trim() })))
}

const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, file: string) => (input: unknown) =>
  Schema.decodeUnknownEffect(schema)(input).pipe(Effect.mapError((e) => new OrgError({ file, message: `frontmatter: ${e.message}` })))

/** Fills `{{name}}` and `{{meta.key}}` from `values`; a placeholder with no value is an error, so a typo stops the launch. */
export const fill = (file: string, template: string, values: Readonly<Record<string, string>>) =>
  Effect.gen(function*() {
    const missing = [...template.matchAll(/\{\{([\w.]+)\}\}/g)].map((m) => m[1]!).filter((name) => values[name] === undefined)
    if (missing.length > 0) return yield* new OrgError({ file, message: `no value for {{${[...new Set(missing)].join("}}, {{")}}}` })
    return template.replace(/\{\{([\w.]+)\}\}/g, (_, name: string) => values[name]!)
  })

/**
 * The rules an agent follows, filled: `org/org.md` (every project), then for a project its
 * `org/projects/<project>/rules.md` when there is one: the base rules, changed by PR. The owner's own rules
 * are on the board (`msg=rule`), read per launch (`liveRules` in prompt.ts).
 */
export const loadOrg = Effect.fnUntraced(function*(
  values: Readonly<Record<string, string>>,
  options: { readonly project?: string | undefined; readonly dir?: string } = {},
) {
  const dir = options.dir ?? orgDir
  const file = join(dir, "org.md")
  const org = yield* fill(file, (yield* read(file)).trim(), values)
  if (options.project === undefined) return org
  const rulesFile = join(dir, "projects", options.project, "rules.md")
  if (!existsSync(rulesFile)) return org
  return `${org}\n\n# Rules for project ${options.project}\n\n${yield* fill(rulesFile, (yield* read(rulesFile)).trim(), values)}`
})

/** One role file, its frontmatter checked (not yet merged or filled). */
export const loadRoleFile = Effect.fnUntraced(function*(role: string, dir: string = orgDir) {
  const file = join(dir, "roles", `${role}.md`)
  const { yaml, body } = yield* frontmatter(file, yield* read(file))
  const meta = yield* decode(RoleMeta, file)(yaml)
  if (meta.role !== role) return yield* new OrgError({ file, message: `role: ${meta.role}, but the file is ${role}.md` })
  return { file, meta, body }
})

/**
 * A role's settings for a project (or none: the org-wide role), resolved through the levels, with
 * its instructions filled from `values` plus `meta.<key>` for each metadata key.
 */
export const resolveRole = Effect.fnUntraced(function*(
  role: string,
  values: Readonly<Record<string, string>>,
  options: { readonly project?: string | undefined; readonly dir?: string } = {},
) {
  const dir = options.dir ?? orgDir
  const repo = normalize(join(dir, ".."))
  const sources: Array<string> = []

  // Nearest first: project, role file, org defaults.
  const levels: Array<RoleSettings> = []
  let projectBody = ""
  if (options.project !== undefined) {
    const file = join(dir, "projects", options.project, "roles", `${role}.md`)
    if (existsSync(file)) {
      const { yaml, body } = yield* frontmatter(file, yield* read(file))
      levels.push(yield* decode(RoleSettings, file)(yaml))
      projectBody = body
      sources.push(file)
    }
  }
  const roleFile = yield* loadRoleFile(role, dir)
  levels.push(roleFile.meta)
  sources.push(roleFile.file)
  const defaultsFile = join(dir, "defaults.yaml")
  if (existsSync(defaultsFile)) {
    levels.push(yield* parseYaml(defaultsFile, yield* read(defaultsFile)).pipe(Effect.flatMap(decode(RoleSettings, defaultsFile))))
    sources.push(defaultsFile)
  }
  levels.push(builtin)

  const pick = <K extends keyof RoleSettings>(key: K) => levels.find((level) => level[key] !== undefined)?.[key]
  const metadata: Record<string, string> = {}
  for (const level of [...levels].reverse()) Object.assign(metadata, level.metadata ?? {})
  const taken = Object.keys(metadata).filter((key) => reservedLabels.has(key))
  if (taken.length > 0) return yield* new OrgError({ file: sources[0]!, message: `metadata may not use message labels: ${taken.join(", ")}` })

  const filled = { ...values, ...Object.fromEntries(Object.entries(metadata).map(([k, v]) => [`meta.${k}`, v])) }
  const parts = [yield* fill(roleFile.file, roleFile.body, filled)]
  if (projectBody !== "") parts.push(`## In project ${options.project}\n\n${yield* fill(sources[0]!, projectBody, filled)}`)
  const context = pick("context")!
  for (const path of context) {
    const file = normalize(join(repo, path))
    if (isAbsolute(path) || !file.startsWith(repo)) return yield* new OrgError({ file: path, message: "context must be a path inside the repo" })
    parts.push(`## Context: ${path}\n\n${(yield* read(file)).trim()}`)
  }

  const effort = pick("effort")
  return {
    role,
    answers_to: roleFile.meta.answers_to,
    agent: pick("agent")!,
    model: pick("model")!,
    models_by_type: pick("models_by_type")!,
    skills: pick("skills")!,
    context,
    metadata,
    tools_denied: pick("tools_denied")!,
    ...(effort === undefined ? {} : { effort }),
    instructions: parts.join("\n\n"),
    sources,
  } satisfies ResolvedRole
})

/** Where a skill comes from: the repo's `org/skills/<name>` first (it travels with the repo), then this machine's `~/.claude/skills/<name>`. */
export const findSkill = (name: string, dir: string = orgDir): string | undefined =>
  [join(dir, "skills", name), join(homedir(), ".claude", "skills", name)].find((path) => existsSync(join(path, "SKILL.md")))
