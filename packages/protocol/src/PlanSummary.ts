/**
 * The plan summary: what the owner approves (docs/design/phases.md, "The one human gate"). The
 * board makes it from the project's PRD, never from an agent's words: the goal, the open decisions
 * with their defaults, and a swarm table with one line per row of the PRD's Tasks, each with its
 * files and its build, verify and review agent. Pure functions; ApprovalLive reads and writes the board.
 *
 * Tasks rows: a Markdown table whose header row names its columns, in any order: `id`, `what` and
 * `files` are required, `after`, `agent`, `base` (the branch a row's branch is cut from) and `verify`
 * (the command that verifies its slice) optional. A table may add a `repo` (or `area`) column, which picks
 * the `build.<repo>` route. Without one, a row's area is the `<area>:` prefix of a file
 * (`web:src/app.ts`), else the first folder of a file when a `build.<folder>` route exists.
 *
 * Who does each phase of a row, most specific first: the row's own agent (its `agent` cell, which
 * `approve --agent T2=<agent>` edits; build only) > the route (`[routes]` `build.<repo>` or `build`,
 * `verify`, `review`) > open for any bot to claim.
 */
import { docSection, prdGoal, sectionRange } from "./Doc.ts"
import type { TaskId } from "./Board.ts"
import type { Role } from "./chain.ts"

/** `[routes]` from the config: `<phase> = "<agent>"`, or `<phase>.<area> = "<agent>"`. */
export type Routes = Readonly<Record<string, string | Readonly<Record<string, string>>>>

/** What the board needs from the config to plan a release: the routes and the pipeline's order. */
export interface PlanRoutes {
  readonly routes: Routes
  readonly order: ReadonlyArray<string>
}

/** One row of the PRD's Tasks. */
export interface TaskRow {
  readonly id: string
  readonly what: string
  readonly files: ReadonlyArray<string>
  readonly after: ReadonlyArray<string>
  /** The row's own agent; none when the cell is empty, `-` or `open`. */
  readonly agent?: string
  /** The repo or area that picks a `build.<area>` route. */
  readonly area?: string
  /** The branch or commit the row's branch is cut from (`origin/main`); none: the repo's default branch. */
  readonly base?: string
  /** The command that verifies the row's slice (`pnpm test drawers`). */
  readonly verify?: string
}

/** A decision from the PRD's Decisions section. */
export interface Decision {
  readonly text: string
  readonly default?: string
  readonly blocking: boolean
}

/** One line of the swarm table: a row and the agent for each of its phases (none: open). */
export interface SwarmLine {
  readonly row: TaskRow
  readonly agents: Readonly<Record<string, string | undefined>>
}

/** The plan summary for one project, from its PRD. */
export interface PlanSummary {
  readonly project: string
  /** The request whose PRD this is; absent for the project's PRD. */
  readonly request?: TaskId
  readonly version: number
  readonly goal?: string
  /** The decisions still open, each with its default. */
  readonly decisions: ReadonlyArray<Decision>
  /** The phases each row goes through, in the pipeline's order: `build`, `verify`, `review`. */
  readonly phases: ReadonlyArray<string>
  readonly swarm: ReadonlyArray<SwarmLine>
  /** What keeps the PRD from being approved as it is; empty when it can be. */
  readonly problems: ReadonlyArray<string>
  /** The PRD's `Gate:` line (`prdGate`): `none` lets agents start it with `plan start`. */
  readonly gate: Gate
  /** A missing or unknown Gate (`gateProblems`): it keeps `plan start` from starting the PRD; `approve` does not read it. */
  readonly gateProblems: ReadonlyArray<string>
}

/** The role whose runner takes a phase's task. */
export const phaseRole = (phase: string): Exclude<Role, "owner"> =>
  phase === "plan" || phase === "learn" ? "orchestrator" : phase === "verify" || phase === "review" ? "reviewer" : "implementer"

/** Phases that take the project whole, never one row: plan before the rows, learn after them. */
const projectOnly = ["plan", "learn"]

/**
 * The phases each Tasks row goes through, in the pipeline's order: from build through review; plan
 * and learn are never per row.
 */
export const rowPhases = (order: ReadonlyArray<string>): ReadonlyArray<string> => {
  const start = order.indexOf("build")
  if (start === -1) return ["build"]
  const review = order.indexOf("review")
  return order.slice(start, review >= start ? review + 1 : undefined).filter((p) => !projectOnly.includes(p))
}

