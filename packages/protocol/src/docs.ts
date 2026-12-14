/** Versioned board documents (project PRD and org Rules) and project registry. */
import { Effect, Schema } from "effect"
import { Board, type BoardMessage } from "./Board.ts"
import { BoardError, NotAllowed, StaleVersion } from "./errors.ts"
import {
  Caller,
  type DocChanged,
  type DocShown,
  label,
  orgContextChannel,
  projectChannel,
  projectContextChannel,
  ProjectName,
  type ProjectSummary,
  workChannel,
} from "./model.ts"

export type DocScope = "org" | { readonly project: string }

export const docKeyOf = (scope: DocScope): "prd" | "rules" => (scope === "org" ? "rules" : "prd")
export const docTitle = (key: "prd" | "rules"): string => (key === "rules" ? "Rules" : "PRD")
export const docNotice = (key: "prd" | "rules", from: number, to: number, reason: string): string =>
  `${docTitle(key)} v${from} → v${to}: ${reason}`

const heading = /^(#{1,6})\s+(.*?)\s*$/
const sectionName = (raw: string): string => raw.replace(/[*:]/g, "").trim().toLowerCase()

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

export const appendToSection = (text: string, section: string, addition: string): string => {
  const add = addition.trim()
  const lines = text === "" ? [] : text.replace(/\n+$/, "").split("\n")
  const range = sectionRange(lines, section)
  if (range === undefined) {
    const head = lines.length === 0 ? [] : [...lines, ""]
    return [...head, `## ${section}`, "", add, ""].join("\n")
  }
  let at = range.end
  while (at > range.start && lines[at - 1]!.trim() === "") at--
  const before = lines.slice(0, at)
  if (at === range.start) before.push("")
  return [...before, add, ...lines.slice(at), ...(at === lines.length ? [""] : [])].join("\n")
}

const firstLine = (text: string, max: number): string => {
  const line = text.split("\n").map((l) => l.replace(/^\s*[-*]\s+/, "").trim()).find((l) => l !== "") ?? ""
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

export const prdGoal = (prd: string): string | undefined => {
  const goal = docSection(prd, "Goal")
  return goal === undefined ? undefined : firstLine(goal, 160) || undefined
}

export const prdTicket = (prd: string): string | undefined => {
  const source = docSection(prd, "Source")
  if (source === undefined) return undefined
  const id = /\b[A-Z][A-Z0-9]*-\d+\b/.exec(source)?.[0] ?? /#\d+\b/.exec(source)?.[0]
  return id ?? (firstLine(source, 60) || undefined)
}

export const validateProjectName = Effect.fnUntraced(function*(name: string): Effect.fn.Return<string, NotAllowed> {
  return yield* Schema.decodeUnknownEffect(ProjectName)(name).pipe(
    Effect.mapError(() => new NotAllowed({ message: `invalid project name "${name}": use 1-40 lowercase letters, digits or -` })),
  )
})

export const projectEntry = Effect.fn("Protocol.projectEntry")(function*(
  project: string,
): Effect.fn.Return<BoardMessage | undefined, BoardError, Board> {
  const list = yield* Board.use((b) => b.threads(orgContextChannel, { [label.entry]: "project", [label.key]: project }))
  return list[0]?.root
})

export const listProjects = Effect.fn("Protocol.listProjects")(function*(): Effect.fn.Return<
  ReadonlyArray<ProjectSummary>,
  BoardError,
  Board
> {
  const board = yield* Board
  const entries = yield* board.threads(orgContextChannel, { [label.entry]: "project" })
  const open = entries.filter((e) => e.root.labels[label.closed] !== "yes")
  const out: Array<ProjectSummary> = []
  for (const e of open) {
    const name = e.root.labels[label.key]
    if (!name) continue
    const prd = yield* readDoc({ project: name }).pipe(
      Effect.catchIf((err) => err.status === 404, () => Effect.succeed(undefined)),
    )
    const goal = prd && prd.version > 0 ? prdGoal(prd.text) : undefined
    const approved = e.root.labels[label.approved] ? Number(e.root.labels[label.approved]) : undefined
    const repo = e.root.labels[label.repo]
    out.push({
      name,
      ...(repo ? { repo } : {}),
      ...(goal ? { goal } : {}),
      ...(approved !== undefined && Number.isFinite(approved) ? { approved } : {}),
    })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
})

export const newProject = Effect.fn("Protocol.newProject")(function*(
  name: string,
  repo?: string,
): Effect.fn.Return<ProjectSummary, NotAllowed | BoardError, Board | Caller> {
  const caller = yield* Caller
  if (caller.role !== "owner" && caller.role !== "orchestrator") {
    return yield* new NotAllowed({ message: `${caller.role} cannot create projects (owner or orchestrator only)` })
  }
  yield* validateProjectName(name)
  const board = yield* Board
  yield* board.createChannel(projectChannel(name))
  yield* board.createChannel(workChannel(name))
  yield* board.createChannel(projectContextChannel(name))
  const existing = yield* projectEntry(name)
  if (existing) {
    const set = repo ? { [label.repo]: repo } : undefined
    const unset = existing.labels[label.closed] ? [label.closed] : undefined
    if (set || unset) yield* board.label(existing.id, { ...(set ? { set } : {}), ...(unset ? { unset } : {}) })
    const resolvedRepo = repo ?? existing.labels[label.repo]
    return { name, ...(resolvedRepo ? { repo: resolvedRepo } : {}) }
  }
  yield* board.post(
    orgContextChannel,
    `Project ${name}`,
    { [label.entry]: "project", [label.key]: name, ...(repo ? { [label.repo]: repo } : {}) },
    `ab:project:${name}`,
  )
  return { name, ...(repo ? { repo } : {}) }
})

/** Mark a project entry closed in `context/org` without canceling active closing-review/learn tasks. */
export const markProjectClosed = Effect.fn("Protocol.markProjectClosed")(function*(
  name: string,
  reason: string,
): Effect.fn.Return<boolean, BoardError, Board> {
  const board = yield* Board
  const entry = yield* projectEntry(name)
  if (!entry) return false
  if (entry.labels[label.closed] === "yes") return true
  yield* board.label(entry.id, { set: { [label.closed]: "yes" } })
  yield* board.reply(entry.id, `Closed: ${reason}`)
  return true
})

const isPreservedOnClose = (t: { readonly state: string; readonly labels: Record<string, string> }): boolean =>
  t.labels[label.phase] === "learn" ||
  (t.labels[label.phase] === "review" && !t.labels[label.row] && t.state === "claimed")

export const closeProject = Effect.fn("Protocol.closeProject")(function*(
  name: string,
  reason: string,
): Effect.fn.Return<{ readonly project: string; readonly canceled: number }, NotAllowed | BoardError, Board | Caller> {
  const caller = yield* Caller
  if (caller.role !== "owner" && caller.role !== "orchestrator") {
    return yield* new NotAllowed({ message: `${caller.role} cannot close projects (owner or orchestrator only)` })
  }
  const board = yield* Board
  const entry = yield* projectEntry(name)
  if (!entry) return yield* new NotAllowed({ message: `project ${name} does not exist` })
  const openWork = yield* board.listTasks(workChannel(name), { state: "open" })
  const openProj = yield* board.listTasks(projectChannel(name), { state: "open" })
  let canceled = 0
  for (const t of [...openWork, ...openProj]) {
    if (isPreservedOnClose(t)) continue
    yield* board.cancel(t.id, `project ${name} closed: ${reason}`)
    canceled++
  }
  yield* markProjectClosed(name, reason)
  return { project: name, canceled }
})

const docChannel = (scope: DocScope): string => (scope === "org" ? orgContextChannel : projectContextChannel(scope.project))

const findDocThread = Effect.fnUntraced(function*(scope: DocScope) {
  const board = yield* Board
  const key = docKeyOf(scope)
  const found = yield* board.threads(docChannel(scope), { [label.entry]: "doc", [label.key]: key })
  if (found.length === 0) return undefined
  return yield* board.thread(found[0]!.root.id)
})

export const readDoc = Effect.fn("Protocol.readDoc")(function*(
  scope: DocScope,
): Effect.fn.Return<DocShown, BoardError, Board> {
  const key = docKeyOf(scope)
  const thread = yield* findDocThread(scope)
  if (!thread || thread.replies.length === 0) return { doc: key, version: 0, text: "" }
  const last = thread.replies[thread.replies.length - 1]!
  return {
    doc: key,
    version: thread.replies.length,
    text: last.text,
    at: last.at,
    by: last.labels[label.from] ?? last.author,
  }
})

export const docHistory = Effect.fn("Protocol.docHistory")(function*(
  scope: DocScope,
): Effect.fn.Return<
  ReadonlyArray<{ readonly version: number; readonly text: string; readonly at: string; readonly by: string; readonly reason?: string }>,
  BoardError,
  Board
> {
  const thread = yield* findDocThread(scope)
  if (!thread) return []
  return thread.replies.map((r, i) => ({
    version: i + 1,
    text: r.text,
    at: r.at,
    by: r.labels[label.from] ?? r.author,
    ...(r.labels[label.reason] ? { reason: r.labels[label.reason] } : {}),
  }))
})

const notifyRunningTasks = Effect.fnUntraced(function*(scope: DocScope, notice: string): Effect.fn.Return<number, BoardError, Board> {
  const board = yield* Board
  const channel = scope === "org" ? "p/" : workChannel(scope.project)
  const running = yield* board.listTasks(channel, { state: "claimed" }).pipe(
    Effect.catchIf((e) => e.status === 404, () => Effect.succeed([])),
  )
  let notified = 0
  for (const t of running) {
    yield* board.reply(t.id, notice).pipe(
      Effect.catchIf((e) => e.status === 404 || e.status === 409, () => Effect.void),
    )
    notified++
  }
  return notified
})

const commitDocVersion = Effect.fnUntraced(function*(
  scope: DocScope,
  text: string,
  expectedVersion: number,
  reason: string,
): Effect.fn.Return<DocChanged, StaleVersion | BoardError, Board> {
  const key = docKeyOf(scope)
  const board = yield* Board
  const channel = docChannel(scope)
  let thread = yield* findDocThread(scope)
  if (!thread) {
    if (expectedVersion !== 0) {
      return yield* new StaleVersion({
        doc: key,
        expected: expectedVersion,
        current: 0,
        message: `${docTitle(key)} is at v0, not v${expectedVersion}`,
      })
    }
    const root = yield* board
      .post(channel, `${docTitle(key)} document`, { [label.entry]: "doc", [label.key]: key }, `ab:doc:${channel}:${key}`)
      .pipe(Effect.catchIf((e) => e.code === "duplicate_id", () => findDocThread(scope).pipe(Effect.map((t) => t!.root))))
    thread = yield* board.thread(root.id)
  }
  const current = thread.replies.length
  if (current !== expectedVersion) {
    return yield* new StaleVersion({
      doc: key,
      expected: expectedVersion,
      current,
      message: `${docTitle(key)} is at v${current}, not v${expectedVersion}: re-read and retry`,
    })
  }
  const after = current === 0 ? thread.root.id : thread.replies[current - 1]!.id
  yield* board.reply(thread.root.id, text, { labels: { [label.reason]: reason }, after }).pipe(
    Effect.catchIf(
      (e) => e.code === "newer_message",
      () =>
        findDocThread(scope).pipe(
          Effect.flatMap((fresh) => {
            const now = fresh?.replies.length ?? current + 1
            return new StaleVersion({
              doc: key,
              expected: expectedVersion,
              current: now,
              message: `${docTitle(key)} changed while you edited (now v${now}, expected v${expectedVersion}): re-read and retry`,
            })
          }),
        ),
    ),
  )
  const next = current + 1
  const notified = current > 0 ? yield* notifyRunningTasks(scope, docNotice(key, current, next, reason)) : 0
  return { doc: key, from: current, version: next, notified }
})

export const writeDoc = Effect.fn("Protocol.writeDoc")(function*(
  scope: DocScope,
  text: string,
  expectedVersion: number,
  reason: string,
): Effect.fn.Return<DocChanged, NotAllowed | StaleVersion | BoardError, Board | Caller> {
  const caller = yield* Caller
  if (docKeyOf(scope) === "rules" && caller.role !== "owner") {
    return yield* new NotAllowed({ message: "only the owner can rewrite the org rules doc (agents append to Log with remember)" })
  }
  return yield* commitDocVersion(scope, text, expectedVersion, reason)
})

export const appendDoc = Effect.fn("Protocol.appendDoc")(function*(
  scope: DocScope,
  section: string,
  addition: string,
  expectedVersion: number,
  reason?: string,
): Effect.fn.Return<DocChanged, NotAllowed | StaleVersion | BoardError, Board | Caller> {
  const shown = yield* readDoc(scope)
  if (shown.version !== expectedVersion) {
    const key = docKeyOf(scope)
    return yield* new StaleVersion({
      doc: key,
      expected: expectedVersion,
      current: shown.version,
      message: `${docTitle(key)} is at v${shown.version}, not v${expectedVersion}: re-read and retry`,
    })
  }
  return yield* writeDoc(scope, appendToSection(shown.text, section, addition), expectedVersion, reason ?? `append to ${section}`)
})

/** Append a bullet to the project's PRD Log, or the org Rules Log outside a project. */
export const remember = Effect.fn("Protocol.remember")(function*(
  text: string,
  project?: string,
): Effect.fn.Return<DocChanged, StaleVersion | BoardError, Board | Caller> {
  const caller = yield* Caller
  const targetProject = project ?? caller.project
  const scope: DocScope = targetProject ? { project: targetProject } : "org"
  const shown = yield* readDoc(scope)
  return yield* commitDocVersion(scope, appendToSection(shown.text, "Log", `- ${text.trim()}`), shown.version, "log note")
})
