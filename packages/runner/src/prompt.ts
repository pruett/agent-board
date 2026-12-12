/**
 * The prompt a session starts with, rendered from a template. Every sentence in it is data: the
 * template, the role prompts, one line per verb and the other fixed texts are the agents file's
 * `prompt` (in the machine's config.toml, which `config init` writes from packages/cli/template/config.toml),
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
  missesText,
  type IntentsFile,
  type Note,
  type OpenProject,
  parseProposalLine,
  type ProjectReport,
  prsText,
  projectLine,
  type Role,
  type Thread,
  type Verb,
  verbs,
} from "@agent-board/protocol"
import {
  type AgentEntry,
  type AgentsConfig,
  AgentsError,
  type AgentsFile,
  joinText,
  type PhaseSet,
  type Skill,
  type Text,
} from "./agents.ts"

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
  /** The role prompts; the board's role description, when set, wins over them. */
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

/** Whether a role's sessions stand: it waits, so one session (Herdr's) takes its tasks one after another. */
export const isStanding = (role: Role): boolean => role !== "owner" && allowedVerbs(role).includes("wait")

/**
 * A phase prompt for a role that stands: the phase's prompt, then how a standing session takes its
 * tasks and which task this is, since a standing session has no AGENT_BOARD_TASK. Other roles' as it is.
 */
export const standingPhasePrompt = (prompt: string, role: Role, taskId: string, texts: PromptTexts): string =>
  isStanding(role) ? `${prompt.trimEnd()}\n\n${texts.standing.trim()}\n\n${fill(texts.task.tag, { task_id: taskId })}\n` : prompt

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
  /** Notes from context; they fill `{{org_rules}}` only when no rules doc is given. */
  readonly notes?: ReadonlyArray<Note>
  /** The project's current PRD and its version: `{{prd}}`, `{{prd_version}}` (protocol `phaseDocs`). */
  readonly prd?: { readonly text: string; readonly version: number }
  /** The org rules doc's text: `{{org_rules}}`, in place of the notes. */
  readonly rules?: string
  /** Every open project with its PRD's goal and ticket: `{{open_projects}}`. */
  readonly openProjects?: ReadonlyArray<OpenProject>
  /** The task and its thread; without one (a preview) the task's placeholders stay as they are. */
  readonly thread?: Thread
  /** Where the session runs; the task's own `ab.workspace` label, when set, wins. */
  readonly workspace?: string
  /** The agent the session is for, a key of `[agents]`; else the task row's agent, else the phase's route. */
  readonly agent?: string
  /** The skills `{{skills}}` offers; `agentPhasePrompt` gives the phase's and the workspace repo's. */
  readonly skills?: ReadonlyArray<Skill>
  /** The project read whole (protocol `Read.report`): `{{prs}}` for the project's review, `{{misses}}` for learn. */
  readonly report?: ProjectReport
}

/** How a session's agent gets its skills: the `skills` of its `[agents]` entry. */
export type SkillsMode = AgentEntry["skills"]

/**
 * `{{skills}}` for an agent that gets skills this way: an index (`- name: description`) and how to
 * fetch one (mcp: the `get_skill` tool; cli: `agent-board skill show <name>`), or for inline each
 * skill's whole text in `<skill name="...">` tags. Nothing when there are none.
 */
export const skillsText = (mode: SkillsMode, skills: ReadonlyArray<Skill>): string => {
  if (skills.length === 0) return ""
  if (mode === "inline") return skills.map((s) => `<skill name="${s.name}">\n${s.text.trim()}\n</skill>`).join("\n\n")
  const how = mode === "mcp"
    ? "call the `get_skill` tool with its name"
    : "run `agent-board skill show <name>`"
  return [
    `When one of these skills' case comes up, ${how} and follow what it says:`,
    "",
    ...skills.map((s) => `- ${s.name}: ${s.description.trim() || "(no description)"}`),
  ].join("\n")
}

/**
 * The agent a phase session is for: the one named, else the task's `ab.agent`, else the task row's
 * (its fifth cell, `agent: X` or `X`), else the route for the phase (by the row's area, the files cell's `web:`, for a phase
 * routed by area).
 */
