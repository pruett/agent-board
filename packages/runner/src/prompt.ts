/**
 * The prompt a session starts with, rendered from a template. Every sentence in it is data: the
 * template, the role prompts, one line per verb and the other fixed texts are the agents file's
 * `prompt` (built in from `packages/cli/config.defaults.toml`; a machine may override any of them),
 * passed in here as `PromptTexts`. A pure function of what the CLI read.
 *
 * Placeholders: `{{role}}`, `{{env}}` (the session's variables, one `KEY=value` a line), `{{commands}}`
 * (the agent-board commands this role may use), `{{role_prompt}}` (how the role behaves and what it
 * does), `{{notes}}` (a `## Notes` section, or nothing), `{{task}}` (the task and its thread), and
 * `{{manual}}` (the CLI's full manual). An unknown placeholder is left as it is. The smaller texts
 * have their own: `{{finishing_verbs}}` in `finishing`; `{{task_id}}`, `{{from}}`, `{{for}}`,
 * `{{channel}}`, `{{project}}` and `{{kind}}` in `task`.
 *
 * A role with a `phase` gets that phase's prompt instead (`buildPhasePrompt`): its `prompt.md` is the
 * whole head, with no template, Environment or Commands section.
 */
import { DateTime, Option, Result } from "effect"
import {
  allowedVerbs,
  intentKinds,
  type IntentsFile,
  type Note,
  parseProposalLine,
  type Role,
  type Thread,
  type Verb,
  verbs,
} from "@agent-board/protocol"
import { type AgentsConfig, AgentsError, type AgentsFile, joinText, type PhaseSet, type Text } from "./agents.ts"

/** The prompt's texts, resolved: each a plain string, every one present. */
export interface PromptTexts {
  /** The template every session's prompt is rendered from, unless the machine names a `templateFile`. */
  readonly template: string
  /** What the idle orchestrator is told in place of a task. */
  readonly idle: string
  /** One line per verb: how to call it and what it does. */
  readonly commands: Readonly<Record<Verb, string>>
  /** The line for the reading commands, after the verbs. */
  readonly reading: string
  /** How a task ends; `{{finishing_verbs}}` lists the role's finishing verbs. */
  readonly finishing: string
  /** For a role that can stand (it waits): how a standing session takes its tasks. */
  readonly standing: string
  /** The notes section's heading. */
  readonly notes: string
  /** The task section's pieces. */
  readonly task: {
    readonly heading: string
    readonly from: string
    readonly project: string
    readonly brief: string
    readonly thread: string
    readonly assigned: string
    readonly tag: string
  }
  /** The built-in role prompts; the board's role description, when set, wins over them. */
  readonly roles: Readonly<Record<Exclude<Role, "owner">, string>>
}

/** What a prompt is made of. */
export interface PromptInput {
  /** The texts the prompt is assembled from. */
  readonly texts: PromptTexts
  /** The machine's own template (its `templateFile`); `texts.template` when absent. */
  readonly template?: string
  /** The CLI's full manual, for a template that asks for `{{manual}}`. */
  readonly manual?: string
  /** The role the session runs as. */
  readonly role: Role
  /** How the role behaves and what it does: the machine's role prompt, the board's entry, else the built-in. */
  readonly roleDescription: string
  /** Notes from context; any aimed at another role are left out. */
  readonly notes: ReadonlyArray<Note>
  /** The task and every message in its thread, oldest first; `taskText` stands in when absent (a preview). */
  readonly thread?: Thread
  readonly taskText?: string
  /** The session's environment, shown as `{{env}}`. */
  readonly env?: Readonly<Record<string, string>>
}

/**
 * The agents file's `prompt` as `PromptTexts`; fails naming each text it lacks (a machine that
 * removed one with `null`, say).
 */
