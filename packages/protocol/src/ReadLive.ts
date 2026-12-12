/** The read-only verbs over the board: inbox, tree, thread, requests, watch. */
import { Duration, Effect, Layer, Option, Schedule, Stream } from "effect"
import { Board, TaskId } from "./Board.ts"
import type { BoardError } from "./errors.ts"
import { Caller } from "./Caller.ts"
import { rowKey } from "./Closing.ts"
import { mainChannel, projectChannel, workChannel } from "./chain.ts"
import { allProjects, askingIds, label, protocolTasks, readyFor, toTask } from "./internal.ts"
import { BoardChange, ClosingTask, OwnerQuestion, ProjectReport, Read, RowReport, Task, type TaskTree, Thread, ThreadMessage } from "./Read.ts"

/** How long one poll of the feed waits for an event; VB answers by 25 s at most. */
const POLL = Duration.seconds(25)

/** Between failed polls: 0.5 s, doubling, never more than 30 s, for as long as it takes. */
const RECONNECT = Schedule.min([Schedule.exponential(Duration.millis(500)), Schedule.spaced(Duration.seconds(30))])

/** A failure worth polling again after: no answer, or the board's own trouble (5xx), not a refusal. */
const transient = (e: BoardError) => e.status === undefined || e.status >= 500

const closed = new Set(["completed", "failed", "canceled"])