/**
 * The phases that close the project once every row's review is done, in the pipeline's order: the
 * project's own review (one task, no row: it merges every row's PR on the owner's yes), then the
 * phases after review (learn). None without a review phase.
 */
export const projectPhases = (order: ReadonlyArray<string>): ReadonlyArray<string> => {
  const review = order.indexOf("review")
  if (review === -1) return []
  return ["review", ...order.slice(review + 1).filter((p) => p !== "plan" && !rowPhases(order).includes(p))]
}

/** The columns a Tasks table must name in its header row; `after`, `agent` and `repo` are optional. */
const requiredColumns = ["id", "what", "files"]

const none = (cell: string) => /^(|-+|—|none|open|n\/a)$/i.test(cell.trim())

const cellsOf = (line: string): ReadonlyArray<string> | undefined => {
  if (!line.includes("|")) return undefined
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "")
  return trimmed.split("|").map((c) => c.trim().replace(/^`(.*)`$/, "$1"))
}

const isSeparator = (cells: ReadonlyArray<string>) => cells.every((c) => /^:?-+:?$/.test(c) || c === "")

const list = (cell: string | undefined, split: RegExp): ReadonlyArray<string> =>
  cell === undefined || none(cell) ? [] : cell.split(split).map((s) => s.trim().replace(/^`|`$/g, "")).filter((s) => s !== "" && !none(s))

/**
 * The Tasks table: its header's columns (by name, in any order), each row's cells with its line
 * index in the whole document, and what is wrong with it. The first table line must be the header,
 * naming at least id, what and files; without one no row is read. A row with an empty id, or one
 * holding a `/`, is a problem.
 */
const tableOf = (prd: string) => {
  const lines = prd.split("\n")
  const range = sectionRange(lines, "Tasks")
  const rows: Array<{ readonly at: number; readonly cells: ReadonlyArray<string> }> = []
  const problems: Array<string> = []
  let columns: ReadonlyArray<string> | undefined
  let leadingPipe = true
  if (range === undefined) return { lines, rows, columns: [], leadingPipe, problems }
  for (let at = range.start; at < range.end; at++) {
    const cells = cellsOf(lines[at]!)
    if (cells === undefined || isSeparator(cells)) continue
    if (columns === undefined) {
      const names = cells.map((c) => c.toLowerCase())
      const missing = requiredColumns.filter((c) => !names.includes(c))
      if (missing.length > 0) {
        problems.push(
          names.includes("id")
            ? `the Tasks table's header has no ${missing.join(", ")} column`
            : "the Tasks table needs a header row naming its columns: | id | what | files | after | agent |",
        )
        return { lines, rows: [], columns: names, leadingPipe, problems }
      }
      columns = names
      leadingPipe = lines[at]!.trim().startsWith("|")
      continue
    }
    if (cells.every((c) => c === "")) continue
    const id = cells[columns.indexOf("id")] ?? ""
    if (id === "") {
      problems.push(`a Tasks row has no id: ${lines[at]!.trim()}`)
      continue
    }
    // A request's rows are told apart by `<request>/<row>` (Closing.ts rowKey), so an id can't hold one.
    if (id.includes("/")) {
      problems.push(`Tasks row id ${id} has a '/': row ids can't contain one (use T1, T2, ...)`)
      continue
    }
    rows.push({ at, cells })
  }
  return { lines, rows, columns: columns ?? [], leadingPipe, problems }
}

/** The PRD's Tasks rows, in order, and what is wrong with the table (no header, a row without an id). */
export const parseTasks = (
  prd: string,
  routes: Routes = {},
): { readonly rows: ReadonlyArray<TaskRow>; readonly problems: ReadonlyArray<string> } => {
  const { rows, columns, problems } = tableOf(prd)
  const col = (name: string) => columns.indexOf(name)
  const buildAreas = typeof routes.build === "object" ? Object.keys(routes.build) : []
  return {
    problems,
    rows: rows.map(({ cells }) => {
      const get = (name: string) => (col(name) === -1 ? undefined : cells[col(name)])
      const rawFiles = list(get("files"), /\s*,\s*|\s+/)
      const named = get("repo") ?? get("area")
      const prefixed = rawFiles.map((f) => /^([a-z0-9][a-z0-9-]*):(?!\/)/i.exec(f)?.[1]).find((a) => a !== undefined)
      const folder = rawFiles.map((f) => f.split("/")[0]!).find((first) => buildAreas.includes(first))
      const area = named !== undefined && !none(named) ? named : prefixed ?? folder
      const agent = get("agent")
      const base = get("base")
      const verify = get("verify")
      return {
        id: get("id")!,
        what: get("what") ?? "",
        files: rawFiles,
        after: list(get("after"), /[,\s]+/),
        ...(agent === undefined || none(agent) ? {} : { agent }),
        ...(area === undefined ? {} : { area }),
        ...(base === undefined || none(base) ? {} : { base }),
        ...(verify === undefined || none(verify) ? {} : { verify }),
      }
    }),
  }
}