export const promptTexts = (file: AgentsFile): Result.Result<PromptTexts, AgentsError> => {
  const p = file.prompt ?? {}
  const missing: Array<string> = []
  const get = (key: string, text: Text | undefined): string => {
    if (text === undefined) missing.push(`prompt.${key}`)
    return text === undefined ? "" : joinText(text)
  }
  const texts: PromptTexts = {
    template: get("template", p.template),
    idle: get("idle", p.idle),
    commands: Object.fromEntries(verbs.map((v) => [v, get(`commands.${v}`, p.commands?.[v])])) as Record<Verb, string>,
    reading: get("reading", p.reading),
    finishing: get("finishing", p.finishing),
    standing: get("standing", p.standing),
    notes: get("notes", p.notes),
    task: {
      heading: get("task.heading", p.task?.heading),
      from: get("task.from", p.task?.from),
      project: get("task.project", p.task?.project),
      brief: get("task.brief", p.task?.brief),
      thread: get("task.thread", p.task?.thread),
      assigned: get("task.assigned", p.task?.assigned),
      tag: get("task.tag", p.task?.tag),
    },
    roles: {
      orchestrator: get("roles.orchestrator", p.roles?.orchestrator),
      lead: get("roles.lead", p.roles?.lead),
      implementer: get("roles.implementer", p.roles?.implementer),
      reviewer: get("roles.reviewer", p.roles?.reviewer),
      researcher: get("roles.researcher", p.roles?.researcher),
    },
  }
  return missing.length === 0
    ? Result.succeed(texts)
    : Result.fail(new AgentsError({ reason: `the agents file has no ${missing.join(", ")}` }))
}

/** Fill `{{placeholders}}` from `values`; an unknown one is left as it is. */
const fill = (text: string, values: Readonly<Record<string, string>>): string =>
  text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (whole, key: string) => values[key] ?? whole)

/** The commands a role may use, then the reading commands, then how a task ends. */
export const commandsFor = (role: Role, texts: PromptTexts): string => {
  const roleVerbs = allowedVerbs(role)
  const finishing = (["done", "fail", "ask", "wait"] as const).filter((v) => roleVerbs.includes(v))
  return [
    ...roleVerbs.map((v) => `- ${texts.commands[v]}`),
    `- ${texts.reading}`,
    "",
    fill(texts.finishing, { finishing_verbs: finishing.join(", ") }),
    ...(roleVerbs.includes("wait") ? ["", texts.standing] : []),
  ].join("\n")
}

/** Render the prompt from its template. */
export const buildPrompt = (input: PromptInput): string => {
  const { texts } = input
  const notes = input.notes.filter((note) => note.role === undefined || note.role === input.role)
  const values: Record<string, string> = {
    role: input.role,
    env: Object.entries(input.env ?? {}).map(([k, v]) => `${k}=${v}`).join("\n"),
    commands: commandsFor(input.role, texts),
    role_prompt: input.roleDescription.trim(),
    notes: notes.length === 0 ? "" : section(texts.notes, notes.map((note) => `- ${note.text.trim()}`).join("\n")),
    // A role that can stand (it waits) is told the task's id for --task, as every later task is.
    task: input.thread === undefined
      ? (input.taskText ?? "")
      : allowedVerbs(input.role).includes("wait")
      ? taskMessage(input.thread, texts).trimEnd()
      : taskSection(input.thread, texts),
    manual: (input.manual ?? "").trim(),
  }
  return fill(input.template ?? texts.template, values).replace(/\n{3,}/g, "\n\n").trim() + "\n"
}

/**
 * The task alone, for a standing session that already has its prompt: the task section, then which
 * task to name in the verbs, since a standing session has no AGENT_BOARD_TASK.
 */
export const taskMessage = (thread: Thread, texts: PromptTexts): string =>
  `${taskSection(thread, texts)}\n\n${fill(texts.task.tag, { task_id: thread.task.id })}\n`

