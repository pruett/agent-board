/**
 * The HQ map: one picture of the orchestrator's HQ and every project session it runs. The questions
 * waiting on the owner come from the board (the caller passes them in); everything else is read from
 * Rex (session and tab layout, each terminal's process, and the OSC 7501 status Claude Code
 * reports). `snapshot` reads, `render` draws, `statusReports` turns the whole board into OSC 7501
 * records so HQ's own tab shows what its projects are doing.
 */
import { Effect, Option, Schema } from "effect"
import { type AgentStatus, blocksOf, makeClient } from "./rex.ts"
import { boardName, gatewayName, hqLabel, mapName, postgresName, projectPrefix, roleIcon, runnerName, standingName } from "./index.ts"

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
  /** The role whose question it is: a lead or contributor's ask passed up, else the orchestrator's own. */
  readonly asker?: string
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
  /**
   * Why the last read of the owner's questions failed, when it did: the map then shows an error
   * line, never "nothing needs you", and `questions` are the last ones it could read.
   */
  readonly questionsError?: string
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
        else if (b.label !== mapName && b.label !== boardName && b.label !== gatewayName && b.label !== postgresName) {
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

// --- Needs you ---------------------------------------------------------------------------------

/** One thing that needs the owner: a question to answer, or an agent whose terminal is blocked or failed. */
export type AttentionItem =
  | { readonly _tag: "Question"; readonly ask: OwnerAsk }
  | { readonly _tag: "Agent"; readonly agent: Agent; readonly where: string }

/** The keys that pick a "needs you" item; digits are the projects', q quits. */
export const itemKeys = "abcdefghijklmnoprstuvwxyz"

const needsPerson = (a: Agent) => a.alive && (a.status?.state === "blocked" || a.status?.state === "error")

/** Everything that needs the owner: questions oldest first, then blocked agents, then failed ones. */
export const items = (snap: Snapshot): ReadonlyArray<AttentionItem> => {
  const agents: Array<AttentionItem> = []
  const add = (a: Agent | undefined, where: string) => {
    if (a !== undefined && needsPerson(a)) agents.push({ _tag: "Agent", agent: a, where })
  }
  add(snap.orchestrator, "HQ")
  for (const a of snap.hqContributors) add(a, "HQ")
  for (const p of snap.projects) {
    add(p.lead, `📁 ${p.project}`)
    for (const a of p.contributors) add(a, `📁 ${p.project}`)
  }
  const failedLast = (x: AttentionItem) => (x._tag === "Agent" && x.agent.status?.state === "error" ? 1 : 0)
  return [
    ...[...(snap.questions ?? [])].sort((a, b) => a.at.getTime() - b.at.getTime()).map((ask) => ({ _tag: "Question" as const, ask })),
    ...agents.sort((a, b) => failedLast(a) - failedLast(b)),
  ]
}

/**
 * Show an agent's terminal: focus its block in its session, then ask the app to switch to that
 * session (needs Rex's Remote Control). Returns Rex's complaint, if any.
 */
export const jump = (blockId: string) =>
  Effect.gen(function*() {
    const rex = yield* makeClient
    const holder = yield* rex.sessionOf("map", blockId)
    if (Option.isNone(holder)) return "its terminal is gone"
    yield* rex.api("map", "session.focus_block", { session_id: holder.value.sessionId, block_id: blockId }, Schema.Unknown).pipe(Effect.ignore)
    const shown = yield* rex.rex(["--timeout", "3s", "do", "session.select", `session_id=${holder.value.sessionId}`])
    return shown.exitCode === 0 ? undefined : shown.stderr.trim().split("\n")[0] || `rex exited ${shown.exitCode}`
  }).pipe(Effect.catch((e) => Effect.succeed(String((e as { reason?: string }).reason ?? e))))

/** The answer being typed in the map: to which task, under which response id, and the text so far. */
export interface Answering {
  readonly task: string
  readonly response: string
  readonly text: string
}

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
export const render = (
  snap: Snapshot,
  options: { width: number; frame: number; now: Date; note?: string; answering?: Answering },
): ReadonlyArray<string> => {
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
  const list = items(snap)
  if (snap.questionsError !== undefined) {
    lines.push(red(bold(clip(`⚠ the board could not be read: ${snap.questionsError}`, width))))
    lines.push(dim(clip("  questions for you may be missing until it can; trying again", width)))
  }
  if (list.length > 0) {
    lines.push(red(bold(`📥 needs you (${list.length})`)))
    list.forEach((item, i) => {
      const key = magenta(`[${itemKeys[i] ?? " "}]`)
      if (item._tag === "Question") {
        const q = item.ask
        const chosen = options.answering?.task === q.task
        const head = `#${q.task} ${q.project === undefined ? "HQ" : `📁 ${q.project}`} · ${ago(options.now, q.at)}`
        lines.push(`${key} ❓ ${chosen ? bold(head) : magenta(head)}`)
        lines.push(`    ${clip(q.question, width - 4)}`)
      } else {
        const a = item.agent
        const what = a.status?.state === "error" ? red("✗ failed") : red(`▲ ${a.status?.kind ?? "blocked"}`)
        lines.push(`${key} ${roleIcon[a.role] ?? "•"} ${a.role}${a.task === undefined ? "" : ` ${a.task}`} ${dim(item.where)} ${what}`)
        if (a.status?.msg) lines.push(`    ${dim(clip(a.status.msg, width - 4))}`)
      }
    })
    if (options.answering !== undefined) {
      const { task, response, text } = options.answering
      lines.push(`${bold(`answer #${task} ›`)} ${text}\x1b[7m \x1b[0m`)
      lines.push(dim(clip(`  response ${response} · enter send · esc cancel`, width)))
    } else {
      lines.push(dim(clip("  [a-z] read and answer a question, or show a blocked agent", width)))
    }
    lines.push(dim("─".repeat(Math.max(0, width))))
  } else if (snap.questionsError !== undefined) {
    lines.push(dim("─".repeat(Math.max(0, width))))
  } else {
    lines.push(`${green("📥 nothing needs you")}${dim(clip("  · ⌘K Agent Board: Needs You…", width - 21))}`)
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
  lines.push(dim(clip(`[0] HQ · [1-9] project${list.length > 0 ? " · [a-z] needs you" : ""} · q quit`, width)))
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


/** The OSC 7501 record id for a question waiting on the owner: `ask-<task>`. */
export const askRecordId = (task: string) => recordId(`ask-${task}`)

/**
 * One report per project (`id=<project>`), one blocked report per question waiting on the owner
 * (`id=ask-<task>`, kind question, so each shows in Rex's Activity list and can badge the Dock and
 * notify), a `clear` for records gone since `before`, and the board's own root record. Projects and
 * the root report their agents only: each question already has its own record.
 */
export const statusReports = (snap: Snapshot, before: ReadonlySet<string>): { reports: ReadonlyArray<string>; ids: ReadonlySet<string> } => {
  const osc = (pairs: string) => `\x1b]7501;${pairs}\x1b\\`
  const reports: Array<string> = []
  const ids = new Set<string>()
  const counts = new Map<string, number>()
  const questions = snap.questions ?? []
  for (const p of snap.projects) {
    const agents = projectAgents(p)
    const asks = questions.filter((q) => q.project === p.project).length
    const state = worst(agents.map(stateOf))
    const reported = state === "running" ? "idle" : state
    const id = recordId(p.project)
    ids.add(id)
    const busy = agents.filter((a) => stateOf(a) === "working").length
    const asking = asks > 0 ? `, ${asks} question${asks === 1 ? "" : "s"} for you` : ""
    reports.push(osc(`id=${id}:state=${reported}:app=agent-board:title=${b64(p.project)}:msg=${b64(`${agents.length} agents, ${busy} working${asking}`)}`))
    for (const a of agents) counts.set(stateOf(a), (counts.get(stateOf(a)) ?? 0) + 1)
  }
  for (const q of questions) {
    const id = askRecordId(q.task)
    ids.add(id)
    const title = `#${q.task} ${q.project === undefined ? "HQ" : q.project}`
    reports.push(osc(`id=${id}:state=blocked:kind=question:app=agent-board:title=${b64(title)}:msg=${b64(q.question)}`))
  }
  for (const id of before) if (!ids.has(id)) reports.push(osc(`id=${id}:state=clear`))
  const root = worst([...counts.keys()])
  const summary = ["working", "blocked", "done", "idle"].flatMap((s) => counts.get(s) ? [`${counts.get(s)} ${s}`] : []).join(", ")
  const asking = questions.length > 0 ? ` · ${questions.length} waiting on you` : ""
  reports.push(osc(`state=${root === "running" ? "idle" : root}:app=agent-board:msg=${b64(`${snap.projects.length} projects: ${summary || "quiet"}${asking}`)}`))
  return { reports, ids }
}
