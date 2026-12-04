/**
 * `attention`: the "needs you" block, a floating Rex layer over HQ that `up --host rex` opens. It
 * lists the board's questions for the owner and the agents whose terminals report blocked or
 * failed, opens its layer when something arrives, and minimizes it when nothing waits.
 *
 * Keys: a digit picks an item. A question opens an answer line (enter sends it as
 * `agent-board answer <task>`, esc cancels); an agent is shown (its tab focused, the app switched
 * to its session). `m` minimizes until something new arrives.
 */
import { Effect, Option } from "effect"
import { Command } from "effect/cli"
import * as Rex from "@agent-board/host-rex"
import { type AttentionItem, attentionLayer, items, renderAttention } from "@agent-board/host-rex/attention"
import { type OwnerAsk, snapshot } from "@agent-board/host-rex/map"
import { Refused } from "../errors.ts"
import { ownerQuestions } from "./map.ts"
import { self } from "./up.ts"

const keyOf = (item: AttentionItem) => (item._tag === "Question" ? `q${item.ask.task}` : `a${item.agent.blockId}:${item.agent.status?.state}`)

export const attention = Command.make(
  "attention",
  {},
  Effect.fn(function*() {
    if (!Bun.which("rex")) return yield* new Refused({ message: "rex is not on the PATH; agent-board attention needs Rex" })
    const me = process.env.REX_BLOCK
    const layer = yield* attentionLayer.pipe(Effect.provide(Rex.RexCommands.layer))
    const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runFork(effect.pipe(Effect.ignore))

    let list: ReadonlyArray<AttentionItem> = []
    let questions: ReadonlyArray<OwnerAsk> = []
    let answering: { task: string; text: string } | undefined
    let note: string | undefined
    let dismissed: string | undefined
    let refreshQuestions = true

    const draw = () => {
      const index = answering === undefined ? -1 : list.findIndex((i) => i._tag === "Question" && i.ask.task === answering!.task)
      const lines = renderAttention(list, {
        width: process.stdout.columns || 60,
        height: process.stdout.rows || 20,
        now: new Date(),
        ...(answering !== undefined && index >= 0 ? { answering: { index, text: answering.text } } : {}),
        ...(note === undefined ? {} : { note }),
      })
      process.stdout.write(`\x1b[H\x1b[2J${lines.join("\n")}`)
    }

    const send = async (task: string, text: string) => {
      note = `sending the answer to #${task}…`
      draw()
      const proc = Bun.spawn([...self(), "answer", task, text], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
      const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
      note = code === 0 ? `answered #${task}` : `could not answer #${task}: ${err.trim().split("\n")[0] ?? code}`
      refreshQuestions = true
      draw()
    }

    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true)
      process.stdin.resume()
      process.stdin.on("data", (data: Buffer) => {
        const key = data.toString()
        if (key === "\x03") process.exit(0)
        if (answering !== undefined) {
          if (key === "\x1b") answering = undefined
          else if (key === "\r" || key === "\n") {
            const { task, text } = answering
            answering = undefined
            if (text.trim() !== "") void send(task, text.trim())
          } else if (key === "\x7f" || key === "\b") answering.text = answering.text.slice(0, -1)
          else if (key.includes("\x1b[200~")) answering.text += key.replace(/\x1b\[20[01]~/g, "").replace(/[\x00-\x1f]/g, " ")
          else if (!key.startsWith("\x1b")) answering.text += key.replace(/[\x00-\x1f]/g, " ")
          draw()
          return
        }
        if (key === "m" && me !== undefined) {
          dismissed = list.map(keyOf).join(",")
          run(layer.set(me, "minimized"))
          return
        }
        if (!/^[1-9]$/.test(key)) return
        const item = list[Number(key) - 1]
        if (item === undefined) return
        if (item._tag === "Question") answering = { task: item.ask.task, text: "" }
        else run(layer.jump(item.agent.blockId))
        note = undefined
        draw()
      })
    }

    process.stdout.write("\x1b[?25l")
    for (let tick = 0;; tick++) {
      if (refreshQuestions || tick % 3 === 0) {
        refreshQuestions = false
        const asked = yield* ownerQuestions
        if (Option.isSome(asked)) questions = asked.value
      }
      const read = yield* snapshot.pipe(Effect.provide(Rex.RexCommands.layer), Effect.option)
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
      draw()
      yield* Effect.sleep("2 seconds")
    }
  }),
).pipe(Command.withDescription("The \"needs you\" block in Rex: questions for the owner and blocked agents; answer or jump with 1-9"))
