/**
 * The prompt a session starts with: the manual, the role description, the notes that apply, then
 * the task's thread. A pure function of what the runner read from the board.
 */
import { DateTime, Option } from "effect"
import type { Note, Role, Thread } from "@agent-board/protocol"

/** What a prompt is made of. */
export interface PromptInput {
  /** The CLI's manual: how to use the verbs. */
  readonly manual: string
  /** The role the session runs as. */
  readonly role: Role
  /** The role's description: the org's entry, else the built-in default. */
  readonly roleDescription: string
  /** Notes from context; any aimed at another role are left out. */
  readonly notes: ReadonlyArray<Note>
  /** The task and every message in its thread, oldest first. */
  readonly thread: Thread
}

/** Plain text with one heading per section, in a fixed order: manual, role, notes, task. */
export const buildPrompt = (input: PromptInput): string => {
  const { task } = input.thread
  // The thread opens with the task's root, whose text is the brief; it is shown once, as the brief.
  const messages = input.thread.messages.filter((m, i) => !(i === 0 && m.text.trim() === task.brief.trim()))
  const assigned = input.thread.assigned ?? []
  const notes = input.notes.filter((note) => note.role === undefined || note.role === input.role)
  const project = Option.match(task.project, { onNone: () => "", onSome: (p) => `, project ${p}` })
  const sections = [
    section("Manual", input.manual),
    section(`Your role: ${input.role}`, input.roleDescription),
    ...(notes.length === 0 ? [] : [section("Notes", notes.map((note) => `- ${note.text.trim()}`).join("\n"))]),
    section(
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
    ),
  ]
  return sections.join("\n\n") + "\n"
}

const section = (heading: string, body: string): string => `## ${heading}\n\n${body.trim()}`