export const sessionAgentName = (input: Pick<PhasePromptInput, "agent" | "thread" | "phase" | "file">): string | undefined => {
  if (input.agent !== undefined) return input.agent
  if (input.thread?.agent !== undefined) return input.thread.agent
  const cells = input.thread === undefined ? [] : input.thread.task.brief.trim().split("\n")[0]!.split("|").map((c) => c.trim())
  if (cells.length >= 5) {
    const named = cells[4]!.replace(/^agent:\s*/, "")
    if (named !== "" && named !== "open") return named
  }
  const route = input.file.routes?.[input.phase]
  if (typeof route === "string") return route
  const area = cells.length >= 3 ? /^([A-Za-z0-9_-]+):/.exec(cells[2]!)?.[1] : undefined
  return route === undefined || area === undefined ? undefined : route[area]
}

/** The skills mode of the session's agent; `cli` when it names none with an `[agents]` entry (a session the runner here starts). */
export const sessionSkillsMode = (input: Pick<PhasePromptInput, "agent" | "thread" | "phase" | "file">): SkillsMode => {
  const name = sessionAgentName(input)
  return (name === undefined ? undefined : input.file.agents?.[name]?.skills) ?? "cli"
}

/** Skills by name, the first of each name kept. */
export const uniqueSkills = (skills: ReadonlyArray<Skill>): ReadonlyArray<Skill> => {
  const seen = new Set<string>()
  return skills.filter((s) => (seen.has(s.name) ? false : (seen.add(s.name), true)))
}

/**
 * The session prompt for a phase: the phase's `prompt.md` is the whole head (docs/design/phases.md,
 * "Prompts"), with the placeholders the runner can fill today filled and any other left as it is.
 *
 * Filled: `{{phase}}`; `{{routes}}` (from `[routes]` and `[agents]`); `{{other_intents}}` (each
 * intent's `do` from config.toml's [intents], those with one); `{{<stem>_template}}` for each other Markdown file
 * in the phase's folder (`{{prd_template}}` from prd.md); `{{org_rules}}` (the org rules doc under
 * `## Org rules`; without one, the board's notes for the role; nothing when there are neither);
 * `{{prd}}` and `{{prd_version}}` (the project's current PRD); `{{open_projects}}` (an `## Open
 * projects` section, one `name: goal · ticket` line each); `{{skills}}` (`skillsText` for the
 * session agent's `skills` setting, `sessionSkillsMode`; nothing when there are none). With a task: `{{task_row}}`
 * (its brief), `{{task_id}}` (when the brief is a PRD Tasks row, its first cell), `{{project}}`,
 * `{{request}}` (the owner's words, for a request the owner
 * filed), and from the classifier's line in its thread `{{intent}}`, `{{probability}}`,
 * `{{jev_project}}` and `{{intent_meaning}}`, and from its labels `{{branch}}` and `{{workspace}}`
 * (over the workspace given). A placeholder whose data isn't given stays as it is.
 *
 * A phase task's own data, always filled (a fallback line when the board has none): `{{base}}`
 * (`ab.base`), `{{pr}}` and `{{head_sha}}` (`ab.pr`, `ab.head`), `{{returned}}` (a section with the
 * findings verify or review sent back; nothing for a build that was not sent back), `{{proof}}`
 * (verify's result, for review), `{{prs}}` (one line per row's PR, `prsText`) and `{{misses}}`
 * (`missesText`), both from `report`. What a project-level phase works on (`scopeValues`):
 * `{{review_scope}}`, `{{close_ticket}}`, `{{made_by}}`, `{{closed_scope}}` and `{{request_flag}}` (` --request <r>` for a
 * request's closing review and learn; nothing, and the old text, for the project's). How the closing
 * review merges (`mergeValues`, from its `ab.merge`): `{{merge_job}}`, `{{merge_ask}}` and `{{merge_start}}`.
 *
 * Which prompt: a phase task with no Tasks row (no `ab.row`; the project's review) gets the folder's
 * `project.md` when it has one; every other task gets `prompt.md`.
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
  const thread = input.thread
  const projectLevel = thread?.phase !== undefined && thread.row === undefined && phase.files.project !== undefined
  const values: Record<string, string> = {
    phase: input.phase,
    routes: routesText(input.file, input.phases.order),
    other_intents: otherIntents(input.phases.intents),
    org_rules: input.rules !== undefined && input.rules.trim() !== ""
      ? section("Org rules", input.rules)
      : notes.length === 0
      ? ""
      : section("Notes", notes.map((note) => `- ${note.text.trim()}`).join("\n")),
    ...(input.prd === undefined ? {} : { prd: input.prd.text.trim(), prd_version: String(input.prd.version) }),
    ...(input.openProjects === undefined ? {} : {
      open_projects: input.openProjects.length === 0
        ? ""
        : section("Open projects", input.openProjects.map((p) => `- ${projectLine(p)}`).join("\n")),
    }),
    skills: skillsText(sessionSkillsMode(input), uniqueSkills(input.skills ?? phase.skills ?? [])),
    ...Object.fromEntries(
      Object.entries(phase.files).filter(([stem]) => stem !== "project").map(([stem, text]) => [`${stem}_template`, text.trim()]),
    ),
    base: thread?.base ?? "origin/HEAD",
    pr: thread?.pr ?? "The PR build opened (its link is in build's result)",
    head_sha: thread?.head ?? "its current head",
    returned: thread?.returned === undefined
      ? ""
      : section("Sent back", `Verify or review sent this task back. Its findings:\n\n<findings>\n${thread.returned.trim()}\n</findings>`),
    proof: thread?.proof?.trim() ?? "Verify recorded no proof on the board: every acceptance item is missing its evidence.",
    prs: input.report === undefined ? "The board has no report of this project's PRs." : prsText(input.report, thread?.request),
    misses: input.report === undefined ? "The board has no report of this project's misses." : missesText(input.report, thread?.request),
    ...scopeValues(thread),
    ...mergeValues(thread),
    ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
    ...(input.thread === undefined ? {} : taskValues(input.thread, input.phases.intents)),
    ...(input.thread?.branch === undefined ? {} : { branch: input.thread.branch }),
    ...(input.thread?.workspace === undefined ? {} : { workspace: input.thread.workspace }),
  }
  const prompt = projectLevel ? phase.files.project! : phase.prompt
  return Result.succeed(fill(prompt, values).replace(/\n{3,}/g, "\n\n").trim() + "\n")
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
    : buildPhasePrompt({
      ...input,
      phases: agents.phases,
      file: agents.file,
      // The phase's skills, then the task repo's (from the workspace); a name the phase has wins.
      skills: input.skills ?? [
        ...(agents.phases.phases[input.phase]?.skills ?? []),
        ...(input.workspace === undefined || agents.repoSkills === undefined ? [] : agents.repoSkills(input.workspace)),
      ],
    })

/**
 * What a project-level phase (the closing review, learn) works on: the whole project, or one request
 * in it (the task's `ab.request`). Without a request each is the text the templates had before.
 */
