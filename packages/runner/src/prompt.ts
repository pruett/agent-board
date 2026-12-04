/**
 * The prompt a session starts with, rendered from a template. The template is plain text with
 * `{{placeholders}}`; the default is `defaultTemplate`, and a machine may replace it (the CLI reads
 * `~/.config/agent-board/prompt.md`). A pure function of what the runner read.
 *
 * Placeholders: `{{role}}`, `{{env}}` (the session's variables, one `KEY=value` a line), `{{commands}}`
 * (the agent-board commands this role may use), `{{role_prompt}}` (how the role behaves and what it
 * does), `{{notes}}` (a `## Notes` section, or nothing), `{{task}}` (the task and its thread), and
 * `{{manual}}` (the CLI's full manual). An unknown placeholder is left as it is.
 */
import { DateTime, Option } from "effect"
import { allowedVerbs, type Note, type Role, type Thread, type Verb } from "@agent-board/protocol"

/** What a prompt is made of. */
export interface PromptInput {
  /** The template; `defaultTemplate` when absent. */
  readonly template?: string
  /** The CLI's full manual, for a template that asks for `{{manual}}`. */
  readonly manual?: string
  /** The role the session runs as. */
  readonly role: Role
  /** How the role behaves and what it does: the machine's role file, the board's entry, else the built-in. */
  readonly roleDescription: string
  /** Notes from context; any aimed at another role are left out. */
  readonly notes: ReadonlyArray<Note>
  /** The task and every message in its thread, oldest first; `taskText` stands in when absent (a preview). */
  readonly thread?: Thread
  readonly taskText?: string
  /** The session's environment, shown as `{{env}}`. */
  readonly env?: Readonly<Record<string, string>>
}

/** The template every session's prompt is rendered from, unless the machine has its own. */
export const defaultTemplate = `You are the {{role}} in agent-board: owner → orchestrator → one lead per project → contributors
(implementer, reviewer, researcher). You talk to the others only through the board, with the
\`agent-board\` command; it works out channels and recipients from your role.

## Environment

{{env}}

## Commands

{{commands}}

## Your role

{{role_prompt}}

{{notes}}

{{task}}
`

/** One line per verb: how to call it and what it does. */
const verbLines: Record<Verb, string> = {
  request: `\`agent-board request "<text>"\`: file work the owner asked you for; it comes back to you as a task`,
  assign: `\`agent-board assign <role> "<brief>" [--after <id>] [--project <p>]\`: a task for the role below you`,
  ask: `\`agent-board ask "<question>"\`: ask the role above you, with your recommendation; your task waits`,
  answer: `\`agent-board answer <id> "<text>"\`: answer a question addressed to you`,
  relay: `\`agent-board relay <id> "<owner's words>"\`: the owner answered question <id> to you here, not in its thread; record it there so the task goes on`,
  done: `\`agent-board done "<result>"\`: close your task: what you did, where, how to check it`,
  fail: `\`agent-board fail "<reason>"\`: close your task as failed, and what would unblock it`,
  wait: "`agent-board wait`: park your task until everything you assigned from it is done",
  cancel: `\`agent-board cancel <id> "<reason>"\`: cancel a task you assigned`,
  remember: `\`agent-board remember "<text>" [--role <r>]\`: a note for later sessions`,
  triage: `\`agent-board triage '{"intent":"work","summary":"…","projects":["<p>"]}'\`: first, on each owner request, record what the owner wants (\`--schema\` prints every intent); you assign only from work or change, in the projects named`,
}

/** The commands a role may use, then the reading commands, then how a task ends. */
export const commandsFor = (role: Role): string => {
  const verbs = allowedVerbs(role)
  const finishing = (["done", "fail", "ask", "wait"] as const).filter((v) => verbs.includes(v))
  const standing = verbs.includes("wait")
    ? [
      "",
      "Standing session (no AGENT_BOARD_TASK): tasks arrive as messages headed `## Task <id>`; add",
      "`--task <id>` to assign, ask, wait, done and fail, and after finishing one, wait for the next message.",
    ]
    : []
  return [
    ...verbs.map((v) => `- ${verbLines[v]}`),
    "- `agent-board thread <id>` · `agent-board tree <project>` · `agent-board inbox` · `agent-board context show`: read the board",
    "",
    `End each task with exactly one of ${finishing.join(", ")}, then stop. Add \`--json\` for data; \`--file <path>\` for long text.`,
    ...standing,
  ].join("\n")
}

/** Render the prompt from its template. */
export const buildPrompt = (input: PromptInput): string => {
  const notes = input.notes.filter((note) => note.role === undefined || note.role === input.role)
  const values: Record<string, string> = {
    role: input.role,
    env: Object.entries(input.env ?? {}).map(([k, v]) => `${k}=${v}`).join("\n"),
    commands: commandsFor(input.role),
    role_prompt: input.roleDescription.trim(),
    notes: notes.length === 0 ? "" : section("Notes", notes.map((note) => `- ${note.text.trim()}`).join("\n")),
    // A role that can stand (it waits) is told the task's id for --task, as every later task is.
    task: input.thread === undefined
      ? (input.taskText ?? "")
      : allowedVerbs(input.role).includes("wait")
      ? taskMessage(input.thread).trimEnd()
      : taskSection(input.thread),
    manual: (input.manual ?? "").trim(),
  }
  const rendered = (input.template ?? defaultTemplate).replace(
    /\{\{\s*([a-z_]+)\s*\}\}/g,
    (whole, key: string) => values[key] ?? whole,
  )
  return rendered.replace(/\n{3,}/g, "\n\n").trim() + "\n"
}

/**
 * The task alone, for a standing session that already has its prompt: the task section, then which
 * task to name in the verbs, since a standing session has no AGENT_BOARD_TASK.
 */
export const taskMessage = (thread: Thread): string =>
  `${taskSection(thread)}\n\nThis is task #${thread.task.id}: pass \`--task ${thread.task.id}\` to assign, ask, wait, done and fail for it.\n`

const taskSection = (thread: Thread): string => {
  const { task } = thread
  // The thread opens with the task's root, whose text is the brief; it is shown once, as the brief.
  const messages = thread.messages.filter((m, i) => !(i === 0 && m.text.trim() === task.brief.trim()))
  const assigned = thread.assigned ?? []
  const project = Option.match(task.project, { onNone: () => "", onSome: (p) => `, project ${p}` })
  return section(
    `Task ${task.id}`,
    [
      `From ${task.from} to ${task.for}, in ${task.channel}${project}. Kind: ${task.kind}.`,
      "",
      "### Brief",
      "",
      task.brief.trim(),
      ...(messages.length === 0 ? [] : [
        "",
        "### Thread",
        "",
        messages.map((m) => `${m.from} · ${DateTime.formatIso(m.at)}\n${m.text.trim()}`).join("\n\n"),
      ]),
      ...(assigned.length === 0 ? [] : [
        "",
        "### Assigned from this task",
        "",
        assigned.map((t) => {
          const where = Option.match(t.project, { onNone: () => "", onSome: (p) => ` [${p}]` })
          const result = Option.match(t.result, { onNone: () => "", onSome: (r) => `: ${r.trim()}` })
          return `- #${t.id} ${t.for}${where} ${t.state}${result}`
        }).join("\n"),
      ]),
    ].join("\n"),
  )
}

const section = (heading: string, body: string): string => `## ${heading}\n\n${body.trim()}`
