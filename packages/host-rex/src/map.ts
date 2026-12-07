/**
 * The HQ map: one picture of the orchestrator's HQ and every project session it runs. The questions
 * waiting on the owner come from the board (the caller passes them in); everything else is read from
 * Rex (session and tab layout, each terminal's process, and the OSC 7501 status Claude Code
 * reports). `snapshot` reads, `render` draws, `statusReports` turns the whole board into OSC 7501
 * records so HQ's own tab shows what its projects are doing.
 */
import { Effect, Option } from "effect"
import { type AgentStatus, blocksOf, makeClient } from "./rex.ts"
import { attentionName, hqLabel, mapName, projectPrefix, roleIcon, runnerName, standingName } from "./index.ts"

export interface Agent {
  readonly blockId: string
  readonly role: string
  readonly task?: string
  readonly alive: boolean
  readonly status?: AgentStatus
}

export interface ProjectNode {
  readonly project: string
  readonly sessionId: string
  readonly lead?: Agent
  readonly contributors: ReadonlyArray<Agent>
}

/** A question waiting on the owner, as the board has it. */
export interface OwnerAsk {
  /** The task blocked on the answer: what `agent-board answer <task>` names. */
  readonly task: string
  readonly project?: string
  readonly question: string
  readonly at: Date
}

export interface Snapshot {
  readonly hqSessionId?: string
  readonly orchestrator?: Agent
  readonly runner?: Agent
  /** Contributors that run in HQ: tasks with no project. */
  readonly hqContributors: ReadonlyArray<Agent>
  readonly projects: ReadonlyArray<ProjectNode>
  /** The questions waiting on the owner; the map shows them first. */
  readonly questions?: ReadonlyArray<OwnerAsk>
}

/** `🔨 implementer 412` → role and task. */
const parseTab = (tab: string): { role: string; task?: string } => {
  const [, role, task] = tab.split(" ")
  return { role: role ?? "agent", ...(task === undefined ? {} : { task }) }
}

/** Read every agent-board session from Rex. */
export const snapshot = Effect.gen(function*() {
  const rex = yield* makeClient
  const agent = (blockId: string, role: string, task?: string) =>
    Effect.gen(function*() {
      const alive = yield* rex.isAlive(blockId)
      const status = yield* rex.statusOf(blockId)
      return {
        blockId,
        role,
        ...(task === undefined ? {} : { task }),
        alive,
        ...(Option.isSome(status) ? { status: status.value } : {}),
      } satisfies Agent
    })

  // An agent may have renamed its session; give HQ and the projects their names back first.
  yield* rex.reclaim("map").pipe(Effect.ignore)
  let hqSessionId: string | undefined
  let orchestrator: Agent | undefined
  let runner: Agent | undefined
  const hqContributors: Array<Agent> = []
  const projects: Array<ProjectNode> = []
  for (const s of yield* rex.sessions("map")) {
    const isHq = s.label === hqLabel
    if (!isHq && !s.label.startsWith(projectPrefix)) continue
    const blocks = blocksOf(yield* rex.view("map", s.session_id))
    if (isHq) {
      hqSessionId = s.session_id
      for (const b of blocks) {
        if (b.label === standingName("orchestrator")) orchestrator = yield* agent(b.blockId, "orchestrator")
        else if (b.label === runnerName) runner = yield* agent(b.blockId, "runner")
        else if (b.label !== mapName && b.label !== attentionName) {
          const { role, task } = parseTab(b.windowLabel)
          hqContributors.push(yield* agent(b.blockId, role, task))
        }
      }
      continue
    }
    const project = s.label.slice(projectPrefix.length)
    let lead: Agent | undefined
    const contributors: Array<Agent> = []
    for (const b of blocks) {
      if (b.label === standingName("lead", project)) lead = yield* agent(b.blockId, "lead")
      else {
        const { role, task } = parseTab(b.windowLabel)
        contributors.push(yield* agent(b.blockId, role, task))
      }
    }
    projects.push({ project, sessionId: s.session_id, ...(lead === undefined ? {} : { lead }), contributors })
  }
  return {
    ...(hqSessionId === undefined ? {} : { hqSessionId }),
    ...(orchestrator === undefined ? {} : { orchestrator }),
    ...(runner === undefined ? {} : { runner }),
    hqContributors,
    projects,
  } satisfies Snapshot
})

