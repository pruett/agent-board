/**
 * `map`: the HQ map in Rex. Every two seconds it reads HQ and every project session from Rex,
 * and every six the questions waiting on the owner from the board (as the owner), and at once when
 * the runner nudges it about a new one (hqWatch.ts); a read that fails shows as an error line. It draws what
 * needs the owner first (those questions, then agents whose terminals report blocked or failed),
 * each under a letter: a question's letter shows it in full (who asks, its task and project, and
 * the thread it came from, scrollable; questionView.ts), where `a` opens an answer line, sent as
 * `agent-board answer <task> --response <id>` under a response id shown before it is sent (a failed
 * send keeps the id and text, so `a` retries without posting twice); an agent's letter shows its
 * terminal. Then the tree (orchestrator → projects → lead and contributors, each with the
 * status its Claude reports), and reports OSC 7501 records (one per project, plus the board's own),
 * so HQ's tab in Rex shows when a question waits on the owner, or any project is working or blocked. Keys 1-9 switch the Rex app to a project's
 * session, 0 back to HQ (needs Rex's Remote Control).
 */
import { Console, DateTime, Effect, type FileSystem, Option, type Path, Queue, Result, Stdio, Terminal } from "effect"
import { type OwnerQuestion, Read } from "@agent-board/protocol"
import { Command, Flag } from "effect/cli"
import * as Rex from "@agent-board/host-rex"
import { type Answering, type AttentionItem, changedReports, itemKeys, items, jump, nothingSent, type OwnerAsk, render, snapshot, type Snapshot } from "@agent-board/host-rex/map"
import { type QuestionDetail, renderQuestion } from "@agent-board/host-rex/question"
import { type QuestionView, readDetail, viewKey } from "../questionView.ts"
import { Refused } from "../errors.ts"
import { printJson } from "../io.ts"
import { asCaller } from "../who.ts"
import { self, sh } from "./up.ts"
import { diskStat, mapEnv, nudgeStamp, ownBinary, stampOf, writeMapRecord } from "../hqWatch.ts"

/** The questions waiting on the owner, as the map and the palette show them. */
export const toOwnerAsks = (qs: ReadonlyArray<OwnerQuestion>): ReadonlyArray<OwnerAsk> =>
  qs.map((q): OwnerAsk => ({
    task: q.task.id,
    ...(Option.isSome(q.task.project) ? { project: q.task.project.value } : {}),
    question: q.question,
    at: new Date(DateTime.toEpochMillis(q.at)),
    asker: q.task.kind === "ask" ? q.task.from : q.task.for,
  }))

/** Why a read failed, in one line: a board error's reason, or the error's message. */
export const reasonOf = (e: unknown): string => {
  const r = (e as { reason?: unknown; message?: unknown })
  const text = typeof r?.reason === "string" ? r.reason : typeof r?.message === "string" ? r.message : String(e)
  return text.split("\n")[0]!.slice(0, 200) || "unknown error"
}

/** The questions waiting on the owner, from the board; a failure carries why the board could not be read. */
export const ownerQuestions: Effect.Effect<
  Result.Result<ReadonlyArray<OwnerAsk>, string>,
  never,
  FileSystem.FileSystem | Path.Path
> = asCaller(() => Read.use((r) => r.questions())).pipe(
  Effect.map((qs) => Result.succeed(toOwnerAsks(qs))),
  Effect.catch((e) => Effect.succeed(Result.fail(reasonOf(e)))),
)