const taskSection = (thread: Thread, texts: PromptTexts): string => {
  const { task } = thread
  const t = texts.task
  // The thread opens with the task's root, whose text is the brief; it is shown once, as the brief.
  const messages = thread.messages.filter((m, i) => !(i === 0 && m.text.trim() === task.brief.trim()))
  const assigned = thread.assigned ?? []
  const project = Option.match(task.project, { onNone: () => "", onSome: (p) => fill(t.project, { project: p }) })
  return section(
    fill(t.heading, { task_id: task.id }),
    [
      fill(t.from, { from: task.from, for: task.for, channel: task.channel, project, kind: task.kind }),
      "",
      `### ${t.brief}`,
      "",
      task.brief.trim(),
      ...(messages.length === 0 ? [] : [
        "",
        `### ${t.thread}`,
        "",
        messages.map((m) => `${m.from} · ${DateTime.formatIso(m.at)}\n${m.text.trim()}`).join("\n\n"),
      ]),
      ...(assigned.length === 0 ? [] : [
        "",
        `### ${t.assigned}`,
        "",
        assigned.map((a) => {
          const where = Option.match(a.project, { onNone: () => "", onSome: (p) => ` [${p}]` })
          const result = Option.match(a.result, { onNone: () => "", onSome: (r) => `: ${r.trim()}` })
          return `- #${a.id} ${a.for}${where} ${a.state}${result}`
        }).join("\n"),
      ]),
    ].join("\n"),
  )
}

const section = (heading: string, body: string): string => `## ${heading}\n\n${body.trim()}`

/** What a phase's prompt is assembled from. */
export interface PhasePromptInput {
  /** The phases, as loaded. */
  readonly phases: PhaseSet
  /** The phase the session is for: a key of `phases.phases`. */
  readonly phase: string
  /** The agents file, for `[agents]` and `[routes]`. */
  readonly file: AgentsFile
  /** The role the session runs as; notes aimed at another role are left out. */
  readonly role?: Role
  /** Notes from context; until the org rules doc exists they fill `{{org_rules}}`. */
  readonly notes?: ReadonlyArray<Note>
  /** The task and its thread; without one (a preview) the task's placeholders stay as they are. */
  readonly thread?: Thread
  /** Where the session runs. */
  readonly workspace?: string
}

/**
 * The session prompt for a phase: the phase's `prompt.md` is the whole head (docs/design/phases.md,
 * "Prompts"), with the placeholders the runner can fill today filled and any other left as it is.
 *
 * Filled: `{{phase}}`; `{{routes}}` (from `[routes]` and `[agents]`); `{{other_intents}}` (each
 * intent's `do` from intents.toml, those with one); `{{<stem>_template}}` for each other Markdown file
 * in the phase's folder (`{{prd_template}}` from prd.md); `{{org_rules}}` (the board's notes for the
 * role, until the org rules doc exists; nothing when there are none). With a task: `{{task_row}}`
 * (its brief), `{{task_id}}` (when the brief is a PRD Tasks row, its first cell), `{{project}}`,
 * `{{request}}` (the owner's words, for a request the owner
 * filed), and from the classifier's line in its thread `{{intent}}`, `{{probability}}`,
 * `{{jev_project}}` and `{{intent_meaning}}`. With a workspace: `{{workspace}}`.
 */
export const buildPhasePrompt = (input: PhasePromptInput): Result.Result<string, AgentsError> => {
  const phase = input.phases.phases[input.phase]
  const broken = input.phases.broken?.[input.phase]
  if (broken !== undefined) return Result.fail(new AgentsError({ reason: broken }))
  if (phase === undefined) {
    const known = Object.keys(input.phases.phases)
    return Result.fail(new AgentsError({ reason: `no phase ${input.phase} (there are: ${known.join(", ") || "none"})` }))
  }
  const notes = (input.notes ?? []).filter((note) => note.role === undefined || note.role === input.role)
  const values: Record<string, string> = {
    phase: input.phase,
    routes: routesText(input.file, input.phases.order),
    other_intents: otherIntents(input.phases.intents),
    org_rules: notes.length === 0 ? "" : section("Notes", notes.map((note) => `- ${note.text.trim()}`).join("\n")),
    ...Object.fromEntries(Object.entries(phase.files).map(([stem, text]) => [`${stem}_template`, text.trim()])),
    ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
    ...(input.thread === undefined ? {} : taskValues(input.thread, input.phases.intents)),
  }
  return Result.succeed(fill(phase.prompt, values).replace(/\n{3,}/g, "\n\n").trim() + "\n")
}