/** The route for a phase (and area): `build.<area>`, else a plain `build`; none when no route says. */
export const routeFor = (routes: Routes, phase: string, area?: string): string | undefined => {
  const route = routes[phase]
  if (route === undefined) return undefined
  if (typeof route === "string") return route
  return area === undefined ? undefined : route[area]
}

/** Who does a phase of a row: the row's agent (build only) > the route > open (none). */
export const agentFor = (row: TaskRow, phase: string, routes: Routes): string | undefined =>
  (phase === "build" ? row.agent : undefined) ?? routeFor(routes, phase, row.area)

/**
 * The PRD with one row's agent cell set (an `agent` column is added to a row that lacks one).
 * Undefined when the PRD has no such row.
 */
export const setRowAgent = (prd: string, id: string, agent: string): string | undefined => {
  const { lines, rows, columns, leadingPipe } = tableOf(prd)
  if (columns.length === 0) return undefined
  const col = columns.indexOf("agent") === -1 ? columns.length : columns.indexOf("agent")
  const row = rows.find((r) => r.cells[columns.indexOf("id")] === id)
  if (row === undefined) return undefined
  const cells = [...row.cells]
  while (cells.length <= col) cells.push("")
  cells[col] = agent
  const pipe = lines[row.at]!.trim().startsWith("|") || leadingPipe
  lines[row.at] = pipe ? `| ${cells.join(" | ")} |` : cells.join(" | ")
  return lines.join("\n")
}

/**
 * The open decisions in the PRD's Decisions section: each item (a `-`, `*` or numbered line, with
 * the lines under it), except one marked decided (`decided`, `resolved`, `[x]`). Its default is the
 * text after `default` (to the next `;` or bracket); it blocks when it says so and not "non-blocking".
 */
export const openDecisions = (prd: string): ReadonlyArray<Decision> => {
  const body = docSection(prd, "Decisions")
  if (body === undefined) return []
  const items: Array<string> = []
  for (const line of body.split("\n")) {
    if (/^\s*([-*]|\d+[.)])\s+/.test(line)) items.push(line.replace(/^\s*([-*]|\d+[.)])\s+/, "").trim())
    else if (line.trim() !== "" && items.length > 0) items[items.length - 1] += ` ${line.trim()}`
    else if (line.trim() !== "") items.push(line.trim())
  }
  return items
    .filter((t) => !/^(\[x\]|~~|decided\b|resolved\b|done\b)/i.test(t) && !/^none\b/i.test(t))
    .map((text) => {
      const d = /\bdefault(?:s)?\b\s*(?:[:=-]|is|to)?\s*([^;()]+)/i.exec(text)?.[1]?.trim().replace(/[.,]$/, "")
      const blocking = /\bblock(s|ing)?\b/i.test(text) && !/\b(non-?blocking|not blocking|doesn't block|does not block)\b/i.test(text)
      return { text, ...(d === undefined || d === "" ? {} : { default: d }), blocking }
    })
}

/** Rows in an order where each comes after the rows it names in `after`; with the problems found. */
export const buildOrder = (rows: ReadonlyArray<TaskRow>): { readonly order: ReadonlyArray<TaskRow>; readonly problems: ReadonlyArray<string> } => {
  const problems: Array<string> = []
  const ids = rows.map((r) => r.id)
  for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) problems.push(`Tasks has two rows ${id}`)
  for (const r of rows) {
    for (const a of r.after) if (!ids.includes(a)) problems.push(`${r.id} runs after ${a}, which is not a row of Tasks`)
    if (r.after.includes(r.id)) problems.push(`${r.id} runs after itself`)
  }
  const done = new Set<string>()
  const order: Array<TaskRow> = []
  let left = rows.filter((r, i) => ids.indexOf(r.id) === i)
  while (left.length > 0) {
    const ready = left.filter((r) => r.after.every((a) => done.has(a) || !ids.includes(a)))
    if (ready.length === 0) {
      problems.push(`the after column goes round in a circle: ${left.map((r) => r.id).join(", ")}`)
      break
    }
    for (const r of ready) {
      order.push(r)
      done.add(r.id)
    }
    left = left.filter((r) => !done.has(r.id))
  }
  return { order, problems }
}

