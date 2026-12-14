/** 5-phase SDLC planning, PRD parsing, human approval gate, `plan start`, and closing review. */
import { Effect } from "effect"
import { type BatchTaskInput, Board, type BoardTask } from "./Board.ts"
import { docSection, prdGoal, prdTicket, projectEntry, readDoc, sectionRange, writeDoc } from "./docs.ts"
import { BoardError, NotAllowed, StaleVersion } from "./errors.ts"
import {
  type ApprovedShown,
  Caller,
  DEFAULT_PIPELINE,
  label,
  type Labels,
  mainChannel,
  type PlanShown,
  type PlanWaiting,
  type ProjectReport,
  type Role,
  type StartedShown,
  type TaskId,
  workChannel,
} from "./model.ts"

export type Routes = Readonly<Record<string, string | Readonly<Record<string, string>>>>

export interface PlanRoutes {
  readonly routes: Routes
  readonly order?: ReadonlyArray<string> | undefined
}

export interface TaskRow {
  readonly id: string
  readonly what: string
  readonly files: ReadonlyArray<string>
  readonly after: ReadonlyArray<string>
  readonly agent?: string
  readonly area?: string
  readonly base?: string
  readonly verify?: string
}

export interface Decision {
  readonly text: string
  readonly default?: string
  readonly blocking: boolean
}

export const reservedActions = ["deploy", "secrets", "spending", "delete-remote", "prod-write"] as const
export type ReservedAction = (typeof reservedActions)[number]

export type Gate =
  | { readonly kind: "none" }
  | { readonly kind: "gated"; readonly actions: ReadonlyArray<ReservedAction> }
  | { readonly kind: "missing" }
  | { readonly kind: "unknown"; readonly text: string; readonly words: ReadonlyArray<string> }

export const phaseRole = (phase: string): Exclude<Role, "owner"> =>
  phase === "plan" || phase === "learn"
    ? "orchestrator"
    : phase === "verify"
    ? "verifier"
    : phase === "review"
    ? "reviewer"
    : "builder"

const projectOnly = ["plan", "learn"]

export const rowPhases = (order: ReadonlyArray<string> = DEFAULT_PIPELINE): ReadonlyArray<string> => {
  const start = order.indexOf("build")
  if (start === -1) return ["build"]
  const review = order.indexOf("review")
  return order.slice(start, review >= start ? review + 1 : undefined).filter((p) => !projectOnly.includes(p))
}

export const projectPhases = (order: ReadonlyArray<string> = DEFAULT_PIPELINE): ReadonlyArray<string> => {
  const review = order.indexOf("review")
  if (review === -1) return []
  return ["review", ...order.slice(review + 1).filter((p) => p !== "plan" && !rowPhases(order).includes(p))]
}

const isEmptyCell = (cell: string) => /^(|-+|—|none|open|n\/a)$/i.test(cell.trim())

const cellsOf = (line: string): ReadonlyArray<string> | undefined => {
  if (!line.includes("|")) return undefined
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim().replace(/^`(.*)`$/, "$1"))
}

const isSeparator = (cells: ReadonlyArray<string>) => cells.every((c) => /^:?-+:?$/.test(c) || c === "")
const splitCell = (cell: string | undefined, pattern: RegExp): ReadonlyArray<string> =>
  cell === undefined || isEmptyCell(cell)
    ? []
    : cell.split(pattern).map((s) => s.trim().replace(/^`|`$/g, "")).filter((s) => s !== "" && !isEmptyCell(s))

const parseTasksTable = (prd: string) => {
  const lines = prd.split("\n")
  const range = sectionRange(lines, "Tasks")
  const rows: Array<{ readonly at: number; readonly cells: ReadonlyArray<string> }> = []
  const problems: Array<string> = []
  let columns: ReadonlyArray<string> | undefined
  let leadingPipe = true
  if (!range) return { lines, rows, columns: [], leadingPipe, problems }
  for (let at = range.start; at < range.end; at++) {
    const cells = cellsOf(lines[at]!)
    if (!cells || isSeparator(cells)) continue
    if (!columns) {
      const names = cells.map((c) => c.toLowerCase())
      const missing = ["id", "what", "files"].filter((c) => !names.includes(c))
      if (missing.length > 0) {
        problems.push(
          names.includes("id")
            ? `Tasks table header is missing column(s): ${missing.join(", ")}`
            : "Tasks table needs a header row: | id | what | files | after | agent |",
        )
        return { lines, rows: [], columns: names, leadingPipe, problems }
      }
      columns = names
      leadingPipe = lines[at]!.trim().startsWith("|")
      continue
    }
    if (cells.every((c) => c === "")) continue
    const id = cells[columns.indexOf("id")] ?? ""
    if (!id) { problems.push(`a Tasks row has no id: ${lines[at]!.trim()}`); continue }
    if (id.includes("/")) { problems.push(`Tasks row id ${id} cannot contain '/'`); continue }
    rows.push({ at, cells })
  }
  return { lines, rows, columns: columns ?? [], leadingPipe, problems }
}

