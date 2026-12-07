/**
 * `attention`: the "needs you" block, a floating Rex layer over HQ that `up --host rex` opens. It
 * lists the board's questions for the owner and the agents whose terminals report blocked or
 * failed, opens its layer when something arrives, and minimizes it when nothing waits.
 *
 * Keys: a digit picks an item. A question opens an answer line (enter sends it as
 * `agent-board answer <task>`, esc cancels); an agent is shown (its tab focused, the app switched
 * to its session). `m` minimizes until something new arrives.
 */
import { Effect, Option, Terminal } from "effect"
import { Command } from "effect/cli"
import * as Rex from "@agent-board/host-rex"
import { type AttentionItem, attentionLayer, items, renderAttention } from "@agent-board/host-rex/attention"
import { type OwnerAsk, snapshot } from "@agent-board/host-rex/map"
import { Refused } from "../errors.ts"
import { ownerQuestions, readKeys } from "./map.ts"
import { self, sh } from "./up.ts"

const keyOf = (item: AttentionItem) => (item._tag === "Question" ? `q${item.ask.task}` : `a${item.agent.blockId}:${item.agent.status?.state}`)

export const attention = Command.make(
  "attention",
  {},
  Effect.fn(function*() {
    if (!Bun.which("rex")) return yield* new Refused({ message: "rex is not on the PATH; agent-board attention needs Rex" })
    const me = process.env.REX_BLOCK
    const terminal = yield* Terminal.Terminal
    const layer = yield* attentionLayer
    /** Runs alongside the keys and the loop, so neither waits on Rex or the board. */
    const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.forkChild(effect.pipe(Effect.ignore))

    let list: ReadonlyArray<AttentionItem> = []
    let questions: ReadonlyArray<OwnerAsk> = []
    let answering: { task: string; text: string } | undefined
    let pasting = false
    let note: string | undefined
    let dismissed: string | undefined
    let refreshQuestions = true

    const draw = Effect.gen(function*() {
      const index = answering === undefined ? -1 : list.findIndex((i) => i._tag === "Question" && i.ask.task === answering!.task)
      const lines = renderAttention(list, {
        width: (yield* terminal.columns) || 60,
        height: (yield* terminal.rows) || 20,
        now: new Date(),
        ...(answering !== undefined && index >= 0 ? { answering: { index, text: answering.text } } : {}),
        ...(note === undefined ? {} : { note }),
      })
      // A failed write only loses that frame, as with a plain write to stdout.
      yield* terminal.display(`\x1b[H\x1b[2J${lines.join("\n")}`).pipe(Effect.ignore)
    })

    const send = (task: string, text: string) =>
      Effect.gen(function*() {
        note = `sending the answer to #${task}…`
        yield* draw
        const sent = yield* sh([...self(), "answer", task, text])
        note = sent.exitCode === 0 ? `answered #${task}` : `could not answer #${task}: ${sent.stderr.trim().split("\n")[0] ?? sent.exitCode}`
        refreshQuestions = true
        yield* draw
      })

    // Keys arrive one at a time; a paste arrives between paste-start and paste-end, its newlines as spaces.
    const keys = readKeys((input) =>
      Effect.gen(function*() {
        const name = input.key.name
        const text = Option.getOrElse(input.input, () => "")
        if (name === "paste-start" || name === "paste-end") {
          pasting = name === "paste-start"
          return
        }
        if (answering !== undefined) {
          if (pasting) answering.text += text.replace(/[\x00-\x1f]/g, " ")
          else if (name === "escape") answering = undefined
          else if (name === "return" || name === "enter") {
            const { task, text } = answering
            answering = undefined
            if (text.trim() !== "") yield* run(send(task, text.trim()))
          } else if (name === "backspace") answering.text = answering.text.slice(0, -1)
          else if (!text.startsWith("\x1b")) answering.text += text.replace(/[\x00-\x1f]/g, " ")
          yield* draw
          return
        }
        if (text === "m" && me !== undefined) {
          dismissed = list.map(keyOf).join(",")
          yield* run(layer.set(me, "minimized"))
          return
        }
        if (!/^[1-9]$/.test(text)) return
        const item = list[Number(text) - 1]
        if (item === undefined) return
        if (item._tag === "Question") answering = { task: item.ask.task, text: "" }
        else yield* run(layer.jump(item.agent.blockId))
        note = undefined
        yield* draw
      })
    )

    const loop = Effect.gen(function*() {
      for (let tick = 0;; tick++) {
        if (refreshQuestions || tick % 3 === 0) {
          refreshQuestions = false
          const asked = yield* ownerQuestions
          if (Option.isSome(asked)) questions = asked.value
        }
        const read = yield* Effect.option(snapshot)
        if (Option.isSome(read)) {
          list = items({ ...read.value, questions })
          const signature = list.map(keyOf).join(",")
          if (me !== undefined) {
            // Open when something waits that was not dismissed; minimize when nothing does.
            if (list.length > 0 && signature !== dismissed) yield* layer.set(me, "normal").pipe(Effect.ignore)
            else if (list.length === 0 && answering === undefined) {
              dismissed = undefined
              yield* layer.set(me, "minimized").pipe(Effect.ignore)
            }
          }
        }
        yield* draw
        yield* Effect.sleep("2 seconds")
      }
    })

    yield* terminal.display("\x1b[?25l").pipe(Effect.ignore)
    // Ctrl-c ends the keys, and with them the block.
    yield* Effect.raceFirst(loop, keys)
  }, Effect.provide(Rex.RexCommands.layer)),
).pipe(Command.withDescription("The \"needs you\" block in Rex: questions for the owner and blocked agents; answer or jump with 1-9"))
