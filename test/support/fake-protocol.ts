/**
 * An in-memory Read and Talk for ui-app tests: tasks the test seeds, a watch the test pushes changes
 * to, and every Talk.request / Talk.answer recorded. Answering an ask completes it and makes the
 * asker ready again, as the board does. No board, no network.
 */
import {
  BoardChange,
  BoardError,
  mainChannel,
  MessageId,
  projectChannel,
  Read,
  type Role,
  Talk,
  Task,
  type TaskKind,
  TaskId,
  TaskRef,
  type TaskState,
  type TaskTree,
  Thread,
  ThreadMessage,
} from "@agent-board/protocol"
import { UiConfig } from "@agent-board/ui-app"
import { DateTime, Effect, Layer, Option, PubSub, Stream } from "effect"

const closed = new Set<TaskState>(["completed", "failed", "canceled"])
const at = DateTime.makeUnsafe("2026-12-01T10:00:00Z")

/** A task from the few fields a test cares about. */
export const task = (fields: {
  readonly id: string
  readonly kind: TaskKind
  readonly for: Role
  readonly from: Role
  readonly brief: string
  readonly state?: TaskState
  readonly project?: string
  readonly parent?: string
  readonly result?: string
  readonly channel?: string
}): Task =>
  new Task({
    id: TaskId.make(fields.id),
    channel: fields.channel ?? (fields.project ? projectChannel(fields.project) : mainChannel),
    for: fields.for,
    from: fields.from,
    kind: fields.kind,
    project: Option.fromNullishOr(fields.project),
    parent: Option.map(Option.fromNullishOr(fields.parent), (p) => TaskId.make(p)),
    state: fields.state ?? "ready",
    brief: fields.brief,
    result: Option.fromNullishOr(fields.result),
  })

export const change = (channel: string, id?: string): BoardChange =>
  new BoardChange({ channel, task: Option.map(Option.fromNullishOr(id), (t) => TaskId.make(t)), at })

export interface Fake {
  /** Read, Talk and UiConfig over the in-memory tasks. */
  readonly layer: Layer.Layer<Read | Talk | UiConfig>
  /** Adds or replaces tasks, and thread lines by task id. */
  readonly seed: (input: { readonly tasks?: ReadonlyArray<Task>; readonly threads?: Record<string, ReadonlyArray<string>> }) => void
  /** Changes one task in place. */
  readonly update: (id: string, patch: Partial<Pick<Task, "state" | "result">>) => void
  /** Emits a change on every open watch. */
  readonly push: (change: BoardChange) => void
  readonly calls: { readonly request: Array<string>; readonly answer: Array<[TaskId, string]> }
  /** How many times each Read verb ran, by name. */
  readonly reads: Record<string, number>
  /** When set, Talk verbs fail with this reason. */
  failTalk: string | undefined
}

export const makeFake = (options: { readonly projects?: ReadonlyArray<string> } = {}): Fake => {
  const tasks = new Map<string, Task>()
  const threads = new Map<string, Array<ThreadMessage>>()
  const pubsub = Effect.runSync(PubSub.unbounded<BoardChange>())
  const calls: Fake["calls"] = { request: [], answer: [] }
  const reads: Record<string, number> = {}
  let next = 100

  const count = (verb: string) => (reads[verb] = (reads[verb] ?? 0) + 1)
  const all = () => [...tasks.values()].sort((a, b) => Number(a.id) - Number(b.id))
  const set = (t: Task) => tasks.set(t.id, t)
  let said = 0
  const say = (id: string, from: string, text: string) =>
    threads.set(id, [...(threads.get(id) ?? []), new ThreadMessage({ id: MessageId.make(`m${++said}`), from, at, text })])
  const patch = (id: string, fields: Partial<Pick<Task, "state" | "result">>) => {
    const t = tasks.get(id)
    if (t) set(new Task({ ...t, ...fields }))
  }

  const fake: Fake = {
    failTalk: undefined,
    calls,
    reads,
    seed: (input) => {
      for (const t of input.tasks ?? []) set(t)
      for (const [id, lines] of Object.entries(input.threads ?? {})) {
        for (const line of lines) say(id, tasks.get(id)?.from ?? "owner", line)
      }
    },
    update: patch,
    push: (c) => void Effect.runSync(PubSub.publish(pubsub, c)),
    layer: Layer.mergeAll(
      Layer.succeed(Read, {
        inbox: () => Effect.sync(() => (count("inbox"), all().filter((t) => t.for === "owner" && !closed.has(t.state)))),
        requests: () =>
          Effect.sync(() => (count("requests"), all().filter((t) => t.kind === "request" && t.channel === mainChannel).reverse())),
        tree: (project) =>
          Effect.sync(() => {
            count("tree")
            const inProject = all().filter((t) => Option.contains(t.project, project))
            const ids = new Set(inProject.map((t) => t.id))
            const node = (t: Task): TaskTree => ({ task: t, children: inProject.filter((c) => Option.contains(c.parent, t.id)).map(node) })
            return inProject.filter((t) => Option.match(t.parent, { onNone: () => true, onSome: (p) => !ids.has(p) })).map(node)
          }),
        thread: (id) =>
          Effect.suspend(() => {
            count("thread")
            const t = tasks.get(id)
            return t
              ? Effect.succeed(new Thread({ task: t, messages: threads.get(id) ?? [] }))
              : Effect.fail(new BoardError({ operation: "thread", reason: `no task ${id}`, status: 404 }))
          }),
        watch: () => Stream.fromPubSub(pubsub),
      }),
      Layer.succeed(Talk, {
        request: (text) =>
          Effect.suspend(() => {
            calls.request.push(text)
            if (fake.failTalk) return Effect.fail(new BoardError({ operation: "request", reason: fake.failTalk }))
            const id = String(next++)
            set(task({ id, kind: "request", for: "orchestrator", from: "owner", brief: text }))
            return Effect.succeed(new TaskRef({ id: TaskId.make(id), channel: mainChannel }))
          }),
        answer: (ask, text) =>
          Effect.suspend(() => {
            calls.answer.push([ask, text])
            if (fake.failTalk) return Effect.fail(new BoardError({ operation: "answer", reason: fake.failTalk }))
            const t = tasks.get(ask)
            if (!t) return Effect.fail(new BoardError({ operation: "answer", reason: `no task ${ask}`, status: 404 }))
            say(ask, "owner", text)
            patch(ask, { state: "completed", result: Option.some(text) })
            Option.map(t.parent, (p) => patch(p, { state: "ready" }))
            return Effect.void
          }),
        assign: () => Effect.die("fake: assign"),
        ask: () => Effect.die("fake: ask"),
        done: () => Effect.die("fake: done"),
        fail: () => Effect.die("fake: fail"),
        wait: () => Effect.die("fake: wait"),
        cancel: () => Effect.die("fake: cancel"),
      }),
      Layer.succeed(UiConfig, { boardUrl: "fake", token: "fake", machine: "test", projects: options.projects ?? ["p"] }),
    ),
  }
  return fake
}