/** The actions a plan may not start without the owner's approval; a PRD's `Gate:` line names those it takes. */
export const reservedActions = ["deploy", "secrets", "spending", "delete-remote", "prod-write"] as const
export type ReservedAction = (typeof reservedActions)[number]

/**
 * A PRD's gate (PRD D2): its `Gate:` line (or Gate section's first line), written by the plan.
 * `none`: agents may start it (`plan start`); `gated`: it names reserved actions, so the owner
 * approves it; `missing` and `unknown` (words that are neither) are problems for `plan start`.
 */
export type Gate =
  | { readonly kind: "none" }
  | { readonly kind: "gated"; readonly actions: ReadonlyArray<ReservedAction> }
  | { readonly kind: "missing" }
  | { readonly kind: "unknown"; readonly text: string; readonly words: ReadonlyArray<string> }

const isReserved = (word: string): word is ReservedAction => (reservedActions as ReadonlyArray<string>).includes(word)

/** The PRD's gate. A parenthesis or a dash after the words is a comment: `Gate: none (docs only)`. */
export const prdGate = (prd: string): Gate => {
  const line = docSection(prd, "Gate")?.split("\n")[0]!.trim()
  if (line === undefined || line === "") return { kind: "missing" }
  const words = line
    .replace(/\(.*?\)/g, " ")
    .split(/\s+[—–-]\s+|—/)[0]!
    .replace(/[`*.]/g, " ")
    .split(/[\s,;]+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w !== "" && w !== "and")
  if (words.length === 1 && words[0] === "none") return { kind: "none" }
  if (words.length > 0 && words.every(isReserved)) return { kind: "gated", actions: [...new Set(words.filter(isReserved))] }
  return { kind: "unknown", text: line, words: words.filter((w) => !isReserved(w)) }
}

/** How a gate reads: `none`, the reserved actions, or what it says. */
export const gateText = (gate: Gate): string =>
  gate.kind === "none" ? "none" : gate.kind === "gated" ? gate.actions.join(", ") : gate.kind === "missing" ? "missing" : gate.text

/** Why a gate keeps `plan start` from reading it: a missing line, or words that are neither none nor reserved actions. */
export const gateProblems = (gate: Gate): ReadonlyArray<string> =>
  gate.kind === "missing"
    ? [`the PRD has no Gate line: \`Gate: none\`, or \`Gate:\` and the reserved actions it takes (${reservedActions.join(", ")})`]
    : gate.kind === "unknown"
    ? [`the PRD's Gate says "${gate.text}": not none, and ${gate.words.length === 0 ? "names no reserved action" : `${gate.words.join(", ")} ${gate.words.length === 1 ? "is not a reserved action" : "are not reserved actions"}`} (${reservedActions.join(", ")})`]
    : []

/** The plan summary for a project's PRD (or one request's, with `request`) at a version. */
export const planSummary = (project: string, version: number, prd: string, plan: PlanRoutes, request?: TaskId): PlanSummary => {
  const { rows, problems: tableProblems } = parseTasks(prd, plan.routes)
  const phases = rowPhases(plan.order)
  const { problems } = buildOrder(rows)
  const decisions = openDecisions(prd)
  const goal = prdGoal(prd)
  const gate = prdGate(prd)
  return {
    project,
    ...(request === undefined ? {} : { request }),
    version,
    ...(goal === undefined ? {} : { goal }),
    decisions,
    phases,
    swarm: rows.map((row) => ({ row, agents: Object.fromEntries(phases.map((p) => [p, agentFor(row, p, plan.routes)])) })),
    problems: [
      ...(version === 0
        ? [request === undefined
          ? `${project} has no PRD yet: the plan saves one with prd update`
          : `request #${request} in ${project} has no PRD yet: the plan saves one with prd update --request ${request}`]
        : []),
      ...(version > 0 && goal === undefined ? ["the PRD has no Goal"] : []),
      ...(version > 0 ? tableProblems : []),
      ...(version > 0 && rows.length === 0 && tableProblems.length === 0 ? ["the PRD's Tasks has no rows (id | what | files | after | agent)"] : []),
      ...decisions.filter((d) => d.blocking && d.default === undefined).map((d) => `a blocking decision has no default: ${d.text}`),
      ...problems,
    ],
    gate,
    gateProblems: version > 0 ? gateProblems(gate) : [],
  }
}

/** A table as aligned text columns. */
const table = (head: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> => {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)))
  const line = (cells: ReadonlyArray<string>) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd()
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)]
}