// --- Drawing ------------------------------------------------------------------------------------

const esc = "\x1b["
const paint = (code: string) => (text: string) => `${esc}${code}m${text}${esc}0m`
const dim = paint("2")
const bold = paint("1")
const yellow = paint("33")
const red = paint("31")
const green = paint("32")
const cyan = paint("36")
const magenta = paint("35")

const spinner = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

/** An agent's state as a word: what its program reports, else whether its process runs. */
export const stateOf = (a: Agent | undefined): string =>
  a === undefined ? "absent" : !a.alive ? "exited" : a.status?.state ?? "running"

const badge = (state: string, frame: number): string => {
  switch (state) {
    case "working":
      return yellow(`${spinner[frame % spinner.length]} working`)
    case "blocked":
      return red("▲ blocked")
    case "done":
      return green("✓ done   ")
    case "error":
      return red("✗ error  ")
    case "idle":
      return dim("○ idle   ")
    case "running":
      return cyan("● running")
    case "exited":
      return dim("✗ exited ")
    default:
      return dim("· absent ")
  }
}

const clip = (text: string, width: number) => (width <= 1 ? "" : text.length > width ? text.slice(0, width - 1) + "…" : text)

/** Severity, worst first: what one project, or the board, shows as its own state. */
const rank = ["blocked", "error", "working", "done", "idle", "running"]
export const worst = (states: ReadonlyArray<string>): string =>
  states.filter((s) => rank.includes(s)).sort((x, y) => rank.indexOf(x) - rank.indexOf(y))[0] ?? "idle"

const projectAgents = (p: ProjectNode) => [...(p.lead === undefined ? [] : [p.lead]), ...p.contributors]

/** The map as lines of text, `width` columns wide; `frame` turns the spinners. */
export const render = (snap: Snapshot, options: { width: number; frame: number; now: Date; note?: string }): ReadonlyArray<string> => {
  const { width, frame } = options
  const lines: Array<string> = []
  const row = (prefix: string, name: string, a: Agent | undefined) => {
    const state = stateOf(a)
    const head = `${prefix}${name.padEnd(Math.max(0, 24 - visible(prefix)))} `
    const msg = a?.status?.msg ?? ""
    const room = width - visible(head) - 11
    lines.push(`${head}${badge(state, frame)}  ${dim(clip(msg, room))}`)
  }
  const clock = options.now.toTimeString().slice(0, 8)
  lines.push(`${bold(`${roleIcon.orchestrator} agent-board HQ`)}${" ".repeat(Math.max(1, width - 17 - clock.length))}${dim(clock)}`)
  lines.push(dim("─".repeat(Math.max(0, width))))
  const questions = snap.questions ?? []
  if (questions.length > 0) {
    lines.push(red(bold(`❓ ${questions.length} waiting on you`)))
    for (const q of questions) {
      const head = `  #${q.task} ${q.project === undefined ? "HQ" : `📁 ${q.project}`} · ${ago(options.now, q.at)}`
      lines.push(`${magenta(head)}`)
      lines.push(`    ${clip(q.question, width - 4)}`)
    }
    lines.push(dim(clip(`  reply in the thread, or: agent-board answer <#> "…"`, width)))
    lines.push(dim("─".repeat(Math.max(0, width))))
  }
  row("", `${roleIcon.orchestrator} orchestrator`, snap.orchestrator)
  row("", "⚙ runner", snap.runner)
  for (const a of snap.hqContributors) row("  ", `${roleIcon[a.role] ?? "•"} ${a.role} ${a.task ?? ""}`, a)
  lines.push(dim("│"))
  if (snap.projects.length === 0) lines.push(`${dim("└─")} ${dim("no project sessions yet")}`)
  snap.projects.forEach((p, i) => {
    const last = i === snap.projects.length - 1
    const state = worst(projectAgents(p).map(stateOf))
    const key = i < 9 ? magenta(`[${i + 1}]`) : "   "
    const asks = questions.filter((q) => q.project === p.project).length
    const flag = asks > 0 ? `  ${red(`❓ ${asks}`)}` : ""
    lines.push(`${dim(last ? "└─" : "├─")} ${key} ${bold(`📁 ${p.project}`)}  ${badge(state, frame)}${flag}`)
    const bar = last ? "    " : dim("│   ")
    row(`${bar}${dim(p.contributors.length > 0 ? "├ " : "└ ")}`, `${roleIcon.lead} lead`, p.lead)
    p.contributors.forEach((a, j) => {
      const tick = j === p.contributors.length - 1 ? "└ " : "├ "
      row(`${bar}${dim(tick)}`, `${roleIcon[a.role] ?? "•"} ${a.role} ${a.task ?? ""}`, a)
    })
  })
  lines.push("")
  lines.push(dim(clip("[0] HQ · [1-9] project · q quit", width)))
  if (options.note !== undefined) lines.push(yellow(clip(options.note, width)))
  return lines
}