export const parseTasks = (prd: string, routes: Routes = {}): { readonly rows: ReadonlyArray<TaskRow>; readonly problems: ReadonlyArray<string> } => {
  const { rows, columns, problems } = parseTasksTable(prd)
  const col = (name: string) => columns.indexOf(name)
  const buildAreas = typeof routes.build === "object" ? Object.keys(routes.build) : []
  return {
    problems,
    rows: rows.map(({ cells }) => {
      const get = (name: string) => (col(name) === -1 ? undefined : cells[col(name)])
      const rawFiles = splitCell(get("files"), /\s*,\s*|\s+/)
      const named = get("repo") ?? get("area")
      const prefixed = rawFiles.map((f) => /^([a-z0-9][a-z0-9-]*):(?!\/)/i.exec(f)?.[1]).find(Boolean)
      const folder = rawFiles.map((f) => f.split("/")[0]!).find((first) => buildAreas.includes(first))
      const area = named && !isEmptyCell(named) ? named : prefixed ?? folder
      const agent = get("agent")
      const base = get("base")
      const verify = get("verify")
      return {
        id: get("id")!,
        what: get("what") ?? "",
        files: rawFiles,
        after: splitCell(get("after"), /[,\s]+/),
        ...(agent && !isEmptyCell(agent) ? { agent } : {}),
        ...(area ? { area } : {}),
        ...(base && !isEmptyCell(base) ? { base } : {}),
        ...(verify && !isEmptyCell(verify) ? { verify } : {}),
      }
    }),
  }
}

export const routeFor = (routes: Routes, phase: string, area?: string): string | undefined => {
  const route = routes[phase]
  if (!route) return undefined
  if (typeof route === "string") return route
  return area ? route[area] : undefined
}

export const agentFor = (row: TaskRow, phase: string, routes: Routes): string | undefined =>
  (phase === "build" ? row.agent : undefined) ?? routeFor(routes, phase, row.area)

export const setRowAgent = (prd: string, id: string, agent: string): string | undefined => {
  const { lines, rows, columns, leadingPipe } = parseTasksTable(prd)
  if (columns.length === 0) return undefined
  const col = columns.indexOf("agent") === -1 ? columns.length : columns.indexOf("agent")
  const row = rows.find((r) => r.cells[columns.indexOf("id")] === id)
  if (!row) return undefined
  const cells = [...row.cells]
  while (cells.length <= col) cells.push("")
  cells[col] = agent
  const pipe = lines[row.at]!.trim().startsWith("|") || leadingPipe
  lines[row.at] = pipe ? `| ${cells.join(" | ")} |` : cells.join(" | ")
  return lines.join("\n")
}

export const openDecisions = (prd: string): ReadonlyArray<Decision> => {
  const body = docSection(prd, "Decisions")
  if (!body) return []
  const items: Array<string> = []
  for (const line of body.split("\n")) {
    if (/^\s*([-*]|\d+[.)])\s+/.test(line)) items.push(line.replace(/^\s*([-*]|\d+[.)])\s+/, "").trim())
    else if (line.trim() !== "" && items.length > 0) items[items.length - 1] += ` ${line.trim()}`
    else if (line.trim() !== "") items.push(line.trim())
  }
  return items
    .filter((t) => !/^(\[x\]|~~|decided\b|resolved\b|done\b|none\b)/i.test(t))
    .map((text) => {
      const d = /\bdefault(?:s)?\b\s*(?:[:=-]|is|to)?\s*([^;()[\]]+)/i.exec(text)?.[1]?.trim().replace(/[.,]$/, "")
      const blocking = /\bblock(s|ing)?\b/i.test(text) && !/\b(non-?blocking|not blocking|doesn't block|does not block)\b/i.test(text)
      return { text, ...(d ? { default: d } : {}), blocking }
    })
}