const scopeValues = (thread: Thread | undefined): Record<string, string> => {
  const request = thread?.request
  if (request === undefined) {
    return {
      review_scope: "the whole project",
      close_ticket: "Move the ticket to done with a summary comment.",
      made_by: "this project",
      closed_scope: "the closed project",
      request_flag: "",
    }
  }
  const project = Option.getOrUndefined(thread!.task.project)
  return {
    review_scope: `request #${request}${project === undefined ? "" : ` in ${project}`} only: close the request, not the project`,
    close_ticket: `Leave the project's ticket open (this closes request #${request}, not the project); post a summary comment on it.`,
    made_by: `request #${request}'s tasks`,
    closed_scope: `the closed request #${request}`,
    request_flag: ` --request ${request}`,
  }
}

/**
 * How the closing review merges, from its `ab.merge`: `auto` merges in order without asking the owner;
 * anything else (`owner`, or none on an older task) asks the owner once for all the PRs, as before.
 */
const mergeValues = (thread: Thread | undefined): Record<string, string> =>
  thread?.merge === "auto"
    ? {
      merge_job: "merge them all without asking the owner",
      merge_ask: "This project merges verified and reviewed work without asking the owner (its `merge` setting\n" +
        "   is auto): no `ask` for the merge. Go on to step 3.",
      merge_start: "Merge",
    }
    : {
      merge_job: "ask the owner once to merge them all, merge them on the owner's yes",
      merge_ask: "Ask the owner once, for all the PRs together: `agent-board ask --owner-call` with one line\n" +
        "   per PR (link, checks passed, threads resolved, flag state). Then stop.",
      merge_start: "On the owner's yes, merge",
    }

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
 * The routes as the plan reads them, one line per kind of task in the pipeline's order, then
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