/** Questions and the read's error from a read: the new questions, or the last ones and why the read failed. */
export const afterRead = (
  read: Result.Result<ReadonlyArray<OwnerAsk>, string>,
  last: ReadonlyArray<OwnerAsk>,
): { readonly questions: ReadonlyArray<OwnerAsk>; readonly questionsError?: string } =>
  Result.isSuccess(read) ? { questions: read.success } : { questions: last, questionsError: read.failure }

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
    let questionsError: string | undefined
    const readQuestions = Effect.gen(function*() {
      const read = afterRead(yield* ownerQuestions, questions)
      questions = read.questions
      questionsError = read.questionsError
      if (last !== undefined) last = withQuestions(last)
      // A question no longer waiting (answered here or elsewhere) is closed, back to the map.
      if (viewing !== undefined && questionsError === undefined && !questions.some((q) => q.task === viewing!.task)) {
        viewing = undefined
        detail = undefined
      }
    })
    const withQuestions = (snap: Snapshot): Snapshot => {
      const { questionsError: _, ...rest } = snap
      return { ...rest, questions, ...(questionsError === undefined ? {} : { questionsError }) }
    }
    /** The question shown in full, when one is picked, and its thread once read. */
    let viewing: QuestionView | undefined
    let detail: QuestionDetail | undefined
    let page = 10
    let pasting = false
    /** Answers that did not reach the board, by task: the same letter reopens them under the same response id. */
    const unsent = new Map<string, Answering>()
    const drawNow = Effect.suspend(() => frameOnce)

    const send = (a: Answering) =>
      Effect.gen(function*() {
        note = `sending #${a.task} (${a.response})…`
        yield* drawNow
        const sent = yield* sh([...self(), "answer", a.task, a.text, "--response", a.response])
        if (sent.exitCode === 0) {
          unsent.delete(a.task)
          note = `answered #${a.task} (${a.response})`
        } else {
          unsent.set(a.task, a)
          note = `could not answer #${a.task}: ${sent.stderr.trim().split("\n")[0] || sent.exitCode} · a retries it as ${a.response}`
        }
        yield* readQuestions
        yield* drawNow
      })

    // Keys: digits jump between sessions, letters pick what needs you; q or ctrl-c ends the map.
    // A question shown in full takes the keys (viewKey); a paste arrives between paste-start and paste-end.
    const keys = readKeys((key) =>
      Effect.gen(function*() {
        const name = key.key.name
        const text = Option.getOrElse(key.input, () => "")
        if (name === "paste-start" || name === "paste-end") {
          pasting = name === "paste-start"
          return
        }
        // A question shown in full takes every key: scroll, answer, esc back to the map.
        if (viewing !== undefined) {
          const step = viewKey(viewing, { name, text, pasting }, page, unsent)
          viewing = step.view
          if (viewing === undefined) detail = undefined
          else note = undefined
          if (step.send !== undefined) yield* Effect.forkChild(send(step.send).pipe(Effect.ignore))
          yield* drawNow
          return
        }
        if (text === "q") return yield* Effect.fail("quit" as const)
        if (last === undefined) return
        const pick = itemKeys.indexOf(text)
        if (text.length === 1 && pick >= 0) {
          const item = items(last)[pick]
          if (item === undefined) return
          if (item._tag === "Question") {
            const ask = item.ask
            viewing = { task: ask.task, scroll: 0 }
            detail = { ask }
            note = undefined
            yield* drawNow
            yield* Effect.forkChild(readDetail(ask).pipe(Effect.flatMap((read) =>
              Effect.suspend(() => {
                if (viewing?.task === ask.task) detail = read
                return drawNow
              })
            )))
          } else {
            yield* Effect.forkChild(jump(item.agent.blockId).pipe(Effect.map((complaint) => {
              note = complaint === undefined ? undefined : `could not show it: ${complaint}`
            })))
          }
          return
        }
        if (!/^[0-9]$/.test(text)) return
        const target = text === "0" ? last.hqSessionId : last.projects[Number(text) - 1]?.sessionId
        if (target === undefined) return
        yield* Effect.forkChild(select(target).pipe(Effect.map((complaint) => {
          note = complaint === undefined ? undefined : `could not switch: ${complaint}`
        })))
      })
    ).pipe(Effect.catch(() => Effect.void))

    // Who this map is, for the runner's watch: it restarts a map whose binary an install replaced.
    const binary = ownBinary()
    const stamp = binary === undefined ? undefined : stampOf(diskStat(binary))
    yield* Effect.sync(() =>
      writeMapRecord({
        pid: process.pid,
        ...(process.env.REX_BLOCK ? { block: process.env.REX_BLOCK } : {}),
        cwd: process.cwd(),
        argv: [...self(), "map"],
        env: mapEnv(),
        ...(binary === undefined ? {} : { binary }),
        ...(stamp === undefined ? {} : { stamp }),
      })
    ).pipe(Effect.ignore)
    let nudged = nudgeStamp()

    let frame = 0
    const frameOnce = Effect.gen(function*() {
      if (last === undefined) return
      const width = (yield* terminal.columns) || 80
      if (viewing !== undefined && detail !== undefined) {
        const height = (yield* terminal.rows) || 24
        const out = renderQuestion(detail, {
          width,
          height,
          now: new Date(),
          scroll: viewing.scroll,
          ...(viewing.answering === undefined ? {} : { answering: viewing.answering }),
          ...(note === undefined ? {} : { note }),
        })
        viewing = { ...viewing, scroll: out.scroll }
        page = Math.max(1, height - 6)
        return yield* show(`\x1b[H\x1b[2J${out.lines.join("\n")}`)
      }
      const lines = render(last, {
        width,
        frame,
        now: new Date(),
        ...(note === undefined ? {} : { note }),
      })
      yield* show(`\x1b[H\x1b[2J${lines.join("\n")}`)
    })

    const draw = Effect.gen(function*() {
      for (;; frame++) {
        // A nudge from the runner (a new question for the owner): read the board now.
        const nudge = nudgeStamp()
        if (nudge !== nudged) {
          nudged = nudge
          yield* readQuestions
        }
        // Rex every 2 s (4 frames); the spinner turns every half second.
        if (frame % 4 === 0) {
          // The board every 6 s; Rex every 2 s.
          if (frame % 12 === 0) yield* readQuestions
          const read = yield* Effect.option(snapshot)
          if (Option.isSome(read)) {
            last = withQuestions(read.value)
            // Only when something changed: Rex notifies the owner on each report.
            const out = changedReports(last, sent)
            sent = out.sent
            if (out.send !== "") yield* show(out.send)
          }
        }
        if (last !== undefined) yield* frameOnce
        else if (frame === 0) yield* Console.log("reading Rex…")
        yield* Effect.sleep("500 millis")
      }
    })

    yield* Effect.scoped(cursorHidden.pipe(Effect.andThen(Effect.raceFirst(draw, keys))))
  }, Effect.provide(Rex.RexCommands.layer)),
).pipe(Command.withDescription("The HQ map in Rex: every project session and its agents, live; keys 1-9 jump to a project, a-z show what needs you: a question in full, to answer, or a blocked agent"))

