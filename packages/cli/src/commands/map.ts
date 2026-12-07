/**
 * `map`: the HQ map in Rex. Every two seconds it reads HQ and every project session from Rex,
 * and every six the questions waiting on the owner from the board (as the owner). It draws those
 * questions first, then the tree (orchestrator → projects → lead and contributors, each with the
 * status its Claude reports), and reports OSC 7501 records (one per project, plus the board's own),
 * so HQ's tab in Rex shows when a question waits on the owner, or any project is working or blocked. Keys 1-9 switch the Rex app to a project's
 * session, 0 back to HQ (needs Rex's Remote Control).
 */
import { Console, DateTime, Effect, Option, Queue, Stdio, Terminal } from "effect"
import { Read } from "@agent-board/protocol"
import { Command } from "effect/cli"
import * as Rex from "@agent-board/host-rex"
import { type OwnerAsk, changedReports, nothingSent, render, snapshot, type Snapshot } from "@agent-board/host-rex/map"
import { Refused } from "../errors.ts"
import { asCaller } from "../who.ts"

/** The questions waiting on the owner, from the board; none when the board cannot be read. */
export const ownerQuestions = asCaller(() => Read.use((r) => r.questions())).pipe(
  Effect.map((qs) =>
    qs.map((q): OwnerAsk => ({
      task: q.task.id,
      ...(Option.isSome(q.task.project) ? { project: q.task.project.value } : {}),
      question: q.question,
      at: new Date(DateTime.toEpochMillis(q.at)),
    }))
  ),
  Effect.option,
)

/** Ask the Rex app to show a session; returns Rex's complaint, if any. */
const select = (sessionId: string) =>
  Rex.RexCommands.use((rex) => rex.run(["rex", "--timeout", "3s", "do", "session.select", `session_id=${sessionId}`])).pipe(
    Effect.map((r) => r.exitCode === 0 ? undefined : r.stderr.trim().split("\n")[0] || `rex exited ${r.exitCode}`),
    Effect.catch((e) => Effect.succeed(e.reason)),
  )

/**
 * Hands every key typed to `onKey`, from `Terminal.readInput` (raw mode while it reads), until
 * ctrl-c, then ends. Terminal ends its input on escape and ctrl-d too: those are passed on and
 * reading starts again. Never ends when stdin is not a terminal or has closed.
 */
export const readKeys = <E, R>(onKey: (input: Terminal.UserInput) => Effect.Effect<void, E, R>) =>
  Effect.gen(function*() {
    if (!(yield* Stdio.Stdio.use((stdio) => stdio.stdinIsTerminal))) return yield* Effect.never
    const terminal = yield* Terminal.Terminal
    for (;;) {
      const last = yield* Effect.scoped(Effect.gen(function*() {
        const input = yield* terminal.readInput
        let last: Terminal.UserInput | undefined
        for (;;) {
          const next = yield* Effect.option(Queue.take(input))
          if (Option.isNone(next)) return last
          last = next.value
          if (isCtrl(last, "c")) return last
          yield* onKey(last)
        }
      }))
      if (last !== undefined && isCtrl(last, "c")) return
      if (last === undefined || !(last.key.name === "escape" || isCtrl(last, "d"))) return yield* Effect.never
    }
  })

const isCtrl = (input: Terminal.UserInput, name: string) => input.key.ctrl && input.key.name === name

/** Hides the cursor while the map draws; shows it and clears the map's tab state when the map ends, by q, ctrl-c or interrupt. */
const cursorHidden = Effect.acquireRelease(
  Terminal.Terminal.use((t) => t.display("\x1b[?25l")),
  () => Terminal.Terminal.use((t) => t.display("\x1b[?25h\x1b]7501;state=clear\x1b\\")).pipe(Effect.ignore),
)

export const map = Command.make(
  "map",
  {},
  Effect.fn(function*() {
    if (!Bun.which("rex")) return yield* new Refused({ message: "rex is not on the PATH; agent-board map needs Rex" })
    const terminal = yield* Terminal.Terminal
    // A failed write only loses that frame, as with a plain write to stdout.
    const show = (text: string) => terminal.display(text).pipe(Effect.ignore)
    let last: Snapshot | undefined
    let note: string | undefined
    let sent = nothingSent
    let questions: ReadonlyArray<OwnerAsk> = []

    // Keys: digits jump between sessions; q or ctrl-c ends the map.
    const keys = readKeys((key) =>
      Effect.gen(function*() {
        const text = Option.getOrElse(key.input, () => "")
        if (text === "q") return yield* Effect.fail("quit" as const)
        if (!/^[0-9]$/.test(text) || last === undefined) return
        const target = text === "0" ? last.hqSessionId : last.projects[Number(text) - 1]?.sessionId
        if (target === undefined) return
        yield* Effect.forkChild(select(target).pipe(Effect.map((complaint) => {
          note = complaint === undefined ? undefined : `could not switch: ${complaint}`
        })))
      })
    ).pipe(Effect.catch(() => Effect.void))

    const draw = Effect.gen(function*() {
      for (let frame = 0;; frame++) {
        // Rex every 2 s (4 frames); the spinner turns every half second.
        if (frame % 4 === 0) {
          // The board every 6 s; Rex every 2 s.
          if (frame % 12 === 0) {
            const asked = yield* ownerQuestions
            if (Option.isSome(asked)) questions = asked.value
          }
          const read = yield* Effect.option(snapshot)
          if (Option.isSome(read)) {
            last = { ...read.value, questions }
            // Only when something changed: Rex notifies the owner on each report.
            const out = changedReports(last, sent)
            sent = out.sent
            if (out.send !== "") yield* show(out.send)
          }
        }
        if (last !== undefined) {
          const width = (yield* terminal.columns) || 80
          const lines = render(last, { width, frame, now: new Date(), ...(note === undefined ? {} : { note }) })
          yield* show(`\x1b[H\x1b[2J${lines.join("\n")}`)
        } else if (frame === 0) {
          yield* Console.log("reading Rex…")
        }
        yield* Effect.sleep("500 millis")
      }
    })

    yield* Effect.scoped(cursorHidden.pipe(Effect.andThen(Effect.raceFirst(draw, keys))))
  }, Effect.provide(Rex.RexCommands.layer)),
).pipe(Command.withDescription("The HQ map in Rex: every project session and its agents, live; keys 1-9 jump to a project"))
