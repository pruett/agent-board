/**
 * The "needs you" block: a floating Rex layer over HQ listing what waits on the owner, worst first:
 * the board's questions for the owner, then agents their terminals report blocked (a permission
 * prompt, a question) or failed. It opens itself when something arrives and minimizes when nothing
 * waits. `items` picks, `renderAttention` draws, `attentionLayer` opens and minimizes it.
 */
import { Effect, Option, Schema } from "effect"
import { blocksOf, makeClient } from "./rex.ts"
import { type Agent, type OwnerAsk, type Snapshot } from "./map.ts"
import { roleIcon } from "./index.ts"

export { attentionName } from "./index.ts"

/** One thing that needs the owner. */
export type AttentionItem =
  | { readonly _tag: "Question"; readonly ask: OwnerAsk }
  | { readonly _tag: "Agent"; readonly agent: Agent; readonly where: string }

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
  const blockedFirst = (x: AttentionItem) => (x._tag === "Agent" && x.agent.status?.state === "error" ? 1 : 0)
  return [
    ...[...(snap.questions ?? [])].sort((a, b) => a.at.getTime() - b.at.getTime()).map((ask) => ({ _tag: "Question" as const, ask })),
    ...agents.sort((a, b) => blockedFirst(a) - blockedFirst(b)),
  ]
}

const esc = "\x1b["
const paint = (code: string) => (text: string) => `${esc}${code}m${text}${esc}0m`
const dim = paint("2")
const bold = paint("1")
const red = paint("31")
const magenta = paint("35")
const inverse = paint("7")

/** Text cut into lines of at most `width` columns, at most `max` of them. */
const wrap = (text: string, width: number, max: number): ReadonlyArray<string> => {
  const out: Array<string> = []
  let line = ""
  for (const word of text.replace(/\s+/g, " ").trim().split(" ")) {
    if (line === "") line = word
    else if (line.length + 1 + word.length <= width) line += ` ${word}`
    else {
      out.push(line)
      line = word
    }
    if (out.length === max) break
  }
  if (out.length < max && line !== "") out.push(line)
  const cut = out.map((l) => (l.length > width ? l.slice(0, width - 1) + "…" : l))
  const whole = cut.join(" ").length >= text.replace(/\s+/g, " ").trim().length
  if (!whole && cut.length > 0) cut[cut.length - 1] = cut[cut.length - 1]!.slice(0, Math.max(0, width - 1)) + "…"
  return cut
}

const ago = (now: Date, at: Date) => {
  const s = Math.max(0, Math.round((now.getTime() - at.getTime()) / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`
}

export interface AttentionView {
  readonly width: number
  readonly height: number
  readonly now: Date
  /** The item being answered, and what the owner has typed so far. */
  readonly answering?: { readonly index: number; readonly text: string }
  readonly note?: string
}

/** The block's screen. */
export const renderAttention = (list: ReadonlyArray<AttentionItem>, view: AttentionView): ReadonlyArray<string> => {
  const { width, now } = view
  const inner = Math.max(10, width - 6)
  const lines: Array<string> = []
  lines.push(list.length === 0 ? bold("📥 needs you") + dim("  · nothing waiting") : bold(red(`📥 needs you (${list.length})`)))
  lines.push(dim("─".repeat(Math.max(0, width))))
  list.forEach((item, i) => {
    const key = i < 9 ? `${i + 1}` : " "
    const chosen = view.answering?.index === i
    if (item._tag === "Question") {
      const head = `#${item.ask.task} ${item.ask.project === undefined ? "HQ" : `📁 ${item.ask.project}`} · ${ago(now, item.ask.at)}`
      lines.push(`${chosen ? inverse(` ${key} `) : magenta(`[${key}]`)} ❓ ${bold(head)}`)
      for (const l of wrap(item.ask.question, inner, chosen ? 8 : 3)) lines.push(`      ${l}`)
    } else {
      const a = item.agent
      const what = a.status?.state === "error" ? red("✗ failed") : red(`▲ ${a.status?.kind ?? "blocked"}`)
      lines.push(`${magenta(`[${key}]`)} ${roleIcon[a.role] ?? "•"} ${bold(`${a.role}${a.task === undefined ? "" : ` ${a.task}`}`)} ${dim(item.where)} ${what}`)
      if (a.status?.msg) for (const l of wrap(a.status.msg, inner, 2)) lines.push(`      ${dim(l)}`)
    }
  })
  lines.push("")
  if (view.answering !== undefined) {
    const item = list[view.answering.index]
    const id = item?._tag === "Question" ? item.ask.task : "?"
    lines.push(bold(`answer #${id} ›`) + ` ${view.answering.text}${inverse(" ")}`)
    lines.push(dim("enter send · esc cancel"))
  } else {
    lines.push(dim(list.length === 0 ? "opens itself when something needs you" : "[1-9] answer a question, or jump to an agent · m minimize"))
  }
  if (view.note !== undefined) lines.push(magenta(view.note.slice(0, width)))
  return lines.slice(0, Math.max(3, view.height))
}

const Ignored = Schema.Unknown

/** Open (without taking focus) or minimize the floating layer that holds `blockId`. */
export const attentionLayer = Effect.gen(function*() {
  const rex = yield* makeClient

  /** The block's floating layer and whether it is minimized; none when it is not floating. */
  const layerOf = (blockId: string) =>
    rex.sessionOf("attention", blockId).pipe(
      Effect.map(Option.flatMap(({ sessionId, view }) => {
        const block = blocksOf(view).find((b) => b.blockId === blockId)
        return block?.layer === undefined ? Option.none() : Option.some({ sessionId, ...block.layer })
      })),
    )

  const set = (blockId: string, state: "normal" | "minimized") =>
    Effect.gen(function*() {
      const layer = yield* layerOf(blockId)
      if (Option.isNone(layer)) return
      if (layer.value.minimized === (state === "minimized")) return
      yield* rex.api("attention", "session.set_layer_state", {
        session_id: layer.value.sessionId,
        layer_id: layer.value.id,
        state,
      }, Ignored)
      // Brought back, the layer goes in front of the others without taking focus.
      if (state === "normal") {
        yield* rex.api("attention", "session.raise_layer", { session_id: layer.value.sessionId, layer_id: layer.value.id }, Ignored)
          .pipe(Effect.ignore)
      }
    })

  /** Show an agent's terminal: focus its block and ask the app to switch to its session. */
  const jump = (blockId: string) =>
    Effect.gen(function*() {
      const holder = yield* rex.sessionOf("attention", blockId)
      if (Option.isNone(holder)) return
      yield* rex.api("attention", "session.focus_block", { session_id: holder.value.sessionId, block_id: blockId }, Ignored).pipe(Effect.ignore)
      yield* rex.rex(["--timeout", "3s", "do", "session.select", `session_id=${holder.value.sessionId}`]).pipe(Effect.ignore)
    })

  return { set, jump }
})