/**
 * A phase's prompt from the agents config: its phases and its `[agents]` and `[routes]`. Fails with
 * why when the phases could not be read, the phase does not exist, or its files did not load.
 */
export const agentPhasePrompt = (
  agents: AgentsConfig,
  input: Omit<PhasePromptInput, "phases" | "file">,
): Result.Result<string, AgentsError> =>
  agents.phases === undefined
    ? Result.fail(new AgentsError({ reason: agents.phasesError ?? "no phases loaded" }))
    : buildPhasePrompt({ ...input, phases: agents.phases, file: agents.file })

/** The task's placeholders, and the classifier's proposal when its thread has one. */
const taskValues = (thread: Thread, intents: IntentsFile): Record<string, string> => {
  const { task } = thread
  const proposal = thread.messages.map((m) => parseProposalLine(m.text)).find(Option.isSome)
  // A brief that is a PRD Tasks row (`T1 | what | files | after | agent`) names the row's id.
  const rowId = /^([A-Za-z0-9-]+)\s*\|/.exec(task.brief.trim())?.[1]
  return {
    ...(rowId === undefined ? {} : { task_id: rowId }),
    task_row: task.brief.trim(),
    ...Option.match(task.project, { onNone: () => ({}), onSome: (project) => ({ project }) }),
    ...(task.kind === "request" ? { request: task.brief.trim() } : {}),
    ...(proposal === undefined ? {} : {
      intent: proposal.value.intent,
      probability: proposal.value.probability.toFixed(2),
      jev_project: Option.match(proposal.value.project, { onNone: () => "", onSome: (p) => `, project ${p}` }),
      intent_meaning: intents[proposal.value.intent].meaning,
    }),
  }
}

/** Each intent that has a `do`, one line each: `- rule: update the org rules ...`. */
export const otherIntents = (intents: IntentsFile): string =>
  intentKinds.filter((k) => intents[k].do.trim() !== "").map((k) => `- ${k}: ${intents[k].do.trim()}`).join("\n")

/**
 * The routes as the intake reads them, one line per kind of task in the pipeline's order, then
 * "anything else → open for any bot to claim":
 *
 *     - build in web      → devin-cloud  (Devin, cloud)
 *     - review            → codex        (local)
 */
export const routesText = (file: AgentsFile, order: ReadonlyArray<string> = []): string => {
  const routes = Object.entries(file.routes ?? {})
  const rank = (phase: string) => (order.includes(phase) ? order.indexOf(phase) : order.length)
  const rows = routes
    .map((route, i) => ({ route, i }))
    .sort((a, b) => rank(a.route[0]) - rank(b.route[0]) || a.i - b.i)
    .flatMap(({ route: [phase, to] }) =>
      typeof to === "string" ? [[phase, to] as const] : Object.entries(to).map(([area, agent]) => [`${phase} in ${area}`, agent] as const)
    )
  const kindWidth = Math.max(0, ...rows.map(([kind]) => kind.length))
  const agentWidth = Math.max(0, ...rows.map(([, agent]) => agent.length))
  const lines = rows.map(([kind, agent]) => {
    const entry = file.agents?.[agent]
    const about = entry === undefined ? "no [agents] entry" : entry.about ?? entry.reach
    return `- ${kind.padEnd(kindWidth)}  → ${agent.padEnd(agentWidth)}  (${about})`
  })
  return [...lines, `- ${"anything else".padEnd(kindWidth)}  → open for any bot to claim`].join("\n")
}
