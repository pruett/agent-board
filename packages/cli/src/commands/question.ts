/**
 * `question <task>`: one question waiting on the owner, in full, in this terminal: the whole
 * question, who asks, its task and project, and the thread it came from, scrollable; `a` answers it
 * (`agent-board answer <task> --response <id>`, the id shown before it is sent; a failed send keeps
 * the id and text, so `a` again retries it without posting twice). The palette's pick of a question
 * opens this in a Rex tab. `--print` prints the whole detail once and ends.
 */
import { Console, Effect, Option, Result, Stdio, Terminal } from "effect"
import { TaskId } from "@agent-board/protocol"
import { Argument, Command, Flag } from "effect/cli"
import type { Answering } from "@agent-board/host-rex/map"
import { type QuestionDetail, questionBody, renderQuestion } from "@agent-board/host-rex/question"
import { Refused } from "../errors.ts"
import { type QuestionView, readDetail, viewKey } from "../questionView.ts"
import { ownerQuestions, readKeys } from "./map.ts"
import { self, sh } from "./up.ts"

/** Uses the terminal's other screen while the detail shows, so ending it leaves the shell as it was. */
const otherScreen = Effect.acquireRelease(
  Terminal.Terminal.use((t) => t.display("\x1b[?1049h\x1b[?25l")),
  () => Terminal.Terminal.use((t) => t.display("\x1b[?25h\x1b[?1049l")).pipe(Effect.ignore),
)

export const question = Command.make(
  "question",
  {
    id: Argument.String("task").pipe(Argument.withDescription("The task waiting on your answer (from needs-you or inbox)"), Argument.withSchema(TaskId)),
    print: Flag.Boolean("print").pipe(Flag.withDescription("Print the whole question and its thread once, and end"), Flag.withDefault(false)),
  },
  Effect.fn(function*({ id, print }) {
    const read = yield* ownerQuestions
    if (Result.isFailure(read)) return yield* new Refused({ message: `the board could not be read: ${read.failure}` })
    const ask = read.success.find((q) => q.task === id)
    if (ask === undefined) return yield* new Refused({ message: `#${id} is not waiting on your answer` })
    let detail: QuestionDetail = yield* readDetail(ask)
    const terminal = yield* Terminal.Terminal
    const tty = yield* Stdio.Stdio.use((s) => s.stdinIsTerminal)
    if (print || !tty) {
      const width = (yield* terminal.columns) || 100
      // eslint-disable-next-line no-control-regex
      const lines = questionBody(detail, { width, now: new Date() }).map((l) => (process.stdout.isTTY ? l : l.replace(/\x1b\[[0-9;]*m/g, "")))
      return yield* Console.log(lines.join("\n"))
    }

    let view: QuestionView | undefined = { task: id, scroll: 0 }
    let note: string | undefined
    let page = 10
    let pasting = false
    let answered: string | undefined
    const unsent = new Map<string, Answering>()

    const draw = Effect.gen(function*() {
      if (view === undefined) return
      const width = (yield* terminal.columns) || 80
      const height = (yield* terminal.rows) || 24
      const out = renderQuestion(detail, {
        width,
        height,
        now: new Date(),
        scroll: view.scroll,
        ...(view.answering === undefined ? {} : { answering: view.answering }),
        ...(note === undefined ? {} : { note }),
      })
      view = { ...view, scroll: out.scroll }
      page = Math.max(1, height - 6)
      yield* terminal.display(`\x1b[H\x1b[2J${out.lines.join("\n")}`).pipe(Effect.ignore)
    })

    const send = (a: Answering) =>
      Effect.gen(function*() {
        note = `sending #${a.task} (${a.response})…`
        yield* draw
        const r = yield* sh([...self(), "answer", a.task, a.text, "--response", a.response])
        if (r.exitCode === 0) {
          unsent.delete(a.task)
          answered = `answered #${a.task} (response ${a.response})`
          return true
        }
        unsent.set(a.task, a)
        note = `could not answer #${a.task}: ${r.stderr.trim().split("\n")[0] || r.exitCode} · a retries it as ${a.response}`
        yield* draw
        return false
      })

    const keys = readKeys((key) =>
      Effect.gen(function*() {
        const name = key.key.name
        const text = Option.getOrElse(key.input, () => "")
        if (name === "paste-start" || name === "paste-end") {
          pasting = name === "paste-start"
          return
        }
        if (view === undefined) return
        const step = viewKey(view, { name, text, pasting }, page, unsent)
        view = step.view
        if (view === undefined) return yield* Effect.fail("closed" as const)
        note = undefined
        if (step.send !== undefined && (yield* send(step.send))) return yield* Effect.fail("answered" as const)
        yield* draw
      })
    ).pipe(Effect.catch(() => Effect.void))

    // Redraw for a resized terminal; read the board again every 6 s, so an answer given elsewhere shows.
    const refresh = Effect.gen(function*() {
      for (let tick = 1;; tick++) {
        yield* Effect.sleep("500 millis")
        if (tick % 12 === 0) {
          const again = yield* ownerQuestions
          if (Result.isSuccess(again) && !again.success.some((q) => q.task === id)) note = `#${id} no longer waits on you: answered or closed elsewhere`
          else detail = yield* readDetail(ask)
        }
        yield* draw
      }
    })

    yield* Effect.scoped(otherScreen.pipe(Effect.andThen(draw), Effect.andThen(Effect.raceFirst(keys, refresh))))
    if (answered !== undefined) yield* Console.log(answered)
  }),
).pipe(Command.withDescription("One question waiting on you, in full: who asks, its task and project, and its thread, scrollable; a answers it under a response id"))
