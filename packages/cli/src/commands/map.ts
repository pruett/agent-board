/**
 * `map`: the HQ map in Rex. Every two seconds it reads HQ and every project session from Rex,
 * and every six the questions waiting on the owner from the board (as the owner). It draws those
 * questions first, then the tree (orchestrator → projects → lead and contributors, each with the
 * status its Claude reports), and reports OSC 7501 records (one per project, plus the board's own),
 * so HQ's tab in Rex shows when a question waits on the owner, or any project is working or blocked. Keys 1-9 switch the Rex app to a project's
 * session, 0 back to HQ (needs Rex's Remote Control).
 */
import { Console, DateTime, Effect, Option } from "effect"
import { Read } from "@agent-board/protocol"
import { Command } from "effect/cli"
import * as Rex from "@agent-board/host-rex"
import { type OwnerAsk, render, snapshot, type Snapshot, statusReports } from "@agent-board/host-rex/map"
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
const select = async (sessionId: string): Promise<string | undefined> => {
  const proc = Bun.spawn(["rex", "--timeout", "3s", "do", "session.select", `session_id=${sessionId}`], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
  return code === 0 ? undefined : err.trim().split("\n")[0] || `rex exited ${code}`
}

export const map = Command.make(
  "map",
  {},
  Effect.fn(function*() {
    if (!Bun.which("rex")) return yield* new Refused({ message: "rex is not on the PATH; agent-board map needs Rex" })
    let last: Snapshot | undefined
    let note: string | undefined
    let ids: ReadonlySet<string> = new Set()
    let questions: ReadonlyArray<OwnerAsk> = []

    // Keys: digits jump between sessions; q or ctrl-c ends the map.
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true)
      process.stdin.resume()
      process.stdin.on("data", (data: Buffer) => {
        const key = data.toString()
        if (key === "q" || key === "\x03") {
          process.stdout.write("\x1b[?25h\x1b]7501;state=clear\x1b\\")
          process.exit(0)
        }
        if (!/^[0-9]$/.test(key) || last === undefined) return
        const target = key === "0" ? last.hqSessionId : last.projects[Number(key) - 1]?.sessionId
        if (target === undefined) return
        void select(target).then((complaint) => {
          note = complaint === undefined ? undefined : `could not switch: ${complaint}`
        })
      })
    }

    process.stdout.write("\x1b[?25l")
    for (let frame = 0;; frame++) {
      // Rex every 2 s (4 frames); the spinner turns every half second.
      if (frame % 4 === 0) {
        // The board every 6 s; Rex every 2 s.
        if (frame % 12 === 0) {
          const asked = yield* ownerQuestions
          if (Option.isSome(asked)) questions = asked.value
        }
        const read = yield* snapshot.pipe(Effect.provide(Rex.RexCommands.layer), Effect.option)
        if (Option.isSome(read)) {
          last = { ...read.value, questions }
          const out = statusReports(last, ids)
          ids = out.ids
          process.stdout.write(out.reports.join(""))
        }
      }
      if (last !== undefined) {
        const lines = render(last, { width: process.stdout.columns || 80, frame, now: new Date(), ...(note === undefined ? {} : { note }) })
        process.stdout.write(`\x1b[H\x1b[2J${lines.join("\n")}`)
      } else if (frame === 0) {
        yield* Console.log("reading Rex…")
      }
      yield* Effect.sleep("500 millis")
    }
  }),
).pipe(Command.withDescription("The HQ map in Rex: every project session and its agents, live; keys 1-9 jump to a project"))