export const buildOrder = (rows: ReadonlyArray<TaskRow>): { readonly order: ReadonlyArray<TaskRow>; readonly problems: ReadonlyArray<string> } => {
  const problems: Array<string> = []
  const ids = rows.map((r) => r.id)
  for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) problems.push(`duplicate Tasks row ${id}`)
  for (const r of rows) {
    for (const a of r.after) if (!ids.includes(a)) problems.push(`${r.id} depends on unknown row ${a}`)
    if (r.after.includes(r.id)) problems.push(`${r.id} depends on itself`)
  }
  const done = new Set<string>()
  const order: Array<TaskRow> = []
  let left = rows.filter((r, i) => ids.indexOf(r.id) === i)
  while (left.length > 0) {
    const ready = left.filter((r) => r.after.every((a) => done.has(a) || !ids.includes(a)))
    if (ready.length === 0) {
      problems.push(`circular dependency in after: ${left.map((r) => r.id).join(", ")}`)
      break
    }
    for (const r of ready) { order.push(r); done.add(r.id) }
    left = left.filter((r) => !done.has(r.id))
  }
  return { order, problems }
}

const isReserved = (w: string): w is ReservedAction => (reservedActions as ReadonlyArray<string>).includes(w)

export const prdGate = (prd: string): Gate => {
  const line = docSection(prd, "Gate")?.split("\n")[0]!.trim()
  if (!line) return { kind: "missing" }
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

export const gateText = (g: Gate): string =>
  g.kind === "none" ? "none" : g.kind === "gated" ? g.actions.join(", ") : g.kind === "missing" ? "missing" : g.text

export const gateProblems = (g: Gate): ReadonlyArray<string> =>
  g.kind === "missing"
    ? [`PRD has no Gate line: use \`Gate: none\` or list reserved actions (${reservedActions.join(", ")})`]
    : g.kind === "unknown"
    ? [`PRD Gate "${g.text}" is invalid: use none or reserved actions (${reservedActions.join(", ")})`]
    : []

export const nextValue = (list: ReadonlyArray<{ readonly phase: string; readonly agent?: string | undefined }>): string =>
  list.map((p) => `${p.phase}:${p.agent ?? "-"}`).join(" ")

export const parseNext = (value: string | undefined): ReadonlyArray<{ readonly phase: string; readonly agent?: string | undefined }> =>
  (value ?? "").split(/\s+/).filter(Boolean).map((s) => {
    const [phase = "", agent] = s.split(":")
    return { phase, agent: !agent || agent === "-" ? undefined : agent }
  })

export const rowLine = (row: TaskRow, agent?: string): string =>
  [
    row.id,
    row.what,
    row.files.join(", ") || "-",
    row.after.join(", ") || "-",
    agent ?? "open",
    ...(row.base || row.verify ? [row.base ?? "-", row.verify ?? "-"] : []),
  ].join(" | ")

export const prOf = (result: string): { readonly pr?: string; readonly head?: string } => {
  const pr = /https?:\/\/[^\s)<>\]"'`]+\/pull\/\d+/.exec(result)?.[0]
  const head = /\b[0-9a-f]{40}\b/.exec(result)?.[0] ??
    [...result.matchAll(/\b[0-9a-f]{7,39}\b/g)].map((m) => m[0]).find((s) => /[a-f]/.test(s) && /[0-9]/.test(s))
  return { ...(pr ? { pr } : {}), ...(head ? { head } : {}) }
}

const renderTable = (head: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> => {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)))
  const fmt = (cells: ReadonlyArray<string>) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd()
  return [fmt(head), fmt(widths.map((w) => "-".repeat(w))), ...rows.map(fmt)]
}

