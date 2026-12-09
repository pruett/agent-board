/**
 * The single seam to Board (VB): the only board operations the verbs need, as one narrow service,
 * and its live layer over VB's HTTP routes. This is the only file that knows VB's wire format, and
 * the only one allowed to import `@vercel/board` (it needs nothing from it at run time: VB's own
 * client is Node-first, so the layer speaks HTTP through Effect's fetch client and stays
 * browser-safe).
 */
import { Context, DateTime, Duration, Effect, Layer, Option, Result, Schema, SchemaTransformation } from "effect"
import { FetchHttpClient, HttpClient, type HttpClientError, HttpClientRequest } from "effect/http"
import { HttpApi, HttpApiClient, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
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
  /**
   * Reply in a thread, with labels on the reply if given. With `id`, an idempotency key, as for
   * `post`: the same caller replying under it again gets the first reply back.
   */
  reply(thread: MessageId, text: string, labels?: Labels, id?: string): Effect.Effect<Message, BoardError>
  /** Replace a message's labels (the board's own, under `board.`, stay). */
  setLabels(message: MessageId, labels: Labels): Effect.Effect<void, BoardError>
  /** Set these labels on a message, keeping its others. */
  addLabels(message: MessageId, labels: Labels): Effect.Effect<void, BoardError>
  /** Remove these labels from a message, keeping its others. */
  removeLabels(message: MessageId, keys: ReadonlyArray<string>): Effect.Effect<void, BoardError>
  /** Make a channel before anything is posted to it; one that exists stays as it is. */
  createChannel(path: string): Effect.Effect<void, BoardError>
  /**
   * Who the caller's token signs in as: its actor without the profile (`token:user:<name>`, not
   * `token:user:<name>+lead`). For the top-level token every role shares, that is the owner.
   */
  principal(): Effect.Effect<string, BoardError>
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

/** VB's refusal of a call: the status it answered with, and its own code and message. */
const Refusal = Schema.TaggedStruct("Refusal", { status: Schema.Number, code: Schema.String, message: Schema.String })
type Refusal = typeof Refusal.Type

/** VB's error body at one status, read as a Refusal that keeps the status. */
const refusedAt = (status: number) =>
  WireError.pipe(
    Schema.decodeTo(
      Refusal,
      SchemaTransformation.transform({
        decode: ({ error }) => Refusal.make({ status, code: error.code, message: error.message }),
        encode: ({ code, message }) => ({ error: { code, message } }),
      }),
    ),
    HttpApiSchema.status(status),
  )

/** VB answers any refusal, at any 4xx or 5xx, with the same error body. */
const Refused = Array.from({ length: 200 }, (_, i) => refusedAt(400 + i))

/**
 * A body VB answers with: 200, or 201 when the call made something. Any other 2xx or 3xx that
 * reaches the client is read the same way, as the hand-written client before this one did.
 */
const ok = <S extends Schema.Top>(schema: S) => Array.from({ length: 200 }, (_, i) => schema.pipe(HttpApiSchema.status(200 + i)))

/** An answer the operations ignore: no body at all (a 204, say), or any JSON. */
const ignored = [...ok(Schema.Void), ...ok(Schema.Unknown)]

const Id = { id: Schema.String }
const Proof = { epoch: Schema.Number, token: Schema.String }

/** VB's routes the board operations call, each with its params, payload, answer and refusal. */
const VbApi = HttpApi.make("vb").add(
  HttpApiGroup.make("messages").add(
    HttpApiEndpoint.get("read", "/messages/:id", {
      params: Id,
      query: { limit: Schema.String, after: Schema.optionalKey(Schema.String) },
      success: ok(WireThread),
      error: Refused,
    }),
    HttpApiEndpoint.post("post", "/messages", {
      payload: Schema.Struct({ channel: Schema.String, text: Schema.String, labels: Labels, id: Schema.optionalKey(Schema.String) }),
      success: ok(OneMessage),
      error: Refused,
    }),
    HttpApiEndpoint.post("reply", "/messages", {
      payload: Schema.Struct({ re: Schema.String, text: Schema.String, labels: Labels, id: Schema.optionalKey(Schema.String) }),
      success: ok(OneMessage),
      error: Refused,
    }),
    HttpApiEndpoint.post("labels", "/messages/:id/labels", {
      params: Id,
      payload: Schema.Struct({ set: Schema.optionalKey(Labels), unset: Schema.optionalKey(Schema.Array(Schema.String)) }),
      success: ignored,
      error: Refused,
    }),
    HttpApiEndpoint.post("react", "/messages/:id/reactions", {
      params: Id,
      payload: Schema.Struct({ emoji: Schema.String }),
      success: ignored,
      error: Refused,
    }),
  ),
  HttpApiGroup.make("threads").add(
    HttpApiEndpoint.get("list", "/threads", {
      query: {
        channel: Schema.String,
        limit: Schema.String,
        label: Schema.optionalKey(Schema.Array(Schema.String)),
        before: Schema.optionalKey(Schema.String),
      },
      success: ok(ThreadPage),
      error: Refused,
    }),
  ),
  HttpApiGroup.make("tasks").add(
    HttpApiEndpoint.post("create", "/tasks", {
      payload: Schema.Struct({
        channel: Schema.String,
        text: Schema.String,
        labels: Labels,
        needs: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
      success: ok(OneTask),
      error: Refused,
    }),
    HttpApiEndpoint.post("make", "/tasks", { payload: Schema.Struct({ re: Schema.String }), success: ok(OneTask), error: Refused }),
    HttpApiEndpoint.get("list", "/tasks", {
      query: {
        channel: Schema.String,
        limit: Schema.String,
        state: Schema.optionalKey(Schema.String),
        label: Schema.optionalKey(Schema.Array(Schema.String)),
        after: Schema.optionalKey(Schema.String),
      },
      success: ok(TaskPage),
      error: Refused,
    }),
    HttpApiEndpoint.post("claim", "/tasks/:id/claim", {
      params: Id,
      payload: Schema.Struct({ token: Schema.String, lease: Schema.optionalKey(Schema.Number) }),
      success: ok(Claimed),
      error: Refused,
    }),
    HttpApiEndpoint.post("renew", "/tasks/:id/renew", {
      params: Id,
      payload: Schema.Struct({ ...Proof, lease: Schema.optionalKey(Schema.Number) }),
      success: ok(OneTask),
      error: Refused,
    }),
    HttpApiEndpoint.post("release", "/tasks/:id/release", { params: Id, payload: Schema.Struct(Proof), success: ok(OneTask), error: Refused }),
    HttpApiEndpoint.post("complete", "/tasks/:id/complete", {
      params: Id,
      payload: Schema.Struct({ ...Proof, result: Schema.String }),
      success: ok(OneTask),
      error: Refused,
    }),
    HttpApiEndpoint.post("fail", "/tasks/:id/fail", {
      params: Id,
      payload: Schema.Struct({ ...Proof, reason: Schema.String }),
      success: ok(OneTask),
      error: Refused,
    }),
    HttpApiEndpoint.post("block", "/tasks/:id/block", {
      params: Id,
      payload: Schema.Struct({ reason: Schema.String, epoch: Schema.optionalKey(Schema.Number), token: Schema.optionalKey(Schema.String) }),
      success: ok(OneTask),
      error: Refused,
    }),
    HttpApiEndpoint.post("unblock", "/tasks/:id/unblock", { params: Id, payload: Schema.Struct({}), success: ok(OneTask), error: Refused }),
    HttpApiEndpoint.post("needs", "/tasks/:id/needs", {
      params: Id,
      payload: Schema.Struct({ needs: Schema.Array(Schema.String) }),
      success: ok(OneTask),
      error: Refused,
    }),
    HttpApiEndpoint.post("reopen", "/tasks/:id/reopen", { params: Id, payload: Schema.Struct({}), success: ok(OneTask), error: Refused }),
    HttpApiEndpoint.post("cancel", "/tasks/:id/cancel", {
      params: Id,
      payload: Schema.Struct({ reason: Schema.String }),
      success: ok(OneTask),
      error: Refused,
    }),
  ),
  HttpApiGroup.make("me").add(
    HttpApiEndpoint.get("read", "/me", { success: ok(Schema.Struct({ principal: Schema.String })), error: Refused }),
  ),
  HttpApiGroup.make("channels").add(
    HttpApiEndpoint.post("create", "/channels", { payload: Schema.Struct({ path: Schema.String }), success: ignored, error: Refused }),
  ),
  HttpApiGroup.make("events").add(
    HttpApiEndpoint.get("read", "/events", {
      query: { wait: Schema.String, after: Schema.optionalKey(Schema.String) },
      success: ok(EventPage),
      error: Refused,
    }),
  ),
)

/** The VB codes that mean "this task can't be claimed now", which a claim of the next one skips. */
const unclaimable = new Set(["task_claimed", "task_waiting", "task_blocked", "task_finished", "task_assigned", "not_a_task"])

const PAGE = 200

/** Bytes as unpadded base64url. */
const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

const make = Effect.fnUntraced(function*(config: BoardConfig) {
  const profile = config.from === undefined || config.from === "owner" ? undefined : config.from
  const base = config.url.replace(/\/+$/, "")
  const vb = yield* HttpApiClient.make(VbApi, {
    transformClient: (client) =>
      client.pipe(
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
        // A body that isn't JSON fails here, as the response's own decode error, so it keeps the
        // status the answer came with. The body is cached, so the endpoint's decode reads it again.
        HttpClient.tap((response) => response.json),
      ),
  })

  /**
   * One call to VB: its answer, or VB's own refusal (or the trouble reaching it) as a BoardError.
   * `id` is the message the call's path names, when it names one.
   */
  const call = <A, R>(
    operation: string,
    effect: Effect.Effect<A, Refusal | HttpClientError.HttpClientError | Schema.SchemaError, R>,
    id?: string,
  ): Effect.Effect<A, BoardError, R> =>
    id === "." || id === ".."
      // A dot segment would be resolved away by URL normalization (HttpApiClient refuses to build
      // that path, as a defect), and no message has such an id: answer as VB does for a missing one.
      ? Effect.fail(new BoardError({ operation, reason: `no message #${id}`, code: "message_not_found", status: 404 }))
      : effect.pipe(Effect.mapError((cause) => {
        switch (cause._tag) {
          case "Refusal":
            return new BoardError({ operation, reason: cause.message, code: cause.code, status: cause.status })
          case "SchemaError":
            return new BoardError({ operation, reason: `unexpected answer from the board: ${cause.message}`, cause })
          case "HttpClientError": {
            // A refusal whose body isn't VB's still has a status, which is what tells it from trouble.
            const status = cause.response?.status
            if (status === undefined) return new BoardError({ operation, reason: cause.message, cause })
            return new BoardError({ operation, reason: status >= 400 ? `HTTP ${status}` : cause.message, status, cause })
          }
        }
      }))

  /** Labels with the writer's \`ab.from\` unless they name one. */
  const signed = (labels: Labels = {}): Labels => (config.from === undefined ? labels : { [label.from]: config.from, ...labels })
  /** Label filters as VB's query takes them, `key=value` each. */
  const labelQuery = (labels: Labels = {}) => {
    const pairs = Object.entries(labels).map(([key, value]) => `${key}=${value}`)
    return pairs.length > 0 ? { label: pairs } : {}
  }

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
    call("task", vb.messages.read({ params: { id }, query: { limit: "1" } }), id).pipe(
      Effect.flatMap(({ message }) => toTask("task", message)),
    )

  const createTask = Effect.fn("Board.createTask")(function*(input: CreateTask) {
    const { task: root } = yield* call(
      "createTask",
      vb.tasks.create({
        payload: {
          channel: input.channel,
          text: input.text,
          labels: signed(input.labels),
          ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
        },
      }),
    )
    return yield* toTask("createTask", root)
  })

  const makeTask = Effect.fn("Board.makeTask")(function*(root: MessageId) {
    const made = yield* Effect.result(call("makeTask", vb.tasks.make({ payload: { re: root } })))
    if (Result.isSuccess(made)) return yield* toTask("makeTask", made.success.task)
    // Already a task (a crash after the first try): read it as it is.
    return yield* task(TaskId.make(root)).pipe(Effect.mapError(() => made.failure))
  })

  const claim = Effect.fn("Board.claim")(function*(id: TaskId) {
    const nonce = base64Url(crypto.getRandomValues(new Uint8Array(12)))
    const token = yield* claimToken(id, nonce)
    const claimed = yield* call(
      "claim",
      vb.tasks.claim({ params: { id }, payload: { token, ...(config.lease ? { lease: config.lease } : {}) } }),
      id,
    )
    const lease = `${claimed.claim.epoch}.${nonce}`
    yield* call("claim", vb.messages.labels({ params: { id }, payload: { set: { [label.claim]: lease } } }), id)
    const found = yield* toTask("claim", claimed.task)
    return new BoardClaim({ task: new BoardTask({ ...found, labels: { ...found.labels, [label.claim]: lease } }), lease })
  })

  const listTasks = Effect.fn("Board.listTasks")(function*(channel: string, filter: TaskFilter = {}) {
    const found: Array<BoardTask> = []
    let after: string | null = null
    while (true) {
      const page: typeof TaskPage.Type = yield* call(
        "listTasks",
        vb.tasks.list({
          query: {
            channel,
            limit: String(PAGE),
            ...(filter.state ? { state: filter.state } : {}),
            ...labelQuery(filter.labels),
            ...(after !== null ? { after } : {}),
          },
        }),
      )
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
    yield* call("renew", vb.tasks.renew({
      params: { id: held.task.id },
      payload: { epoch, token, ...(config.lease ? { lease: config.lease } : {}) },
    }), held.task.id)
  })

  const release = Effect.fn("Board.release")(function*(held: BoardClaim) {
    const { epoch, nonce } = parseLease(held.lease)
    const token = yield* claimToken(held.task.id, nonce)
    yield* call("release", vb.tasks.release({ params: { id: held.task.id }, payload: { epoch, token } }), held.task.id)
  })

  const complete = Effect.fn("Board.complete")(function*(id: TaskId, result: string) {
    const held = yield* proof("complete", id)
    yield* call("complete", vb.tasks.complete({ params: { id }, payload: { ...held, result } }), id)
  })

  const fail = Effect.fn("Board.fail")(function*(id: TaskId, reason: string) {
    const held = yield* proof("fail", id)
    yield* call("fail", vb.tasks.fail({ params: { id }, payload: { ...held, reason } }), id)
  })

  const block = Effect.fn("Board.block")(function*(id: TaskId, reason = "blocked") {
    const found = yield* task(id)
    const held = found.state === "claimed" ? yield* proof("block", id) : {}
    yield* call("block", vb.tasks.block({ params: { id }, payload: { reason, ...held } }), id)
    // Parked, not lapsed: the claim is over, so its label goes too. A runner tells a lease that
    // lapsed (label still there) from a task its session handed on (label gone) by this.
    if (found.state === "claimed") {
      yield* call("block", vb.messages.labels({ params: { id }, payload: { unset: [label.claim] } }), id)
    }
  })

  const unblock = Effect.fn("Board.unblock")(function*(id: TaskId) {
    yield* call("unblock", vb.tasks.unblock({ params: { id }, payload: {} }), id)
  })

  const setNeeds = Effect.fn("Board.setNeeds")(function*(id: TaskId, needs: ReadonlyArray<TaskId>) {
    yield* call("setNeeds", vb.tasks.needs({ params: { id }, payload: { needs } }), id)
  })

  const reopen = Effect.fn("Board.reopen")(function*(id: TaskId) {
    yield* call("reopen", vb.tasks.reopen({ params: { id }, payload: {} }), id)
  })

  const cancel = Effect.fn("Board.cancel")(function*(id: TaskId, reason = "canceled") {
    yield* call("cancel", vb.tasks.cancel({ params: { id }, payload: { reason } }), id)
  })

  const postMessage = Effect.fn("Board.post")(function*(channel: string, text: string, labels?: Labels, id?: string) {
    const { message } = yield* call(
      "post",
      vb.messages.post({ payload: { channel, text, labels: signed(labels), ...(id ? { id } : {}) } }),
    )
    return toMessage(message)
  })

  const reply = Effect.fn("Board.reply")(function*(thread: MessageId, text: string, labels?: Labels, id?: string) {
    const { message } = yield* call("reply", vb.messages.reply({ payload: { re: thread, text, labels: signed(labels), ...(id ? { id } : {}) } }))
    return toMessage(message)
  })

  const thread = Effect.fn("Board.thread")(function*(root: MessageId) {
    const first = yield* call("thread", vb.messages.read({ params: { id: root }, query: { limit: String(PAGE) } }), root)
    const replies = [...first.replies]
    // Without `after` the board answers the newest replies; walk forward from the root for all of them.
    if (first.replies.length >= PAGE) {
      replies.length = 0
      let after = String(first.message.id)
      while (true) {
        const page = yield* call(
          "thread",
          vb.messages.read({ params: { id: root }, query: { after, limit: String(PAGE) } }),
          root,
        )
        replies.push(...page.replies)
        const last = page.replies.at(-1)
        if (page.replies.length < PAGE || last === undefined) break
        after = String(last.id)
      }
    }
    return new BoardThread({ root: toMessage(first.message), replies: replies.map(toMessage) })
  })

  const setLabels = Effect.fn("Board.setLabels")(function*(message: MessageId, labels: Labels) {
    const { message: now } = yield* call("setLabels", vb.messages.read({ params: { id: message }, query: { limit: "1" } }), message)
    const unset = Object.keys(now.labels).filter((key) => !key.startsWith("board.") && !(key in labels))
    yield* call("setLabels", vb.messages.labels({
      params: { id: message },
      payload: { set: labels, ...(unset.length > 0 ? { unset } : {}) },
    }), message)
  })

  const addLabels = Effect.fn("Board.addLabels")(function*(message: MessageId, labels: Labels) {
    yield* call("addLabels", vb.messages.labels({ params: { id: message }, payload: { set: labels } }), message)
  })

  const removeLabels = Effect.fn("Board.removeLabels")(function*(message: MessageId, keys: ReadonlyArray<string>) {
    if (keys.length === 0) return
    yield* call("removeLabels", vb.messages.labels({ params: { id: message }, payload: { unset: keys } }), message)
  })

  const createChannel = Effect.fn("Board.createChannel")(function*(path: string) {
    yield* call("createChannel", vb.channels.create({ payload: { path } }))
  })

  const principal = Effect.fn("Board.principal")(function*() {
    return (yield* call("principal", vb.me.read())).principal
  })

  const react = Effect.fn("Board.react")(function*(message: MessageId, emoji: string) {
    yield* call("react", vb.messages.react({ params: { id: message }, payload: { emoji } }), message)
  })

  const threads = Effect.fn("Board.threads")(function*(channel: string, labels: Labels = {}) {
    const found: Array<ThreadSummary> = []
    let before: string | null = null
    while (true) {
      const page: typeof ThreadPage.Type = yield* call(
        "threads",
        vb.threads.list({
          query: { channel, limit: String(PAGE), ...labelQuery(labels), ...(before !== null ? { before } : {}) },
        }),
      )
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
    const page = yield* call(
      "events",
      vb.events.read({
        query: {
          wait: String(Math.ceil(Duration.toSeconds(wait))),
          ...(Option.isSome(after) ? { after: after.value } : {}),
        },
      }),
    )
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
    principal,
    react,
    listTasks,
    threads,
    thread,
    events,
  })
})