/** `3m`, `2h`, `1d`: how long a question has waited. */
const ago = (now: Date, at: Date) => {
  const s = Math.max(0, Math.round((now.getTime() - at.getTime()) / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`
}

// eslint-disable-next-line no-control-regex
const visible = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "").length

// --- OSC 7501 -----------------------------------------------------------------------------------

const b64 = (text: string) => Buffer.from(text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 200), "utf8").toString("base64")
/** An OSC 7501 record id segment: 1 to 32 of `A-Za-z0-9_.+-`. */
export const recordId = (project: string) => (project.replace(/[^A-Za-z0-9_.+-]+/g, "-").slice(0, 32) || "project")

/** What the map last told Rex: the record ids it reported, and its reports (clears left out), joined. */
export interface Sent {
  readonly ids: ReadonlySet<string>
  readonly text: string
}
export const nothingSent: Sent = { ids: new Set(), text: "" }

/**
 * The OSC 7501 text to write for this snapshot, and what the map has then told Rex. The text is
 * empty when the reports are the ones last sent: Rex notifies the owner on every report it gets.
 * Clears for gone projects go out with the change that dropped them, and are not compared.
 */
export const changedReports = (snap: Snapshot, last: Sent): { send: string; sent: Sent } => {
  const out = statusReports(snap, last.ids)
  const text = statusReports(snap, new Set()).reports.join("")
  return { send: text === last.text ? "" : out.reports.join(""), sent: { ids: out.ids, text } }
}

/** One report per project (`id=<project>`), a `clear` for projects gone since `before`, and the board's own root record. */
export const statusReports = (snap: Snapshot, before: ReadonlySet<string>): { reports: ReadonlyArray<string>; ids: ReadonlySet<string> } => {
  const osc = (pairs: string) => `\x1b]7501;${pairs}\x1b\\`
  const reports: Array<string> = []
  const ids = new Set<string>()
  const counts = new Map<string, number>()
  const questions = snap.questions ?? []
  for (const p of snap.projects) {
    const agents = projectAgents(p)
    const asks = questions.filter((q) => q.project === p.project).length
    const state = asks > 0 ? "blocked" : worst(agents.map(stateOf))
    const reported = state === "running" ? "idle" : state
    const id = recordId(p.project)
    ids.add(id)
    const busy = agents.filter((a) => stateOf(a) === "working").length
    const msg = asks > 0 ? `${asks} question${asks === 1 ? "" : "s"} for you` : `${agents.length} agents, ${busy} working`
    reports.push(osc(`id=${id}:state=${reported}${asks > 0 ? ":kind=question" : ""}:app=agent-board:title=${b64(p.project)}:msg=${b64(msg)}`))
    for (const a of agents) counts.set(stateOf(a), (counts.get(stateOf(a)) ?? 0) + 1)
  }
  for (const id of before) if (!ids.has(id)) reports.push(osc(`id=${id}:state=clear`))
  if (questions.length > 0) {
    const first = questions[0]!
    reports.push(osc(`state=blocked:kind=question:app=agent-board:msg=${b64(`${questions.length} waiting on you: ${first.question}`)}`))
    return { reports, ids }
  }
  const states = [...counts.keys()]
  const root = worst(states)
  const summary = ["working", "blocked", "done", "idle"].flatMap((s) => counts.get(s) ? [`${counts.get(s)} ${s}`] : []).join(", ")
  reports.push(osc(`state=${root === "running" ? "idle" : root}:app=agent-board:msg=${b64(`${snap.projects.length} projects: ${summary || "quiet"}`)}`))
  return { reports, ids }
}