export const buildPlanSummary = (project: string, version: number, prd: string, plan: PlanRoutes): PlanShown => {
  const { rows, problems: tableProblems } = parseTasks(prd, plan.routes)
  const phases = rowPhases(plan.order)
  const { problems: depProblems } = buildOrder(rows)
  const decisions = openDecisions(prd)
  const goal = prdGoal(prd)
  const gate = prdGate(prd)
  const gProblems = version > 0 ? gateProblems(gate) : []
  const problems = [
    ...(version === 0 ? [`${project} has no PRD yet: save one with prd update`] : []),
    ...(version > 0 && !goal ? ["PRD has no Goal"] : []),
    ...(version > 0 ? tableProblems : []),
    ...(version > 0 && rows.length === 0 && tableProblems.length === 0 ? ["PRD Tasks table has no rows"] : []),
    ...decisions.filter((d) => d.blocking && !d.default).map((d) => `blocking decision has no default: ${d.text}`),
    ...depProblems,
  ]
  const swarm = rows.map((row) => ({
    id: row.id,
    what: row.what,
    files: [...row.files],
    after: [...row.after],
    agents: Object.fromEntries(phases.map((p) => [p, agentFor(row, p, plan.routes) ?? null])),
  }))
  const tableLines = renderTable(
    ["task", "what", "files", ...phases, "after"],
    swarm.map((s) => [
      s.id,
      s.what.length > 40 ? `${s.what.slice(0, 39)}…` : s.what,
      s.files.join(", ") || "-",
      ...phases.map((p) => s.agents[p] ?? "open"),
      s.after.join(", ") || "-",
    ]),
  )
  const text = [
    `Plan: ${project} (PRD v${version})`,
    "",
    `Goal: ${goal ?? "unknown"}`,
    "",
    ...(version === 0
      ? []
      : gProblems.length === 0
      ? [`Gate: ${gateText(gate)}${gate.kind === "none" ? " (plan start allowed)" : " (owner approval required)"}`, ""]
      : [`Gate: ${gateText(gate)}`, ...gProblems.map((p) => `- ${p}`), ""]),
    "Open decisions:",
    ...(decisions.length === 0
      ? ["- none"]
      : decisions.map((d) => `- ${d.text}${d.default ? ` [default: ${d.default}]` : ""}${d.blocking ? " (blocking)" : ""}`)),
    "",
    "Swarm:",
    ...tableLines,
    "",
    ...(problems.length === 0
      ? [`Approve: agent-board approve ${project}  (override: --agent ${swarm[0]?.id ?? "T1"}=<agent>)`]
      : ["Not ready:", ...problems.map((p) => `- ${p}`)]),
  ].join("\n")

  return {
    project,
    version,
    ...(goal ? { goal } : {}),
    gate: gateText(gate),
    gateProblems: [...gProblems],
    decisions: [...decisions],
    phases: [...phases],
    swarm,
    problems,
    text,
  }
}

export const planSummary = Effect.fn("Protocol.planSummary")(function*(
  project: string,
  routes: PlanRoutes = { routes: {} },
): Effect.fn.Return<PlanShown, BoardError, Board> {
  const doc = yield* readDoc({ project })
  return buildPlanSummary(project, doc.version, doc.text, routes)
})

export const pendingApprovals = Effect.fn("Protocol.pendingApprovals")(function*(): Effect.fn.Return<
  ReadonlyArray<PlanWaiting>,
  BoardError,
  Board
> {
  const tasks = yield* Board.use((b) => b.listTasks(mainChannel, { state: "blocked" }))
  const out: Array<PlanWaiting> = []
  for (const t of tasks) {
    const project = t.labels[label.approval]
    if (project) out.push({ project, ask: t.id, thread: t.id })
  }
  return out
})

const startBuildRows = Effect.fnUntraced(function*(
  project: string,
  version: number,
  prd: string,
  routes: PlanRoutes,
  extraLabels: Labels,
  existingRows: ReadonlyMap<string, TaskId>,
) {
  const board = yield* Board
  const { rows } = parseTasks(prd, routes.routes)
  const { order } = buildOrder(rows)
  const phases = rowPhases(routes.order)
  const closeVal = nextValue(projectPhases(routes.order).map((p) => ({ phase: p, agent: routeFor(routes.routes, p) })))
  const ticket = prdTicket(prd)
  const toMake = order.filter((r) => !existingRows.has(r.id))
  if (toMake.length === 0) return [] as ReadonlyArray<{ readonly row: string; readonly id: TaskId; readonly agent?: string }>

  const batch: Array<BatchTaskInput> = toMake.map((row) => {
    const buildAgent = agentFor(row, "build", routes.routes)
    const nextVal = nextValue(phases.slice(1).map((p) => ({ phase: p, agent: agentFor(row, p, routes.routes) })))
    const needs = row.after.map((dep) => existingRows.get(dep) ?? { key: dep })
    const labels: Labels = {
      [label.for]: phaseRole("build"),
      [label.project]: project,
      [label.phase]: "build",
      [label.row]: row.id,
      [label.prd]: String(version),
      ...(buildAgent ? { [label.agent]: buildAgent } : {}),
      ...(nextVal ? { [label.next]: nextVal } : {}),
      ...(closeVal ? { [label.close]: closeVal } : {}),
      ...(ticket ? { [label.ticket]: ticket } : {}),
      ...(row.base ? { [label.base]: row.base } : {}),
      ...extraLabels,
    }
    return {
      key: row.id,
      text: rowLine(row, buildAgent),
      labels,
      ...(needs.length > 0 ? { needs } : {}),
    }
  })

  const created = yield* board.createTasks(
    workChannel(project),
    batch,
    `ab:start:${project}:v${version}:${toMake.map((r) => r.id).join(",")}`,
  )
  return created.map((t, i) => {
    const row = toMake[i]!
    const agent = agentFor(row, "build", routes.routes)
    return { row: row.id, id: t.id, ...(agent ? { agent } : {}) }
  })
})