/** Read over Board, for the Caller. */
export const ReadLive: Layer.Layer<Read, never, Board | Caller> = Layer.effect(
  Read,
  Effect.gen(function*() {
    const board = yield* Board
    const caller = yield* Caller

    /** Ready tasks for my role where it is addressed: in my project when I have one, else in every one. */
    const inbox = Effect.fn("Read.inbox")(function*() {
      if (caller.role === "owner") {
        const threads = yield* board.threads(mainChannel)
        const asking = threads.flatMap((t) => askingIds(t.root.labels[label.asking]).map((id) => TaskId.make(id)))
        const tasks = yield* Effect.forEach(asking, (id) => board.task(id).pipe(Effect.option))
        // Only what still waits: a task cancelled or finished another way is no longer the owner's to answer.
        return yield* protocolTasks("inbox", tasks.flatMap((t) => (Option.isSome(t) && t.value.state === "blocked" ? [t.value] : [])))
      }
      const projects = caller.role === "orchestrator"
        ? Option.none<ReadonlyArray<string>>()
        : Option.map(caller.project, (p) => [p])
      const ready = yield* readyFor(board, [caller.role], projects)
      return yield* protocolTasks("inbox", ready)
    })

    const tree = Effect.fn("Read.tree")(function*(project: string) {
      const lists = yield* Effect.forEach(
        [projectChannel(project), workChannel(project)],
        (channel) => board.listTasks(channel, { state: "all" }),
      )
      const tasks = (yield* protocolTasks("tree", lists.flat())).sort((a, b) => Number(a.id) - Number(b.id) || 0)
      const ids = new Set(tasks.map((t) => t.id))
      const childrenOf = (id: TaskId): ReadonlyArray<TaskTree> =>
        tasks.filter((t) => Option.contains(t.parent, id)).map(node)
      const node = (task: Task): TaskTree => ({ task, children: childrenOf(task.id) })
      return tasks.filter((t) => Option.match(t.parent, { onNone: () => true, onSome: (p) => !ids.has(p) })).map(node)
    })

    /**
     * The task and its thread, oldest first. The result is the full text its labelled result reply
     * holds (VB keeps a summary when it is long). A question this task waits on through needs (an
     * ask passed up the chain) shows here too: the question and its answer, in full, and nothing
     * else from that thread, so no line points at a task further up that the reader cannot open.
     */
    const thread = Effect.fn("Read.thread")(function*(id: TaskId) {
      const root = yield* board.task(id)
      const task = yield* toTask("thread", root)
      const found = yield* board.thread(id)
      const asked = yield* Effect.forEach(root.needs, (need) =>
        board.task(need).pipe(
          Effect.flatMap((t) => toTask("thread", t)),
          Effect.flatMap((t) =>
            t.kind === "ask"
              ? board.thread(need).pipe(
                Effect.map((th) => [th.root, ...th.replies.filter((m) => m.labels[label.result] !== undefined)]),
              )
              : Effect.succeed([])
          ),
          Effect.orElseSucceed(() => []),
        ))
      const messages = [found.root, ...found.replies, ...asked.flat()]
        .sort((a, b) => a.at.epochMilliseconds - b.at.epochMilliseconds)
        // A message that says whose words it carries (a task's root, the owner's reply passed on) is theirs.
        .map((m) => new ThreadMessage({ id: m.id, from: m.labels[label.from] ?? m.author, at: m.at, text: m.text }))
      const full = found.replies.findLast((m) => m.labels[label.result] !== undefined)
      const result = full === undefined
        ? task.result
        : Option.some(full.text.slice(`${full.labels[label.result]}: `.length))
      // What this task handed down, so a parent woken after `wait` knows what came back.
      const below = task.for === "orchestrator"
        ? Option.some(allProjects)
        : task.for === "lead"
        ? Option.map(task.project, workChannel)
        : Option.none<string>()
      const assigned = Option.isNone(below) ? [] : yield* board.listTasks(below.value, { state: "all", labels: { [label.parent]: id } }).pipe(
        Effect.flatMap((all) => protocolTasks("thread", all)),
        Effect.map((all) => all.filter((t) => t.kind === "assign").sort((a, b) => Number(a.id) - Number(b.id) || 0)),
        Effect.orElseSucceed(() => []),
      )
      const fromLabels: Record<string, string> = Object.fromEntries(
        (["phase", "branch", "workspace", "ticket", "row", "request", "merge", "base", "pr", "head", "agent"] as const).flatMap((k) =>
          root.labels[label[k]] === undefined ? [] : [[k, root.labels[label[k]]!]]
        ),
      )
      // A build task sent back: the findings of the task that sent it. A review: verify's result, its proof.
      const returnedBy = root.labels[label.returned]
      const parent = root.labels[label.parent]
      const returned = returnedBy === undefined ? undefined : yield* fullResult(TaskId.make(returnedBy))
      const proof = fromLabels.phase !== "review" || parent === undefined ? undefined : yield* verifyResult(TaskId.make(parent))
      return new Thread({
        task: new Task({ ...task, result }),
        messages,
        assigned,
        ...fromLabels,
        ...(returned === undefined ? {} : { returned }),
        ...(proof === undefined ? {} : { proof }),
      })
    })

    /** A task's full result: its labelled result reply (VB keeps only a summary when it is long), else the summary. */
    const fullResult = (id: TaskId) =>
      Effect.gen(function*() {
        const t = yield* board.task(id)
        const replies = (yield* board.thread(id)).replies
        const full = replies.findLast((m) => m.labels[label.result] !== undefined)
        return full === undefined ? Option.getOrUndefined(t.result) : full.text.slice(`${full.labels[label.result]}: `.length)
      }).pipe(Effect.orElseSucceed(() => undefined))

    /** The result of a verify task; none when the task is another phase's. */
    const verifyResult = (id: TaskId) =>
      board.task(id).pipe(
        Effect.flatMap((t) => (t.labels[label.phase] === "verify" ? fullResult(id) : Effect.succeed(undefined))),
        Effect.orElseSucceed(() => undefined),
      )

    const report = Effect.fn("Read.report")(function*(project: string, request?: string) {
      const [all, aboveAll] = yield* Effect.all([
        board.listTasks(workChannel(project), { state: "all" }),
        board.listTasks(projectChannel(project), { state: "all" }),
      ])
      // Scoped to a request: its tasks (`ab.request`), and the questions and failures raised about them.
      const work = request === undefined ? all : all.filter((t) => t.labels[label.request] === request)
      const ids = new Set(work.map((t) => String(t.id)))
      const above = request === undefined ? aboveAll : aboveAll.filter((t) => ids.has(t.labels[label.about] ?? ""))
      const phased = work.filter((t) => t.labels[label.phase] !== undefined && t.state !== "canceled")
        .sort((a, b) => Number(a.id) - Number(b.id))
      // One row per (request, Tasks row): two requests' T1 rows in one project are two rows.
      const byRow = new Map<string, Array<(typeof phased)[number]>>()
      for (const t of phased) {
        const key = rowKey(t)
        if (key !== undefined) byRow.set(key, [...(byRow.get(key) ?? []), t])
      }
      const count = (ts: ReadonlyArray<(typeof phased)[number]>, f: (t: (typeof phased)[number]) => number) => ts.reduce((n, t) => n + f(t), 0)
      const rows = [...byRow.entries()].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true })).map(([, ts]) => {
        const latest = ts.at(-1)!
        const row = latest.labels[label.row]!
        const request = latest.labels[label.request]
        const last = (k: string) => ts.map((t) => t.labels[k]).findLast((v) => v !== undefined)
        const pick = (name: "pr" | "head" | "branch" | "workspace", k: string) => (last(k) === undefined ? {} : { [name]: last(k)! })
        return new RowReport({
          row,
          ...(request === undefined ? {} : { request }),
          task: latest.id,
          phase: latest.labels[label.phase]!,
          state: latest.state,
          ...pick("pr", label.pr),
          ...pick("head", label.head),
          ...pick("branch", label.branch),
          ...pick("workspace", label.workspace),
          failures: count(ts, (t) => Number(t.labels[label.failures]) || 0),
          timedOut: count(ts, (t) => (t.labels[label.timedOut] === undefined ? 0 : 1)),
          returns: count(ts, (t) => (t.labels[label.returned] === undefined ? 0 : 1)),
        })
      })
      const closing = phased.filter((t) => t.labels[label.row] === undefined).map((t) =>
        new ClosingTask({ task: t.id, phase: t.labels[label.phase]!, state: t.state })
      )
      const line = (t: (typeof phased)[number], what: string, text: string) => {
        const row = t.labels[label.row]
        const phase = t.labels[label.phase]
        return `#${t.id}${row === undefined ? "" : ` ${row}`}${phase === undefined ? "" : ` ${phase}`} ${what}: ${text.trim().split("\n").join(" ")}`
      }
      const result = (t: (typeof phased)[number]) => Option.getOrElse(t.result, () => "")
      const misses = [
        ...phased.flatMap((t) => [
          ...(t.labels[label.timedOut] !== undefined ? [line(t, `timed out (${t.labels[label.timedOut]})`, result(t))] : []),
          ...(t.labels[label.timedOut] === undefined && (t.state === "failed" || t.labels[label.failures] !== undefined)
            ? [line(t, `failed${t.labels[label.failures] === undefined ? "" : ` ${t.labels[label.failures]} times`}`, result(t))]
            : []),
          ...(t.labels[label.returned] === undefined ? [] : [line(t, `sent back by #${t.labels[label.returned]}`, t.text.split("\n").slice(2).join(" "))]),
        ]),
        // A phase task's question, or its failure raised to the plan phase: what the plan had not settled.
        ...above.filter((t) => t.labels[label.about] !== undefined && t.labels[label.intent] === "change" && t.state !== "canceled")
          .map((t) => `#${t.id} ${t.labels[label.row] ?? ""} ${t.labels[label.kind] === "failed" ? "failure raised" : "asked"} (about #${t.labels[label.about]}): ${t.text.trim().split("\n").join(" ")}`.replace(/\s{2,}/g, " ")),
      ]
      return new ProjectReport({ project, ...(request === undefined ? {} : { request }), rows, closing, misses })
    })

    /**
     * The owner's requests, newest first: every open one, and each closed one whose thread was last
     * active (its result reply, as a rule) within `days`.
     */
    const requests = Effect.fn("Read.requests")(function*(days = 7) {
      if (caller.role !== "owner") return []
      const byKind = { [label.kind]: "request" }
      const [tasks, threads] = yield* Effect.all([
        board.listTasks(mainChannel, { state: "all", labels: byKind }),
        board.threads(mainChannel, byKind),
      ])
      const lastAt = new Map(threads.map((t) => [t.root.id, Option.getOrElse(t.last, () => t.root).at.epochMilliseconds]))
      const since = Date.now() - Duration.toMillis(Duration.days(days))
      const recent = tasks
        .filter((t) => !closed.has(t.state) || (lastAt.get(t.id) ?? t.createdAt.epochMilliseconds) >= since)
        .sort((a, b) => b.createdAt.epochMilliseconds - a.createdAt.epochMilliseconds || Number(b.id) - Number(a.id))
      return yield* protocolTasks("requests", recent)
    })

    /**
     * The owner's open questions, oldest first: each task waiting on the owner, the thread in main
     * to answer in, and the question as it was asked there (its `❓` reply).
     */
    const questions = Effect.fn("Read.questions")(function*() {
      if (caller.role !== "owner") return []
      const out: Array<OwnerQuestion> = []
      for (const t of yield* board.threads(mainChannel)) {
        const ids = askingIds(t.root.labels[label.asking])
        if (ids.length === 0) continue
        const found = yield* board.thread(t.root.id)
        for (const id of ids) {
          const got = yield* board.task(TaskId.make(id)).pipe(Effect.option)
          if (Option.isNone(got) || got.value.state !== "blocked") continue
          const [task] = yield* protocolTasks("questions", [got.value])
          if (task === undefined) continue
          const asked = [found.root, ...found.replies].reverse().find((r) => r.labels[label.kind] === "ask" && r.labels[label.about] === id)
          out.push(new OwnerQuestion({
            task,
            thread: TaskId.make(t.root.id),
            question: asked === undefined ? task.brief : asked.text.replace(/^❓\s*/, ""),
            at: asked?.at ?? t.root.at,
          }))
        }
      }
      return out.sort((a, b) => a.at.epochMilliseconds - b.at.epochMilliseconds)
    })

    /** The feed from now on, one long poll after another, each from the cursor the last one ended at. */
    const watch = () =>
      Stream.paginate(Option.none<string>(), (after) =>
        board.events(after, POLL).pipe(
          Effect.retry({ schedule: RECONNECT, while: transient }),
          Effect.map(({ events, cursor }) =>
            [
              events.map((e) => new BoardChange({ channel: e.channel, task: e.task, at: e.at })),
              Option.some(Option.some(cursor)),
            ] as const
          ),
        ))

    return Read.of({ inbox, tree, thread, report, requests, questions, watch })
  }),
)
