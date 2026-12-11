/**
 * Skills, served by the board (docs/design/phases.md, "Access, push and pull"). A skill is a folder
 * with a `SKILL.md`, named by its folder. Two sources, in this order (the first of a name wins):
 *
 *     phases/<phase>/skills/<skill>/SKILL.md     shipped with a phase (packages/cli/phases/), the
 *                                                machine's (~/.config/agent-board/phases/) over them
 *     <repo>/.agents/skills/<skill>/SKILL.md     the task repo's; then its .claude/skills
 *
 * `{{skills}}` in a phase prompt lists them (runner prompt.ts); `agent-board skill show <name>` and
 * the gateway's `get_skill` give one's text, and each fetch is logged with its task and skill.
 *
 * Reads are synchronous: the runner's prompt is a pure function of what was read, and a skill
 * folder is a few small files.
 */
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join, sep } from "node:path"
import { type Skill, uniqueSkills } from "@agent-board/runner"

/** A skill's name: its folder's, letters, digits, `.`, `_` and `-`. */
export const skillNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** Where the shipped phases are on disk, when the CLI runs from its source. */
export const shippedPhasesDir = join(import.meta.dir, "..", "phases")

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** The `key: value` lines of a `---` front matter block, if the text opens with one. */
const frontMatter = (text: string): Readonly<Record<string, string>> => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (match === null) return {}
  const out: Record<string, string> = {}
  for (const line of match[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line)
    if (kv !== null) out[kv[1]!] = kv[2]!.trim().replace(/^(["'])(.*)\1$/, "$2")
  }
  return out
}

/** A skill from its SKILL.md: the description from front matter, else its first line of text. */
export const parseSkill = (name: string, text: string, source: string): Skill => {
  const fm = frontMatter(text)
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")
  const firstLine = body.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "" && !l.startsWith("#")) ?? ""
  return { name, description: (fm.description ?? firstLine).replace(/\s+/g, " ").trim(), text, source }
}

/** Whether `path` is `root` or inside it. */
const within = (root: string, path: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)

/** The real path, or none when it can't be resolved. */
const real = (path: string): string | undefined => {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

/**
 * The skills in a folder of skill folders, by name; none when there is no folder.
 *
 * With `confineTo` (a task repo's skills, which are untrusted) a skill is served from a plain file
 * only: a skill folder or SKILL.md that is a symlink is skipped, and every path must resolve inside
 * `confineTo` (the repo), so a skills folder (or a folder above it) that links elsewhere serves
 * nothing. Text from a repo is never a way to read another file on this machine. Without it (the
 * owner's own sources: the machine's phases, often symlinks into a dotfiles repo, and the shipped
 * ones) symlinks are followed.
 */
export const readSkillsDir = (dir: string, source: string, confineTo?: string): ReadonlyArray<Skill> => {
  if (!isDir(dir)) return []
  const realDir = real(dir)
  if (confineTo !== undefined) {
    const realBase = real(confineTo)
    if (realBase === undefined || realDir === undefined || !within(realBase, realDir)) return []
  }
  let names: Array<string>
  try {
    names = readdirSync(dir).sort()
  } catch {
    return []
  }
  const out: Array<Skill> = []
  for (const name of names) {
    if (!skillNamePattern.test(name)) continue
    const folder = join(dir, name)
    const file = join(folder, "SKILL.md")
    try {
      if (confineTo === undefined) {
        if (!statSync(folder).isDirectory() || !statSync(file).isFile()) continue
        out.push(parseSkill(name, readFileSync(file, "utf8"), source))
        continue
      }
      if (!lstatSync(folder).isDirectory() || !lstatSync(file).isFile()) continue
      const realFile = real(file)
      if (realFile === undefined || realDir === undefined || !within(realDir, realFile)) continue
      out.push(parseSkill(name, readFileSync(realFile, "utf8"), source))
    } catch {
      // A missing or unreadable skill is skipped, never a reason to fail a session.
    }
  }
  return out
}

/** One phase's skills: the machine's (`<configDir>/phases/<phase>/skills`) over the shipped ones. */
export const phaseSkills = (phase: string, configDir: string | undefined, shippedDir: string = shippedPhasesDir): ReadonlyArray<Skill> =>
  [...uniqueSkills([
    ...(configDir === undefined ? [] : readSkillsDir(join(configDir, "phases", phase, "skills"), `phase ${phase} (${configDir})`)),
    ...readSkillsDir(join(shippedDir, phase, "skills"), `phase ${phase}`),
  ])].sort((a, b) => a.name.localeCompare(b.name))

/** The task repo's skills: its `.agents/skills`, then its `.claude/skills`. */
export const repoSkills = (repo: string): ReadonlyArray<Skill> =>
  uniqueSkills([
    ...readSkillsDir(join(repo, ".agents", "skills"), `repo ${repo}`, repo),
    ...readSkillsDir(join(repo, ".claude", "skills"), `repo ${repo}`, repo),
  ])

/** The repo a directory is in: the nearest folder up with a `.git`; the directory itself when none. */
export const repoOf = (dir: string): string => {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at
    if (dirname(at) === at) return dir
  }
}

/** Where to look: the phases in order (the session's own first, when known), and the task repo. */
export interface SkillPlaces {
  readonly configDir?: string | undefined
  readonly phases: ReadonlyArray<string>
  readonly phase?: string | undefined
  readonly repo?: string | undefined
  readonly shippedDir?: string
}

/** Every skill in these places, the first of each name kept: the phases' (the session's phase first), then the repo's. */
export const findSkills = (places: SkillPlaces): ReadonlyArray<Skill> => {
  const order = places.phase === undefined ? places.phases : [places.phase, ...places.phases.filter((p) => p !== places.phase)]
  return uniqueSkills([
    ...order.flatMap((p) => phaseSkills(p, places.configDir, places.shippedDir)),
    ...(places.repo === undefined ? [] : repoSkills(places.repo)),
  ])
}

/** One skill by name, from these places. */
export const findSkill = (name: string, places: SkillPlaces): Skill | undefined => findSkills(places).find((s) => s.name === name)

/** The phase folders under a config dir and the shipped ones, shipped first. */
export const phaseNames = (configDir: string | undefined, shipped: ReadonlyArray<string>): ReadonlyArray<string> => {
  const own = configDir === undefined || !isDir(join(configDir, "phases"))
    ? []
    : readdirSync(join(configDir, "phases")).filter((n) => isDir(join(configDir, "phases", n))).sort()
  return [...shipped, ...own.filter((n) => !shipped.includes(n))]
}

/**
 * The skills the gateway serves (`get_skill`): every phase's, then the project's repo's, which is
 * `repoFor(project)` on the gateway's machine when it has a checkout there. Read on each call, so an
 * edit applies at once.
 */
export const skillLibrary = (o: {
  readonly configDir: string | undefined
  readonly phases: ReadonlyArray<string>
  readonly repoFor: (project: string) => string | undefined
  readonly shippedDir?: string
}) => {
  const places = (project: string | undefined): SkillPlaces => ({
    configDir: o.configDir,
    phases: o.phases,
    repo: project === undefined ? undefined : o.repoFor(project),
    ...(o.shippedDir === undefined ? {} : { shippedDir: o.shippedDir }),
  })
  return {
    find: (name: string, project: string | undefined) => findSkill(name, places(project)),
    names: (project: string | undefined) => findSkills(places(project)).map((s) => s.name),
  }
}

/** One fetch of a skill, as its log line says it. */
export interface SkillFetch {
  readonly task: string | null
  readonly skill: string
  readonly source: string
  readonly via: "cli" | "gateway"
}

/** Append one JSON line for a fetch to the skills log; a log that can't be written never fails the fetch. */
export const logSkillFetch = (path: string, fetch: SkillFetch, now: Date = new Date()): void => {
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, JSON.stringify({ time: now.toISOString(), ...fetch }) + "\n")
  } catch {
    // The fetch still answers.
  }
}
