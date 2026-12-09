/**
 * One question waiting on the owner, in full: the whole question, who asks, its task and project,
 * then the thread it came from, scrollable, and the answer line under it. The HQ map shows it when
 * the owner picks a question; `agent-board question <task>` (the palette's pick) shows the same.
 */
import type { Answering, OwnerAsk } from "./map.ts"

/** One message of the question's thread. */
export interface ThreadLine {
  readonly id: string
  readonly from: string
  readonly at: Date
  readonly text: string
}

/** What the detail shows: the question, and its task's thread once read (or why it could not be). */
export interface QuestionDetail {
  readonly ask: OwnerAsk
  readonly thread?: ReadonlyArray<ThreadLine>
  readonly threadError?: string
}

const esc = "\x1b["
const paint = (code: string) => (text: string) => `${esc}${code}m${text}${esc}0m`
const dim = paint("2")
const bold = paint("1")
const yellow = paint("33")
const red = paint("31")
const magenta = paint("35")

/**
 * Text as lines at most `width` wide: its own line breaks kept, long lines broken between words,
 * a word longer than a line broken inside it. Nothing is dropped.
 */
export const wrap = (text: string, width: number): ReadonlyArray<string> => {
  const w = Math.max(1, width)
  const out: Array<string> = []
  for (const raw of text.replace(/\r\n?/g, "\n").replace(/\t/g, "  ").split("\n")) {
    let line = ""
    for (const word of raw.split(/(\s+)/)) {
      if (word === "") continue
      if (line.length + word.length <= w) {
        line += word
        continue
      }
      if (/^\s+$/.test(word)) {
        out.push(line)
        line = ""
        continue
      }
      if (line.trim() !== "") out.push(line.trimEnd())
      line = ""
      let rest = word
      while (rest.length > w) {
        out.push(rest.slice(0, w))
        rest = rest.slice(w)
      }
      line = rest
    }
    out.push(line.trimEnd())
  }
  return out
}

/** Who asks: the role whose question this is, and who brought it to the owner when that differs. */
export const askedBy = (ask: OwnerAsk): string =>
  ask.asker === undefined || ask.asker === "orchestrator" ? "the orchestrator" : `the ${ask.asker}, via the orchestrator`

const ago = (now: Date, at: Date) => {
  const s = Math.max(0, Math.round((now.getTime() - at.getTime()) / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`
}

const clipTo = (text: string, width: number) => (text.length <= width ? text : width <= 0 ? "" : text.slice(0, width))

const stamp = (at: Date) => at.toISOString().slice(0, 16).replace("T", " ")

/** The whole detail, as lines `width` wide: the part that scrolls. */
export const questionBody = (detail: QuestionDetail, options: { width: number; now: Date }): ReadonlyArray<string> => {
  const { width, now } = options
  const { ask } = detail
  const rule = dim("─".repeat(Math.max(0, width)))
  const lines: Array<string> = []
  const where = ask.project === undefined ? "HQ" : `📁 ${ask.project}`
  for (const l of wrap(`❓ #${ask.task} ${where}`, width)) lines.push(magenta(bold(l)))
  for (const l of wrap(`asked by ${askedBy(ask)} · ${ago(now, ask.at)} ago`, width)) lines.push(dim(l))
  lines.push(rule)
  for (const l of wrap(ask.question, width)) lines.push(l)
  lines.push(rule)
  lines.push(bold(`thread #${ask.task}`) + dim(clipTo(` · agent-board thread ${ask.task}`, width - `thread #${ask.task}`.length)))
  if (detail.threadError !== undefined) {
    for (const l of wrap(`⚠ the thread could not be read: ${detail.threadError}`, width)) lines.push(red(l))
  } else if (detail.thread === undefined) {
    lines.push(dim("reading the thread…"))
  } else {
    for (const m of detail.thread) {
      lines.push("")
      for (const l of wrap(`${m.from} · ${stamp(m.at)} · #${m.id}`, width)) lines.push(dim(l))
      for (const l of wrap(m.text, Math.max(1, width - 2))) lines.push(`  ${l}`)
    }
  }
  return lines
}

/** The lines under the body: the answer being typed, or the keys. */
const footer = (task: string, width: number, answering: Answering | undefined, note: string | undefined): ReadonlyArray<string> => {
  const lines: Array<string> = [dim("─".repeat(Math.max(0, width)))]
  if (answering !== undefined) {
    const head = `answer #${task} › `
    const typed = wrap(`${head}${answering.text}`, Math.max(1, width - 1))
    typed.forEach((l, i) => lines.push(i === 0 ? `${bold(head.trimEnd())} ${l.slice(head.length)}` : l))
    lines[lines.length - 1] += "\x1b[7m \x1b[0m"
    lines.push(dim(`response ${answering.response} · enter send · esc cancel`))
  } else {
    lines.push(dim("↑↓ scroll · pgup/pgdn page · a answer · esc back"))
  }
  if (note !== undefined) for (const l of wrap(note, width)) lines.push(yellow(l))
  return lines
}

/**
 * The detail as a screen `height` rows tall: the body from row `scroll` (clamped), and the footer
 * pinned under it. `scroll` and `maxScroll` come back so the caller keeps the clamped value.
 */
export const renderQuestion = (
  detail: QuestionDetail,
  options: { width: number; height: number; now: Date; scroll: number; answering?: Answering; note?: string },
): { readonly lines: ReadonlyArray<string>; readonly scroll: number; readonly maxScroll: number } => {
  const width = Math.max(10, options.width)
  const body = questionBody(detail, { width, now: options.now })
  const foot = footer(detail.ask.task, width, options.answering, options.note)
  const room = Math.max(1, options.height - foot.length - 1)
  const maxScroll = Math.max(0, body.length - room)
  const scroll = Math.min(Math.max(0, options.scroll), maxScroll)
  const shown = body.slice(scroll, scroll + room)
  // A scrolled body says where it is, on the rule over the footer.
  const where = `─ lines ${scroll + 1}-${scroll + shown.length} of ${body.length}${scroll < maxScroll ? " · ↓ more " : " "}`
  const rule = maxScroll === 0 ? foot[0]! : dim(where + "─".repeat(Math.max(0, width - where.length)))
  const pad: ReadonlyArray<string> = Array.from({ length: room - shown.length }, () => "")
  return { lines: [...shown, ...pad, rule, ...foot.slice(1)], scroll, maxScroll }
}
