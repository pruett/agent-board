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
 */
import { DateTime, Option, Result } from "effect"
import { allowedVerbs, type Note, type Role, type Thread, type Verb, verbs } from "@agent-board/protocol"
import { AgentsError, type AgentsFile, joinText, type Text } from "./agents.ts"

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
