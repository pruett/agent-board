/**
 * The question detail's moving parts, shared by the HQ map and `agent-board question`: reading the
 * question's thread from the board, and what each key does (scroll, start an answer, type it,
 * send it under its response id, close). Drawing is `renderQuestion` (host-rex).
 */
import { DateTime, Effect, type FileSystem, type Path } from "effect"
import { Read, TaskId, type Thread } from "@agent-board/protocol"
import type { Answering, OwnerAsk } from "@agent-board/host-rex/map"
import type { QuestionDetail } from "@agent-board/host-rex/question"
import { asCaller } from "./who.ts"
import { newResponseId } from "./answers.ts"

/** The detail being shown: which question, how far it is scrolled, and the answer being typed. */
export interface QuestionView {
  readonly task: string
  readonly scroll: number
  readonly answering?: Answering
}

/** One key, as the view needs it: its name, the text it typed, and whether it came inside a paste. */
export interface ViewKey {
  readonly name: string
  readonly text: string
  readonly pasting: boolean
}

/** After a key: the view (undefined: closed), and the answer to send, when enter sent one. */
export interface ViewStep {
  readonly view: QuestionView | undefined
  readonly send?: Answering
}

/**
 * What a key does to the detail. Reading: ↑↓ (or k j) a line, pgup pgdn (or space) a page, home
 * end; a, enter or return start the answer (one left unsent for this task comes back, under its
 * response id); esc or q close. Answering: keys type, a paste types as it came (control characters
 * as spaces), backspace deletes, enter sends what was typed, esc keeps it unsent and goes back.
 */
export const viewKey = (view: QuestionView, key: ViewKey, page: number, unsent: Map<string, Answering>): ViewStep => {
  const { name, text, pasting } = key
  const a = view.answering
  if (a !== undefined) {
    const clean = text.replace(/[\x00-\x1f]/g, " ")
    if (pasting) return { view: { ...view, answering: { ...a, text: a.text + clean } } }
    if (name === "escape") {
      if (a.text.trim() !== "") unsent.set(a.task, a)
      const { answering: _, ...rest } = view
      return { view: rest }
    }
    if (name === "return" || name === "enter") {
      const sent = { ...a, text: a.text.trim() }
      const { answering: _, ...rest } = view
      return sent.text === "" ? { view: rest } : { view: rest, send: sent }
    }
    if (name === "backspace") return { view: { ...view, answering: { ...a, text: a.text.slice(0, -1) } } }
    if (text === "" || text.startsWith("\x1b")) return { view }
    return { view: { ...view, answering: { ...a, text: a.text + clean } } }
  }
  const by = (n: number) => ({ view: { ...view, scroll: Math.max(0, view.scroll + n) } })
  if (name === "up" || text === "k") return by(-1)
  if (name === "down" || text === "j") return by(1)
  if (name === "pageup") return by(-page)
  if (name === "pagedown" || text === " ") return by(page)
  if (name === "home" || text === "g") return { view: { ...view, scroll: 0 } }
  if (name === "end" || text === "G") return { view: { ...view, scroll: Number.MAX_SAFE_INTEGER } }
  if (text === "a" || name === "return" || name === "enter") {
    return { view: { ...view, answering: unsent.get(view.task) ?? { task: view.task, response: newResponseId(), text: "" } } }
  }
  if (name === "escape" || text === "q") return { view: undefined }
  return { view }
}

/** The question with its task's thread, as the detail shows them. */
export const toDetail = (ask: OwnerAsk, thread: Thread): QuestionDetail => ({
  ask,
  thread: thread.messages.map((m) => ({ id: m.id, from: m.from, at: new Date(DateTime.toEpochMillis(m.at)), text: m.text })),
})

/** The question with its task's thread, read as the caller (the owner); a failed read says why. */
export const readDetail = (ask: OwnerAsk): Effect.Effect<QuestionDetail, never, FileSystem.FileSystem | Path.Path> =>
  asCaller(() => Read.use((r) => r.thread(TaskId.make(ask.task)))).pipe(
    Effect.map((t) => toDetail(ask, t)),
    Effect.catch((e) => {
      const r = e as { reason?: unknown; message?: unknown }
      const why = typeof r?.reason === "string" ? r.reason : typeof r?.message === "string" ? r.message : String(e)
      return Effect.succeed<QuestionDetail>({ ask, threadError: why.split("\n")[0]!.slice(0, 200) })
    }),
  )