const existingBuildRows = Effect.fnUntraced(function*(project: string) {
  const tasks = yield* Board.use((b) => b.listTasks(workChannel(project), { state: "all" }))
  const map = new Map<string, TaskId>()
  for (const t of tasks) {
    const row = t.labels[label.row]
    if (row && t.labels[label.phase] === "build" && t.state !== "canceled" && !map.has(row)) map.set(row, t.id)
  }
  return map
})

const settleApprovalAsks = Effect.fnUntraced(function*(project: string, version: number, startedCount: number) {
  const board = yield* Board
  const waiting = (yield* pendingApprovals()).filter((w) => w.project === project)
  const answered: Array<TaskId> = []
  for (const w of waiting) {
    yield* board.reply(w.ask, `Approved ${project} (PRD v${version}): started ${startedCount} build task(s).`)
    yield* board.label(w.ask, { unset: [label.approval, label.asking] })
    yield* board.unblock(w.ask).pipe(Effect.catchIf((e) => e.status === 409, () => Effect.void))
    answered.push(w.ask)
  }
  return answered
})

export const approvePlan = Effect.fn("Protocol.approvePlan")(function*(
  project: string,
  routes: PlanRoutes = { routes: {} },
  overrides: ReadonlyArray<{ readonly row: string; readonly agent: string }> = [],
): Effect.fn.Return<ApprovedShown, NotAllowed | StaleVersion | BoardError, Board | Caller> {
  const caller = yield* Caller
  if (caller.role !== "owner") return yield* new NotAllowed({ message: "only the owner can approve a plan" })
  const board = yield* Board
  const entry = yield* projectEntry(project)
  if (!entry) return yield* new NotAllowed({ message: `project ${project} does not exist` })

  const doc = yield* readDoc({ project })
  let prd = doc.text
  for (const o of overrides) {
    const updated = setRowAgent(prd, o.row, o.agent)
    if (!updated) return yield* new NotAllowed({ message: `row ${o.row} not found in ${project}'s PRD` })
    prd = updated
  }
  const plan = buildPlanSummary(project, doc.version, prd, routes)
  if (plan.problems.length > 0) {
    return yield* new NotAllowed({ message: `PRD is not ready to approve: ${plan.problems.join("; ")}` })
  }

  const currentApproved = entry.labels[label.approved] ?? null
  const nextVersion = overrides.length > 0 ? doc.version + 1 : doc.version
  if (currentApproved !== null && Number(currentApproved) >= nextVersion) {
    return yield* new NotAllowed({ message: `${project} is already approved at PRD v${currentApproved}` })
  }
  yield* board
    .label(entry.id, { set: { [label.approved]: String(nextVersion) }, if: { [label.approved]: currentApproved } })
    .pipe(
      Effect.catchIf(
        (e) => e.code === "label_conflict",
        () => new NotAllowed({ message: `${project} is being approved concurrently: retry` }),
      ),
    )

  let finalVersion = doc.version
  if (overrides.length > 0) {
    const wrote = yield* writeDoc(
      { project },
      prd,
      doc.version,
      `approval agent overrides: ${overrides.map((o) => `${o.row}=${o.agent}`).join(", ")}`,
    )
    finalVersion = wrote.version
  }

  const existing = yield* existingBuildRows(project)
  const tasks = yield* startBuildRows(project, finalVersion, prd, routes, {}, existing)
  const answered = yield* settleApprovalAsks(project, finalVersion, tasks.length)
  return { project, version: finalVersion, tasks: [...tasks], answered }
})