/** A row of Rex's palette picker (`rex.ui.pick`): what `needs-you` prints, one per item. */
interface PickRow {
  readonly id: string
  readonly title: string
  readonly subtitle?: string
  readonly icon?: string
  /** What the palette runs in a new tab when this row is picked: `agent-board` and these words. */
  readonly open?: ReadonlyArray<string>
}

const ago = (now: Date, at: Date) => {
  const s = Math.max(0, Math.round((now.getTime() - at.getTime()) / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`
}

/**
 * A "needs you" item as a palette row: `q:<task>` opens the question in full (`question <task>`, in
 * a new tab, where it is answered), `a:<block>` shows an agent. The subtitle is the question's start.
 */
export const pickRow = (item: AttentionItem, now: Date): PickRow =>
  item._tag === "Question"
    ? {
      id: `q:${item.ask.task}`,
      title: `❓ #${item.ask.task} ${item.ask.project === undefined ? "HQ" : `📁 ${item.ask.project}`} · ${ago(now, item.ask.at)}`,
      subtitle: item.ask.question.replace(/\s+/g, " ").slice(0, 300),
      open: ["question", item.ask.task],
    }
    : {
      id: `a:${item.agent.blockId}`,
      title: `${item.agent.status?.state === "error" ? "✗ failed" : `▲ ${item.agent.status?.kind ?? "blocked"}`} · ${item.agent.role}${
        item.agent.task === undefined ? "" : ` ${item.agent.task}`
      } · ${item.where}`,
      ...(item.agent.status?.msg ? { subtitle: item.agent.status.msg } : {}),
    }

/**
 * The palette's rows: a board read error first (never "nothing needs you" when the board could not
 * be read), then each item, then a row that opens the map.
 */
export const needsYouRows = (snap: Snapshot, now: Date): ReadonlyArray<PickRow> => {
  const rows = items(snap).map((i) => pickRow(i, now))
  const error: ReadonlyArray<PickRow> = snap.questionsError === undefined ? [] : [{
    id: "error",
    title: "⚠ The board could not be read: questions for you may be missing",
    subtitle: snap.questionsError,
  }]
  return [
    ...error,
    ...rows,
    {
      id: "map",
      title: rows.length === 0 && error.length === 0 ? "Nothing needs you · open the HQ map" : "Open the HQ map",
      icon: "terminal",
    },
  ]
}

/**
 * `needs-you`: what waits on the owner, for Rex's command palette (the Agent Board Rex plugin).
 * Prints the items as picker rows (JSON), with a last row that opens the map; `--show <block>`
 * shows an agent's terminal; `--map` focuses the HQ map, opening HQ first when the map is gone.
 */
export const needsYou = Command.make(
  "needs-you",
  {
    show: Flag.String("show").pipe(Flag.withDescription("Show this agent's terminal (a block id from the rows)"), Flag.optional),
    openMap: Flag.Boolean("map").pipe(Flag.withDescription("Focus the HQ map, opening HQ when the map is gone"), Flag.withDefault(false)),
  },
  Effect.fn(function*({ show, openMap }) {
    if (!Bun.which("rex")) return yield* new Refused({ message: "rex is not on the PATH; agent-board needs-you needs Rex" })
    if (Option.isSome(show)) {
      const complaint = yield* jump(show.value)
      if (complaint !== undefined) return yield* new Refused({ message: `could not show ${show.value}: ${complaint}` })
      return
    }
    if (openMap) {
      const hq = yield* Rex.hq
      let block = yield* hq.live(Rex.mapName).pipe(Effect.orElseSucceed(() => Option.none<string>()))
      if (Option.isNone(block)) {
        const up = yield* sh([...self(), "up", "--host", "rex"])
        if (up.exitCode !== 0) return yield* new Refused({ message: `could not open HQ: ${up.stderr.trim().split("\n")[0] ?? up.exitCode}` })
        block = yield* hq.live(Rex.mapName).pipe(Effect.orElseSucceed(() => Option.none<string>()))
      }
      if (Option.isNone(block)) return yield* new Refused({ message: "the map did not open" })
      const complaint = yield* jump(block.value)
      if (complaint !== undefined) return yield* new Refused({ message: `could not show the map: ${complaint}` })
      return
    }
    const asked = yield* ownerQuestions
    const read = yield* Effect.option(snapshot)
    const snap: Snapshot = Option.isSome(read) ? read.value : { hqContributors: [], projects: [] }
    yield* printJson(needsYouRows({ ...snap, ...afterRead(asked, []) }, new Date()))
  }, Effect.provide(Rex.RexCommands.layer)),
).pipe(Command.withDescription("What needs you, as rows for Rex's command palette; --show <block> shows an agent, --map focuses the HQ map"))