/** The plan summary as the owner reads it (`plan show`). */
export const planText = (r: PlanSummary): string => {
  const swarm = table(
    ["task", "what", "files", ...r.phases, "after"],
    r.swarm.map(({ row, agents }) => [
      row.id,
      row.what.length > 40 ? `${row.what.slice(0, 39)}…` : row.what,
      row.files.join(", ") || "-",
      ...r.phases.map((p) => agents[p] ?? "open"),
      row.after.join(", ") || "-",
    ]),
  )
  const of = r.request === undefined ? r.project : `${r.project} --request ${r.request}`
  return [
    `Plan: ${r.request === undefined ? r.project : `${r.project}, request #${r.request}`} (PRD v${r.version})`,
    "",
    `Goal: ${r.goal ?? "unknown"}`,
    "",
    ...(r.version === 0
      ? []
      : r.gateProblems.length === 0
      ? [`Gate: ${gateText(r.gate)}${r.gate.kind === "none" ? " (agents start it with plan start; no approval needed)" : " (needs the owner's approval)"}`, ""]
      : [`Gate: ${gateText(r.gate)}`, ...r.gateProblems.map((p) => `- ${p}`), ""]),
    "Open decisions (the default holds unless you answer):",
    ...(r.decisions.length === 0
      ? ["- none"]
      : r.decisions.map((d) => `- ${d.text}${d.default === undefined ? "" : ` [default: ${d.default}]`}${d.blocking ? " (blocking)" : ""}`)),
    "",
    "Swarm (open: any bot may claim it):",
    ...swarm,
    "",
    ...(r.problems.length === 0
      ? [`Approve: agent-board approve ${of}  (change an agent: --agent ${r.swarm[0]?.row.id ?? "T1"}=<agent>)`]
      : ["Not ready to approve:", ...r.problems.map((p) => `- ${p}`)]),
  ].join("\n")
}

/**
 * A row as a build task's brief: `T1 | what | files | after | agent`, the line the build prompt reads;
 * then `base` and `verify` cells (`-` when empty) when the row has either.
 */
export const rowLine = (row: TaskRow, agent: string | undefined): string =>
  [
    row.id,
    row.what,
    row.files.join(", ") || "-",
    row.after.join(", ") || "-",
    agent ?? "open",
    ...(row.base === undefined && row.verify === undefined ? [] : [row.base ?? "-", row.verify ?? "-"]),
  ].join(" | ")

/** The `ab.next` value: the phases after `phase` and each one's agent (`-`: open). */
export const nextValue = (phases: ReadonlyArray<{ readonly phase: string; readonly agent: string | undefined }>): string =>
  phases.map((p) => `${p.phase}:${p.agent ?? "-"}`).join(" ")

/** The phases an `ab.next` value names, in order. */
export const parseNext = (value: string | undefined): ReadonlyArray<{ readonly phase: string; readonly agent: string | undefined }> =>
  (value ?? "").split(/\s+/).filter((s) => s !== "").map((s) => {
    const [phase, agent] = s.split(":") as [string, string | undefined]
    return { phase, agent: agent === undefined || agent === "-" || agent === "" ? undefined : agent }
  })

/**
 * The PR link and head commit a phase task's result names (build's `done` gives both): the first
 * `…/pull/<n>` link, and the first full SHA, else the first short one (7 to 39 hex digits, with a
 * letter and a digit). Each absent when the result names none.
 */
export const prOf = (result: string): { readonly pr?: string; readonly head?: string } => {
  const pr = /https?:\/\/[^\s)<>\]"'`]+\/pull\/\d+/.exec(result)?.[0]
  const head = /\b[0-9a-f]{40}\b/.exec(result)?.[0] ??
    [...result.matchAll(/\b[0-9a-f]{7,39}\b/g)].map((m) => m[0]).find((s) => /[a-f]/.test(s) && /[0-9]/.test(s))
  return { ...(pr === undefined ? {} : { pr }), ...(head === undefined ? {} : { head }) }
}