export const startPlan = Effect.fn("Protocol.startPlan")(function*(
  project: string,
  routes: PlanRoutes = { routes: {} },
): Effect.fn.Return<StartedShown, NotAllowed | BoardError, Board | Caller> {
  const caller = yield* Caller
  if (caller.role !== "owner" && caller.role !== "orchestrator") {
    return yield* new NotAllowed({ message: `${caller.role} cannot start a plan (owner or orchestrator only)` })
  }
  const entry = yield* projectEntry(project)
  if (!entry) return yield* new NotAllowed({ message: `project ${project} does not exist` })

  const doc = yield* readDoc({ project })
  const plan = buildPlanSummary(project, doc.version, doc.text, routes)
  if (plan.problems.length > 0) return yield* new NotAllowed({ message: `PRD is not ready: ${plan.problems.join("; ")}` })
  const gate = prdGate(doc.text)
  if (gate.kind === "gated") {
    return yield* new NotAllowed({
      message: `PRD requires owner approval (${gate.actions.join(", ")}): ask with agent-board ask --owner-call --approval`,
    })
  }
  if (plan.gateProblems.length > 0) return yield* new NotAllowed({ message: plan.gateProblems.join("; ") })

  const existing = yield* existingBuildRows(project)
  const tasks = yield* startBuildRows(project, doc.version, doc.text, routes, { [label.startedBy]: caller.role }, existing)
  if (tasks.length === 0) return yield* new NotAllowed({ message: `all rows of ${project}'s PRD already have build tasks` })
  return { project, version: doc.version, tasks: [...tasks] }
})

export const rowsReviewed = (tasks: ReadonlyArray<BoardTask>): boolean => {
  const latest = new Map<string, BoardTask>()
  for (const t of tasks) {
    const row = t.labels[label.row]
    if (!row || !t.labels[label.phase] || t.state === "canceled") continue
    const seen = latest.get(row)
    if (!seen || Number(t.id) > Number(seen.id)) latest.set(row, t)
  }
  if (latest.size === 0) return false
  return [...latest.values()].every(
    (t) => t.labels[label.phase] === "review" && t.state === "completed" && parseNext(t.labels[label.next]).length === 0,
  )
}

export const startProjectReview = Effect.fn("Protocol.startProjectReview")(function*(
  project: string,
  whenReviewed: boolean,
): Effect.fn.Return<TaskId | undefined, BoardError, Board | Caller> {
  const board = yield* Board
  const caller = yield* Caller
  const tasks = yield* board.listTasks(workChannel(project), { state: "all" })
  const already = tasks.find((t) => !t.labels[label.row] && t.labels[label.phase] === "review" && t.state !== "canceled")
  if (already) return already.id
  if (whenReviewed && !rowsReviewed(tasks)) return undefined
  const close = tasks.map((t) => t.labels[label.close]).find(Boolean) ?? "review:- learn:-"
  const phases = parseNext(close)
  const [review, ...rest] = phases[0]?.phase === "review" ? phases : [{ phase: "review", agent: undefined }, ...phases]
  const labels: Labels = {
    [label.for]: phaseRole("review"),
    [label.from]: caller.role,
    [label.project]: project,
    [label.phase]: "review",
    ...(review!.agent ? { [label.agent]: review!.agent } : {}),
    ...(rest.length > 0 ? { [label.next]: nextValue(rest) } : {}),
  }
  const created = yield* board
    .createTask({
      channel: workChannel(project),
      text: `Project review for ${project}: verify every PR, ask the owner to merge, merge in dependency order, and close the project.`,
      labels,
      id: `ab:review:${project}`,
    })
    .pipe(
      Effect.catchIf(
        (e) => e.code === "duplicate_id",
        () =>
          board.listTasks(workChannel(project), { state: "all" }).pipe(
            Effect.map((all) => all.find((t) => !t.labels[label.row] && t.labels[label.phase] === "review" && t.state !== "canceled")!),
          ),
      ),
    )
  return created?.id
})

export const prsText = (report: ProjectReport): string =>
  report.rows.length === 0
    ? "No task of this project has a PR recorded."
    : report.rows
        .map((r) => `${r.row}: ${r.pr ?? "no PR recorded"}${r.head ? ` at ${r.head}` : ""} (task #${r.task}, ${r.phase} ${r.state})`)
        .join("\n")

export const missesText = (report: ProjectReport): string =>
  report.misses.length === 0 ? "No failures or send-backs recorded." : report.misses.map((m) => `- ${m}`).join("\n")
