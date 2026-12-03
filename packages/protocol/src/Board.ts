/**
 * The single seam to Board (VB): the only board operations the verbs need, as one narrow service,
 * and its live layer over VB's HTTP routes. This is the only file that knows VB's wire format, and
 * the only one allowed to import `@vercel/board` (it needs nothing from it at run time: VB's own
 * client is Node-first, so the layer speaks HTTP through Effect's fetch client and stays
 * browser-safe).
 */
import { Context, DateTime, Duration, Effect, Layer, Option, Result, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http"
import { BoardError } from "./errors.ts"
import { label } from "./labels.ts"

/** The id of one message on the board. */
export const MessageId = Schema.String.pipe(Schema.brand("MessageId"))
export type MessageId = typeof MessageId.Type

/** The id of a task, which is the id of its root message; a thread is read by the same id. */
export const TaskId = MessageId
export type TaskId = MessageId

/** Labels on a message or task, as key to value (`msg=task` is `{ msg: "task" }`). */
export const Labels = Schema.Record(Schema.String, Schema.String)
export type Labels = typeof Labels.Type

/** Where a task is in its life on the board. */
export const TaskState = Schema.Literals(["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"])
export type TaskState = typeof TaskState.Type

/** A task as the board holds it: its root message plus state, needs and result. */
export class BoardTask extends Schema.Class<BoardTask>("@agent-board/protocol/BoardTask")({
  id: TaskId,
  channel: Schema.String,
  text: Schema.String,
  labels: Labels,
  state: TaskState,
  /** Tasks this one waits on; it becomes ready when all are completed. */
  needs: Schema.Array(TaskId),
  /** The result it was completed with, or the reason it failed. */
  result: Schema.Option(Schema.String),
  /** Who created it, as the board names them. */
  author: Schema.String,
  createdAt: Schema.DateTimeUtc,
  /** How many times it has been claimed; a claim's writes carry the epoch it was made at. */
  epoch: Schema.optionalKey(Schema.Number),
  /** Who holds it now, while it is claimed. */
  holder: Schema.optionalKey(Schema.String),
}) {}

/** One message, a root or a reply, as the board holds it. */
export class Message extends Schema.Class<Message>("@agent-board/protocol/Message")({
  id: MessageId,
  channel: Schema.String,
  /** The thread root it replies to; none for a root. */
  re: Schema.Option(MessageId),
  author: Schema.String,
  text: Schema.String,
  labels: Labels,
  /** Emoji name to who reacted with it. */
  reactions: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  at: Schema.DateTimeUtc,
}) {}

/** A thread: its root and every reply, oldest first. */
export class BoardThread extends Schema.Class<BoardThread>("@agent-board/protocol/BoardThread")({
  root: Message,
  replies: Schema.Array(Message),
}) {}

/** A thread as a list shows it: its root and its newest reply, if any. */
export class ThreadSummary extends Schema.Class<ThreadSummary>("@agent-board/protocol/ThreadSummary")({
  root: Message,
  last: Schema.Option(Message),
}) {}

/** A claim the board granted: the task and an opaque lease to renew or release it by. */
export class BoardClaim extends Schema.Class<BoardClaim>("@agent-board/protocol/BoardClaim")({
  task: BoardTask,
  lease: Schema.String,
}) {}

/** One event on the board's feed: what happened, in which channel, to which task, and when. */
export class BoardEvent extends Schema.Class<BoardEvent>("@agent-board/protocol/BoardEvent")({
  /** VB's event type: `message.posted`, `task.claimed`, `labels.changed`, … */
  type: Schema.String,
  channel: Schema.String,
  /** The task the event concerns: the task itself, or the task whose thread a reply is in. */
  task: Schema.Option(TaskId),
  /** The root of the thread the message is in: the message itself when it is a root. */
  root: MessageId,
  at: Schema.DateTimeUtc,
}) {}

/** What to make a task from. */
export interface CreateTask {
  readonly channel: string
  readonly text: string
  readonly labels: Labels
  /** Tasks it waits on before it is ready. */
  readonly needs?: ReadonlyArray<TaskId>
}

/** Which tasks to list in a channel (or a subtree, `p/`); every field narrows. Open tasks unless `state` says otherwise. */
export interface TaskFilter {
  readonly state?: TaskState | "open" | "all"
  readonly labels?: Labels
}

/** Where a board is and the token to call it with. */
export interface BoardConfig {
  /** The board's mount, `https://example.com/api/board`. */
  readonly url: string
  readonly token: string
  /**
   * Who is writing, as a role: every post, reply and new task carries it as \`ab.from\` unless it
   * names its own. One token is shared by every role, so this label, not VB's author, says who spoke.
   */
  readonly from?: string
  /** Seconds a claim asks for; the board's default when left out. */
  readonly lease?: number
}

/** The board operations the verbs need, and nothing else. */
export class Board extends Context.Service<Board, {
  /** Create a task; it is ready at once unless it has needs. */
  createTask(input: CreateTask): Effect.Effect<BoardTask, BoardError>
  /** Make an existing thread a task, its root the task's root; a thread that is a task already stays one. */
  makeTask(root: MessageId): Effect.Effect<BoardTask, BoardError>
  /** One task by id, as it stands now. */
  task(id: TaskId): Effect.Effect<BoardTask, BoardError>
  /** Claim one task by id; it must be ready. */
  claim(id: TaskId): Effect.Effect<BoardClaim, BoardError>
  /** Claim the oldest ready task in a channel with all these labels, waiting up to `wait`; none on timeout. */
  claimNext(channel: string, labels: Labels, wait: Duration.Duration): Effect.Effect<Option.Option<BoardClaim>, BoardError>
  /** Extend a claim's lease. */
  renew(claim: BoardClaim): Effect.Effect<void, BoardError>
  /** Give a claimed task back; it is ready again. */
  release(claim: BoardClaim): Effect.Effect<void, BoardError>
  /** Close a task with its result. The caller must hold its claim. */
  complete(id: TaskId, result: string): Effect.Effect<void, BoardError>
  /** Close a task as failed, with the reason. The caller must hold its claim. */
  fail(id: TaskId, reason: string): Effect.Effect<void, BoardError>
  /** Park a task, with why; this ends its claim when the caller holds it. */
  block(id: TaskId, reason?: string): Effect.Effect<void, BoardError>
  /** Let a parked task go: ready, or waiting while it has open needs. */
  unblock(id: TaskId): Effect.Effect<void, BoardError>
  /** Replace the tasks a task waits on. */
  setNeeds(id: TaskId, needs: ReadonlyArray<TaskId>): Effect.Effect<void, BoardError>
  /** Make a closed task ready again. */
  reopen(id: TaskId): Effect.Effect<void, BoardError>
  /** Close a task without a result, with why. */
  cancel(id: TaskId, reason?: string): Effect.Effect<void, BoardError>
  /**
   * Post a root message in a channel. With `id`, an idempotency key: the same caller posting
   * under it again gets the first message back; another caller gets `duplicate_id`.
   */
  post(channel: string, text: string, labels?: Labels, id?: string): Effect.Effect<Message, BoardError>
  /** Reply in a thread, with labels on the reply if given. */
  reply(thread: MessageId, text: string, labels?: Labels): Effect.Effect<Message, BoardError>
  /** Replace a message's labels (the board's own, under `board.`, stay). */
  setLabels(message: MessageId, labels: Labels): Effect.Effect<void, BoardError>
  /** Set these labels on a message, keeping its others. */
  addLabels(message: MessageId, labels: Labels): Effect.Effect<void, BoardError>
  /** Remove these labels from a message, keeping its others. */
  removeLabels(message: MessageId, keys: ReadonlyArray<string>): Effect.Effect<void, BoardError>
  /** Make a channel before anything is posted to it; one that exists stays as it is. */
  createChannel(path: string): Effect.Effect<void, BoardError>
  /** React to a message with an emoji, by name (`eyes`); reacting again with the same one changes nothing. */
  react(message: MessageId, emoji: string): Effect.Effect<void, BoardError>
  /** The tasks in a channel matching the filter, oldest first. */
  listTasks(channel: string, filter?: TaskFilter): Effect.Effect<ReadonlyArray<BoardTask>, BoardError>
  /** Every thread in a channel with all these labels, oldest activity first. */
  threads(channel: string, labels?: Labels): Effect.Effect<ReadonlyArray<ThreadSummary>, BoardError>
  /** A thread by its root. */
  thread(root: MessageId): Effect.Effect<BoardThread, BoardError>
  /**
   * The board's feed of events the caller may see, after `after` (from now when none), waiting up
   * to `wait` for the first; `cursor` is where to read on from, as the next call's `after`.
   */
  events(
    after: Option.Option<string>,
    wait: Duration.Duration,
  ): Effect.Effect<{ readonly events: ReadonlyArray<BoardEvent>; readonly cursor: string }, BoardError>
}>()("@agent-board/protocol/Board") {
  /** The board at `url`, called with `token`, over whichever HttpClient is provided. */
  static readonly layer = (config: BoardConfig): Layer.Layer<Board, never, HttpClient.HttpClient> =>
    Layer.effect(Board, make(config))

  /** The same, over `fetch`. */
  static readonly layerFetch = (config: BoardConfig): Layer.Layer<Board> =>
    Board.layer(config).pipe(Layer.provide(FetchHttpClient.layer))
}

// --- VB's wire format --------------------------------------------------------------------------

/** IDs are decimal numbers on a local board and `msg_…` strings on Vercel's; both become text. */
const WireId = Schema.Union([Schema.String, Schema.Number])

const WireTask = Schema.Struct({
  state: TaskState,
  owner: Schema.String,
  by: Schema.String,
  needs: Schema.Array(WireId),
  epoch: Schema.Number,
  claim: Schema.NullOr(Schema.Struct({ actor: Schema.String, until: Schema.String })),
  result: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
})

const WireMessage = Schema.Struct({
  id: WireId,
  channel: Schema.String,
  text: Schema.String,
  re: Schema.NullOr(WireId),
  labels: Labels,
  by: Schema.Struct({ actor: Schema.String }),
  createdAt: Schema.String,
  reactions: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  task: Schema.optionalKey(WireTask),
})
type WireMessage = typeof WireMessage.Type

const WireError = Schema.Struct({
  error: Schema.Struct({ code: Schema.String, message: Schema.String }),
})

const OneMessage = Schema.Struct({ message: WireMessage })
const OneTask = Schema.Struct({ task: WireMessage })
const Claimed = Schema.Struct({ task: WireMessage, claim: Schema.Struct({ epoch: Schema.Number }) })
const TaskPage = Schema.Struct({
  tasks: Schema.Array(Schema.Struct({ message: WireMessage })),
  cursor: Schema.NullOr(Schema.String),
})
const ThreadPage = Schema.Struct({
  threads: Schema.Array(Schema.Struct({ message: WireMessage, last: Schema.NullOr(WireMessage) })),
  older: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const WireThread = Schema.Struct({ message: WireMessage, replies: Schema.Array(WireMessage) })
/** A page of the feed. Each event has its own cursor too; the page's is where the next read starts. */
const EventPage = Schema.Struct({
  events: Schema.Array(Schema.Struct({
    type: Schema.String,
    createdAt: Schema.String,
    message: Schema.optionalKey(WireMessage),
  })),
  cursor: Schema.String,
})

/** The VB codes that mean "this task can't be claimed now", which a claim of the next one skips. */
const unclaimable = new Set(["task_claimed", "task_waiting", "task_blocked", "task_finished", "task_assigned", "not_a_task"])

const PAGE = 200

/** Bytes as unpadded base64url. */
const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

const make = Effect.fnUntraced(function*(config: BoardConfig) {
  const profile = config.from === undefined || config.from === "owner" ? undefined : config.from
  const base = config.url.replace(/\/+$/, "")
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest((request) =>
      request.pipe(
        HttpClientRequest.prependUrl(base),
        HttpClientRequest.bearerToken(config.token),
        // Every role shares one token; each but the owner writes as its own VB profile, so the
        // board shows "orchestrator" or "lead" as the author, and the owner as themselves.
        profile === undefined ? (r) => r : HttpClientRequest.setHeader("x-board-profile", profile),
        HttpClientRequest.acceptJson,
      )
    ),
  )

  /** One call to VB: the decoded body on 2xx, VB's own refusal as a BoardError otherwise. */
  const call = <S extends Schema.Top>(
    operation: string,
    schema: S,
    request: HttpClientRequest.HttpClientRequest,
  ): Effect.Effect<S["Type"], BoardError, S["DecodingServices"]> =>
    client.execute(request).pipe(
      Effect.mapError((cause) => new BoardError({ operation, reason: cause.message, cause })),
      Effect.flatMap((response: HttpClientResponse.HttpClientResponse) =>
        response.json.pipe(
          Effect.map((body) => ({ status: response.status, body })),
          // A body that isn't JSON still has a status, which is what tells a refusal from trouble.
          Effect.mapError((cause) =>
            new BoardError({
              operation,
              reason: response.status >= 400 ? `HTTP ${response.status}` : cause.message,
              status: response.status,
              cause,
            })
          ),
        )
      ),
      Effect.flatMap(({ status, body }) => {
        if (status >= 400) {
          return Schema.decodeUnknownEffect(WireError)(body).pipe(
            Effect.matchEffect({
              onFailure: () => Effect.fail(new BoardError({ operation, reason: `HTTP ${status}`, status })),
              onSuccess: ({ error }) =>
                Effect.fail(new BoardError({ operation, reason: error.message, code: error.code, status })),
            }),
          )
        }
        return Schema.decodeUnknownEffect(schema)(body).pipe(
          Effect.mapError((cause) =>
            new BoardError({ operation, reason: `unexpected answer from the board: ${cause.message}`, cause })
          ),
        )
      }),
    )

  const get = (path: string, params: ReadonlyArray<readonly [string, string]> = []) =>
    HttpClientRequest.get(path, { urlParams: params })
  /** Labels with the writer's \`ab.from\` unless they name one. */
  const signed = (labels: Labels = {}): Labels => (config.from === undefined ? labels : { [label.from]: config.from, ...labels })
  const post = (path: string, body: unknown) => HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(body))
  const at = (id: string) => encodeURIComponent(id)

  const toMessage = (m: WireMessage): Message =>
    new Message({
      id: MessageId.make(String(m.id)),
      channel: m.channel,
      re: m.re === null ? Option.none() : Option.some(MessageId.make(String(m.re))),
      author: m.by.actor,
      text: m.text,
      labels: m.labels,
      reactions: m.reactions ?? {},
      at: DateTime.makeUnsafe(m.createdAt),
    })

  const toTask = (operation: string, m: WireMessage): Effect.Effect<BoardTask, BoardError> => {
    const task = m.task
    if (task === undefined) {
      return Effect.fail(new BoardError({ operation, reason: `#${m.id} is not a task`, code: "not_a_task" }))
    }
    return Effect.succeed(
      new BoardTask({
        id: TaskId.make(String(m.id)),
        channel: m.channel,
        text: m.text,
        labels: m.labels,
        state: task.state,
        needs: task.needs.map((n) => TaskId.make(String(n))),
        result: Option.fromNullishOr(task.result ?? task.reason),
        author: task.by,
        createdAt: DateTime.makeUnsafe(m.createdAt),
        epoch: task.epoch,
        ...(task.claim ? { holder: task.claim.actor } : {}),
      }),
    )
  }

  /**
   * A claim's secret, derived from the caller's token, the task and a nonce made fresh for each
   * claim. The nonce is public (the claim's label on the root says it), so any process holding the
   * same token can write through the claim: a session settles what its runner claimed. Without the
   * token nobody can, and VB, patched, lets no other principal use it anyway. A fresh nonce keeps
   * two runners with one token from both landing a race: VB answers a repeat of a claim's own
   * token with that claim. 43 base64url characters, the shape Vercel's API takes.
   */
  const claimToken = (id: TaskId, nonce: string) =>
    Effect.promise(() =>
      crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${config.token}\n${id}\n${nonce}`))
    ).pipe(Effect.map((digest) => base64Url(new Uint8Array(digest))))

  /** `<epoch>.<nonce>` as a lease names a claim. */
  const parseLease = (lease: string) => {
    const [epoch = "", nonce = ""] = lease.split(".")
    return { epoch: Number(epoch), nonce }
  }

  /** The proof of the claim that holds a task now, from its label: fails when the task isn't claimed. */
  const proof = (operation: string, id: TaskId) =>
    task(id).pipe(
      Effect.flatMap((found) => {
        const lease = found.labels[label.claim]
        if (found.state !== "claimed" || lease === undefined || parseLease(lease).epoch !== found.epoch) {
          return Effect.fail(
            new BoardError({ operation, reason: `#${id} is ${found.state}, not claimed by an Agent Board runner`, code: "claim_not_held" }),
          )
        }
        const { epoch, nonce } = parseLease(lease)
        return claimToken(id, nonce).pipe(Effect.map((token) => ({ epoch, token })))
      }),
    )

  const task = (id: TaskId) =>
    call("task", WireThread, get(`/messages/${at(id)}`, [["limit", "1"]])).pipe(
      Effect.flatMap(({ message }) => toTask("task", message)),
    )

  const createTask = Effect.fn("Board.createTask")(function*(input: CreateTask) {
    const { task: root } = yield* call(
      "createTask",
      OneTask,
      post("/tasks", {
        channel: input.channel,
        text: input.text,
        labels: signed(input.labels),
        ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
      }),
    )
    return yield* toTask("createTask", root)
  })

  const makeTask = Effect.fn("Board.makeTask")(function*(root: MessageId) {
    const made = yield* Effect.result(call("makeTask", OneTask, post("/tasks", { re: root })))
    if (Result.isSuccess(made)) return yield* toTask("makeTask", made.success.task)
    // Already a task (a crash after the first try): read it as it is.
    return yield* task(TaskId.make(root)).pipe(Effect.mapError(() => made.failure))
  })

  const claim = Effect.fn("Board.claim")(function*(id: TaskId) {
    const nonce = base64Url(crypto.getRandomValues(new Uint8Array(12)))
    const token = yield* claimToken(id, nonce)
    const claimed = yield* call(
      "claim",
      Claimed,
      post(`/tasks/${at(id)}/claim`, { token, ...(config.lease ? { lease: config.lease } : {}) }),
    )
    const lease = `${claimed.claim.epoch}.${nonce}`
    yield* call("claim", Schema.Unknown, post(`/messages/${at(id)}/labels`, { set: { [label.claim]: lease } }))
    const found = yield* toTask("claim", claimed.task)
    return new BoardClaim({ task: new BoardTask({ ...found, labels: { ...found.labels, [label.claim]: lease } }), lease })
  })

  const listTasks = Effect.fn("Board.listTasks")(function*(channel: string, filter: TaskFilter = {}) {
    const found: Array<BoardTask> = []
    let after: string | null = null
    while (true) {
      const params: Array<readonly [string, string]> = [["channel", channel], ["limit", String(PAGE)]]
      if (filter.state) params.push(["state", filter.state])
      for (const [key, value] of Object.entries(filter.labels ?? {})) params.push(["label", `${key}=${value}`])
      if (after !== null) params.push(["after", after])
      const page: typeof TaskPage.Type = yield* call("listTasks", TaskPage, get("/tasks", params))
      for (const { message } of page.tasks) found.push(yield* toTask("listTasks", message))
      if (page.tasks.length < PAGE || page.cursor === null) return found
      after = page.cursor
    }
  })

  const claimNext = Effect.fn("Board.claimNext")(
    function*(channel: string, labels: Labels, wait: Duration.Duration) {
      const deadline = Date.now() + Duration.toMillis(wait)
      while (true) {
        for (const ready of yield* listTasks(channel, { state: "ready", labels })) {
          const won = yield* claim(ready.id).pipe(
            Effect.map(Option.some),
            Effect.catchIf((e) => e.code !== undefined && unclaimable.has(e.code), () => Effect.succeedNone),
          )
          if (Option.isSome(won)) return won
        }
        const left = deadline - Date.now()
        if (left <= 0) return Option.none<BoardClaim>()
        yield* Effect.sleep(Duration.millis(Math.min(left, 250)))
      }
    },
  )

  const renew = Effect.fn("Board.renew")(function*(held: BoardClaim) {
    const { epoch, nonce } = parseLease(held.lease)
    const token = yield* claimToken(held.task.id, nonce)
    yield* call("renew", OneTask, post(`/tasks/${at(held.task.id)}/renew`, {
      epoch,
      token,
      ...(config.lease ? { lease: config.lease } : {}),
    }))
  })

  const release = Effect.fn("Board.release")(function*(held: BoardClaim) {
    const { epoch, nonce } = parseLease(held.lease)
    const token = yield* claimToken(held.task.id, nonce)
    yield* call("release", OneTask, post(`/tasks/${at(held.task.id)}/release`, { epoch, token }))
  })

  const complete = Effect.fn("Board.complete")(function*(id: TaskId, result: string) {
    const held = yield* proof("complete", id)
    yield* call("complete", OneTask, post(`/tasks/${at(id)}/complete`, { ...held, result }))
  })

  const fail = Effect.fn("Board.fail")(function*(id: TaskId, reason: string) {
    const held = yield* proof("fail", id)
    yield* call("fail", OneTask, post(`/tasks/${at(id)}/fail`, { ...held, reason }))
  })

  const block = Effect.fn("Board.block")(function*(id: TaskId, reason = "blocked") {
    const found = yield* task(id)
    const held = found.state === "claimed" ? yield* proof("block", id) : {}
    yield* call("block", OneTask, post(`/tasks/${at(id)}/block`, { reason, ...held }))
    // Parked, not lapsed: the claim is over, so its label goes too. A runner tells a lease that
    // lapsed (label still there) from a task its session handed on (label gone) by this.
    if (found.state === "claimed") {
      yield* call("block", Schema.Unknown, post(`/messages/${at(id)}/labels`, { unset: [label.claim] }))
    }
  })

  const unblock = Effect.fn("Board.unblock")(function*(id: TaskId) {
    yield* call("unblock", OneTask, post(`/tasks/${at(id)}/unblock`, {}))
  })

  const setNeeds = Effect.fn("Board.setNeeds")(function*(id: TaskId, needs: ReadonlyArray<TaskId>) {
    yield* call("setNeeds", OneTask, post(`/tasks/${at(id)}/needs`, { needs }))
  })

  const reopen = Effect.fn("Board.reopen")(function*(id: TaskId) {
    yield* call("reopen", OneTask, post(`/tasks/${at(id)}/reopen`, {}))
  })

  const cancel = Effect.fn("Board.cancel")(function*(id: TaskId, reason = "canceled") {
    yield* call("cancel", OneTask, post(`/tasks/${at(id)}/cancel`, { reason }))
  })

  const postMessage = Effect.fn("Board.post")(function*(channel: string, text: string, labels?: Labels, id?: string) {
    const { message } = yield* call(
      "post",
      OneMessage,
      post("/messages", { channel, text, labels: signed(labels), ...(id ? { id } : {}) }),
    )
    return toMessage(message)
  })

  const reply = Effect.fn("Board.reply")(function*(thread: MessageId, text: string, labels?: Labels) {
    const { message } = yield* call("reply", OneMessage, post("/messages", { re: thread, text, labels: signed(labels) }))
    return toMessage(message)
  })

  const thread = Effect.fn("Board.thread")(function*(root: MessageId) {
    const first = yield* call("thread", WireThread, get(`/messages/${at(root)}`, [["limit", String(PAGE)]]))
    const replies = [...first.replies]
    // Without `after` the board answers the newest replies; walk forward from the root for all of them.
    if (first.replies.length >= PAGE) {
      replies.length = 0
      let after = String(first.message.id)
      while (true) {
        const page = yield* call("thread", WireThread, get(`/messages/${at(root)}`, [["after", after], ["limit", String(PAGE)]]))
        replies.push(...page.replies)
        const last = page.replies.at(-1)
        if (page.replies.length < PAGE || last === undefined) break
        after = String(last.id)
      }
    }
    return new BoardThread({ root: toMessage(first.message), replies: replies.map(toMessage) })
  })

  const setLabels = Effect.fn("Board.setLabels")(function*(message: MessageId, labels: Labels) {
    const { message: now } = yield* call("setLabels", WireThread, get(`/messages/${at(message)}`, [["limit", "1"]]))
    const unset = Object.keys(now.labels).filter((key) => !key.startsWith("board.") && !(key in labels))
    yield* call("setLabels", Schema.Unknown, post(`/messages/${at(message)}/labels`, {
      set: labels,
      ...(unset.length > 0 ? { unset } : {}),
    }))
  })

  const addLabels = Effect.fn("Board.addLabels")(function*(message: MessageId, labels: Labels) {
    yield* call("addLabels", Schema.Unknown, post(`/messages/${at(message)}/labels`, { set: labels }))
  })

  const removeLabels = Effect.fn("Board.removeLabels")(function*(message: MessageId, keys: ReadonlyArray<string>) {
    if (keys.length === 0) return
    yield* call("removeLabels", Schema.Unknown, post(`/messages/${at(message)}/labels`, { unset: keys }))
  })

  const createChannel = Effect.fn("Board.createChannel")(function*(path: string) {
    yield* call("createChannel", Schema.Unknown, post("/channels", { path }))
  })

  const react = Effect.fn("Board.react")(function*(message: MessageId, emoji: string) {
    yield* call("react", Schema.Unknown, post(`/messages/${at(message)}/reactions`, { emoji }))
  })

  const threads = Effect.fn("Board.threads")(function*(channel: string, labels: Labels = {}) {
    const found: Array<ThreadSummary> = []
    let before: string | null = null
    while (true) {
      const params: Array<readonly [string, string]> = [["channel", channel], ["limit", String(PAGE)]]
      for (const [key, value] of Object.entries(labels)) params.push(["label", `${key}=${value}`])
      if (before !== null) params.push(["before", before])
      const page: typeof ThreadPage.Type = yield* call("threads", ThreadPage, get("/threads", params))
      // Each page is newest last; older pages come before it.
      found.unshift(
        ...page.threads.map((t) =>
          new ThreadSummary({
            root: toMessage(t.message),
            last: t.last === null ? Option.none() : Option.some(toMessage(t.last)),
          })
        ),
      )
      const older = page.older ?? null
      if (older === null || page.threads.length === 0) return found
      before = older
    }
  })

  const events = Effect.fn("Board.events")(function*(after: Option.Option<string>, wait: Duration.Duration) {
    const params: Array<readonly [string, string]> = [["wait", String(Math.ceil(Duration.toSeconds(wait)))]]
    if (Option.isSome(after)) params.push(["after", after.value])
    const page = yield* call("events", EventPage, get("/events", params))
    // Events about no message (a grant, a channel) name no channel or task; the protocol has no use for them.
    const found = page.events.flatMap((e) => {
      const m = e.message
      if (m === undefined) return []
      const task = m.task !== undefined
        ? Option.some(TaskId.make(String(m.id)))
        : m.re !== null
        ? Option.some(TaskId.make(String(m.re)))
        : Option.none()
      const root = MessageId.make(String(m.re ?? m.id))
      return [new BoardEvent({ type: e.type, channel: m.channel, task, root, at: DateTime.makeUnsafe(e.createdAt) })]
    })
    return { events: found, cursor: page.cursor }
  })

  return Board.of({
    createTask,
    makeTask,
    task: (id) => task(id).pipe(Effect.withSpan("Board.task")),
    claim,
    claimNext,
    renew,
    release,
    complete,
    fail,
    block,
    unblock,
    setNeeds,
    reopen,
    cancel,
    post: postMessage,
    reply,
    setLabels,
    addLabels,
    removeLabels,
    createChannel,
    react,
    listTasks,
    threads,
    thread,
    events,
  })
})
