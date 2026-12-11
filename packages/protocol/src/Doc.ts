/**
 * Board documents: a project's PRD (`context/<project>`, key `prd`), one PRD per request in that
 * project (same channel, key `prd:<request id>`; docs/adr/0001-per-request-prd.md) and one org
 * rules doc (`context/org`, key `rules`). Each is a markdown string whose sections are headings (`## Goal`);
 * these pure functions read and extend them. Storage and versions are in EntriesLive.
 */
import { Schema } from "effect"
import { TaskId } from "./Board.ts"
import type { Scope } from "./Entries.ts"

/** The documents: a project's PRD (`prd`), one request's PRD (`prd:<request id>`), the org's rules. */
export const DocKey = Schema.Union([Schema.Literals(["prd", "rules"]), Schema.TemplateLiteral(["prd:", TaskId])])
export type DocKey = typeof DocKey.Type

/** The document a scope holds: the org's rules, a request's PRD, or the project's PRD. */
export const docKeyOf = (scope: Scope): DocKey =>
  scope === "org" ? "rules" : scope.request === undefined ? "prd" : `prd:${scope.request}`

/** How a notice or message names a document: "PRD", "Rules". */
export const docTitle = (key: DocKey): string => (key === "rules" ? "Rules" : "PRD")

/** The command that shows a document: `rules show`, `prd show`, `prd show --request <id>`. */
export const docShowCommand = (key: DocKey): string =>
  key === "rules" ? "rules show" : key === "prd" ? "prd show" : `prd show --request ${key.slice("prd:".length)}`

/** The notice a write posts to each running task: "PRD v3 → v4: <reason>". */
export const docNotice = (key: DocKey, from: number, to: number, reason: string): string =>
  `${docTitle(key)} v${from} → v${to}: ${reason}`

const heading = /^(#{1,6})\s+(.*?)\s*$/

/** A section's name as written in its heading, compared without case, `*` marks or trailing colon. */
const sectionName = (raw: string): string => raw.replace(/[*:]/g, "").trim().toLowerCase()

/** The lines of a section's body (between its heading and the next heading at its level or above), or none. */
export const sectionRange = (lines: ReadonlyArray<string>, name: string): { start: number; end: number } | undefined => {
  const want = sectionName(name)
  for (let i = 0; i < lines.length; i++) {
    const h = heading.exec(lines[i]!)
    if (h === null || sectionName(h[2]!) !== want) continue
    const level = h[1]!.length
    let end = i + 1
    while (end < lines.length) {
      const next = heading.exec(lines[end]!)
      if (next !== null && next[1]!.length <= level) break
      end++
    }
    return { start: i + 1, end }
  }
  return undefined
}

/**
 * A section's text, trimmed: the body under its heading (`## Goal`), else the rest of a
 * `Goal: …` line. None when the document has no such section.
 */
export const docSection = (text: string, name: string): string | undefined => {
  const lines = text.split("\n")
  const range = sectionRange(lines, name)
  if (range !== undefined) {
    const body = lines.slice(range.start, range.end).join("\n").trim()
    return body === "" ? undefined : body
  }
  const want = sectionName(name)
  for (const line of lines) {
    const m = /^\s*[-*]?\s*\**([A-Za-z ]+?)\**\s*\*?\s*:\s*(.+)$/.exec(line)
    if (m !== null && sectionName(m[1]!) === want && m[2]!.trim() !== "") return m[2]!.trim()
  }
  return undefined
}

/**
 * The document with `addition` at the end of a section's body; a section it lacks is added at the
 * end as `## <section>`.
 */
export const appendToSection = (text: string, section: string, addition: string): string => {
  const add = addition.trim()
  const lines = text === "" ? [] : text.replace(/\n+$/, "").split("\n")
  const range = sectionRange(lines, section)
  if (range === undefined) {
    const head = lines.length === 0 ? [] : [...lines, ""]
    return [...head, `## ${section}`, "", add, ""].join("\n")
  }
  // After the section's last non-blank line, keeping the blank lines before the next heading.
  let at = range.end
  while (at > range.start && lines[at - 1]!.trim() === "") at--
  const before = lines.slice(0, at)
  if (at === range.start) before.push("")
  return [...before, add, ...lines.slice(at), ...(at === lines.length ? [""] : [])].join("\n")
}

/** The first non-blank line of a text, cut to `max` characters. */
const firstLine = (text: string, max: number): string => {
  const line = text.split("\n").map((l) => l.replace(/^\s*[-*]\s+/, "").trim()).find((l) => l !== "") ?? ""
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** A PRD's goal: the first line of its Goal section. */
export const prdGoal = (prd: string): string | undefined => {
  const goal = docSection(prd, "Goal")
  return goal === undefined ? undefined : firstLine(goal, 160) || undefined
}

/**
 * A PRD's ticket id, from its Source section: the first ticket-like id there (`LIN-123`, `#1234`),
 * else its first line.
 */
export const prdTicket = (prd: string): string | undefined => {
  const source = docSection(prd, "Source")
  if (source === undefined) return undefined
  const id = /\b[A-Z][A-Z0-9]*-\d+\b/.exec(source)?.[0] ?? /#\d+\b/.exec(source)?.[0]
  return id ?? (firstLine(source, 60) || undefined)
}

/** An open project as Jev reads it: its name, and its PRD's goal and ticket id when it has a PRD. */
export interface OpenProject {
  readonly name: string
  readonly goal?: string
  readonly ticket?: string
}

/** An open project from its name and its PRD's text (empty when it has none). */
export const openProject = (name: string, prd: string): OpenProject => {
  const goal = prdGoal(prd)
  const ticket = prdTicket(prd)
  return { name, ...(goal === undefined ? {} : { goal }), ...(ticket === undefined ? {} : { ticket }) }
}

/** One project's line for Jev: `name: <goal> · <ticket>`, or the name alone without a PRD. */
export const projectLine = (p: OpenProject): string => {
  const about = [p.goal, p.ticket].filter((s): s is string => s !== undefined).join(" · ")
  return about === "" ? p.name : p.goal === undefined ? `${p.name} · ${about}` : `${p.name}: ${about}`
}
