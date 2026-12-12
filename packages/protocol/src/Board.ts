/** Single Effect HttpClient seam over Vercel Board's REST routes. Browser-safe. */
import { Context, Effect, Layer, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { BoardError } from "./errors.ts"
import { Labels, label, MessageId, TaskId, TaskState } from "./model.ts"

export interface BoardTask {
  readonly id: TaskId
  readonly channel: string
  readonly text: string
  readonly labels: Labels
  readonly state: TaskState
  readonly needs: ReadonlyArray<TaskId>
  readonly result?: string | undefined
  readonly author: string
  readonly createdAt: string
  readonly epoch: number
  readonly holder?: string | undefined
}

export interface BoardMessage {
  readonly id: MessageId
  readonly channel: string
  readonly re?: MessageId | undefined
  readonly author: string
  readonly text: string
  readonly labels: Labels
  readonly reactions: Readonly<Record<string, ReadonlyArray<string>>>
  readonly at: string
}

export interface BoardThread {
  readonly root: BoardMessage
  readonly replies: ReadonlyArray<BoardMessage>
}

export interface ThreadSummary {
  readonly root: BoardMessage
  readonly last?: BoardMessage | undefined
}

export interface BoardClaim {
  readonly task: BoardTask
  readonly lease: string
}

export interface CreateTaskInput {
  readonly channel: string
  readonly text: string
  readonly labels: Labels
  readonly needs?: ReadonlyArray<TaskId> | undefined
  readonly id?: string | undefined
}

export interface BatchTaskInput {
  readonly key?: string | undefined
  readonly text: string
  readonly labels: Labels
  readonly needs?: ReadonlyArray<TaskId | { readonly key: string }> | undefined
}

export interface TaskFilter {
  readonly state?: TaskState | "open" | "all" | undefined
  readonly labels?: Labels | undefined
}

export interface BoardConfig {
  readonly url: string
  readonly token: string
  readonly from?: string | undefined
  readonly lease?: number | undefined
}

export class Board extends Context.Service<Board, {
  readonly createTask: (input: CreateTaskInput) => Effect.Effect<BoardTask, BoardError>
  readonly createTasks: (channel: string, tasks: ReadonlyArray<BatchTaskInput>, id?: string) => Effect.Effect<ReadonlyArray<BoardTask>, BoardError>
  readonly makeTask: (root: MessageId) => Effect.Effect<BoardTask, BoardError>
  readonly task: (id: TaskId) => Effect.Effect<BoardTask, BoardError>
  readonly claim: (id: TaskId) => Effect.Effect<BoardClaim, BoardError>
  readonly renew: (id: TaskId, lease: string) => Effect.Effect<void, BoardError>
  readonly release: (id: TaskId, lease: string) => Effect.Effect<void, BoardError>
  readonly complete: (id: TaskId, result: string) => Effect.Effect<void, BoardError>
  readonly fail: (id: TaskId, reason: string) => Effect.Effect<void, BoardError>
  readonly block: (id: TaskId, reason?: string) => Effect.Effect<void, BoardError>
  readonly unblock: (id: TaskId) => Effect.Effect<void, BoardError>
  readonly reopen: (id: TaskId) => Effect.Effect<void, BoardError>
  readonly cancel: (id: TaskId, reason?: string) => Effect.Effect<void, BoardError>
  readonly post: (channel: string, text: string, labels?: Labels, id?: string) => Effect.Effect<BoardMessage, BoardError>
  readonly reply: (
    thread: MessageId,
    text: string,
    opts?: { readonly labels?: Labels; readonly id?: string; readonly after?: string },
  ) => Effect.Effect<BoardMessage, BoardError>
  readonly label: (
    id: MessageId,
    change: { readonly set?: Labels; readonly unset?: ReadonlyArray<string>; readonly if?: Readonly<Record<string, string | null>> },
  ) => Effect.Effect<void, BoardError>
  readonly createChannel: (path: string) => Effect.Effect<void, BoardError>
  readonly principal: () => Effect.Effect<string, BoardError>
  readonly react: (id: MessageId, emoji: string) => Effect.Effect<void, BoardError>
  readonly listTasks: (channel: string, filter?: TaskFilter) => Effect.Effect<ReadonlyArray<BoardTask>, BoardError>
  readonly threads: (channel: string, labels?: Labels) => Effect.Effect<ReadonlyArray<ThreadSummary>, BoardError>
  readonly thread: (root: MessageId) => Effect.Effect<BoardThread, BoardError>
}>()("@agent-board/protocol/Board") {
  static readonly layerFromClient = (config: BoardConfig): Layer.Layer<Board, never, HttpClient.HttpClient> =>
    Layer.effect(Board, makeBoard(config))

  static readonly layer = (config: BoardConfig): Layer.Layer<Board> =>
    Board.layerFromClient(config).pipe(Layer.provide(FetchHttpClient.layer))
}

// Vercel Board emits decimal numbers on local() and `msg_…` strings on Vercel's hosted board.
const WireId = Schema.Union([Schema.String, Schema.Number])

const WireTask = Schema.Struct({
  state: TaskState,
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
interface WireMessage extends Schema.Schema.Type<typeof WireMessage> {}

const WireError = Schema.Struct({ error: Schema.Struct({ code: Schema.String, message: Schema.String }) })
const OneMessage = Schema.Struct({ message: WireMessage })
const OneTask = Schema.Struct({ task: WireMessage })
const BatchTasks = Schema.Struct({ tasks: Schema.Array(WireMessage) })
const Claimed = Schema.Struct({ task: WireMessage, claim: Schema.Struct({ epoch: Schema.Number }) })
const TaskPage = Schema.Struct({ tasks: Schema.Array(Schema.Struct({ message: WireMessage })), cursor: Schema.NullOr(Schema.String) })
const ThreadPage = Schema.Struct({
  threads: Schema.Array(Schema.Struct({ message: WireMessage, last: Schema.NullOr(WireMessage) })),
  older: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const WireThread = Schema.Struct({ message: WireMessage, replies: Schema.Array(WireMessage) })
const MeResponse = Schema.Struct({ principal: Schema.String })

const PAGE = 200

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

const toMessage = (m: WireMessage): BoardMessage => ({
  id: MessageId.make(String(m.id)),
  channel: m.channel,
  ...(m.re === null ? {} : { re: MessageId.make(String(m.re)) }),
  author: m.by.actor,
  text: m.text,
  labels: m.labels,
  reactions: m.reactions ?? {},
  at: m.createdAt,
})

const toBoardTask = Effect.fnUntraced(function*(operation: string, m: WireMessage): Effect.fn.Return<BoardTask, BoardError> {
  if (!m.task) return yield* new BoardError({ operation, reason: `#${m.id} is not a task`, code: "not_a_task" })
  const result = m.task.result ?? m.task.reason ?? undefined
  return {
    id: TaskId.make(String(m.id)),
    channel: m.channel,
    text: m.text,
    labels: m.labels,
    state: m.task.state,
    needs: m.task.needs.map((n) => TaskId.make(String(n))),
    ...(result === undefined ? {} : { result }),
    author: m.task.by,
    createdAt: m.createdAt,
    epoch: m.task.epoch,
    ...(m.task.claim ? { holder: m.task.claim.actor } : {}),
  }
})

const makeBoard = Effect.fnUntraced(function*(config: BoardConfig) {
  const base = config.url.replace(/\/+$/, "")
  const profile = config.from && config.from !== "owner" ? config.from : undefined
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest((request) =>
      request.pipe(
        HttpClientRequest.prependUrl(base),
        HttpClientRequest.bearerToken(config.token),
        profile ? HttpClientRequest.setHeader("x-board-profile", profile) : (r) => r,
        HttpClientRequest.acceptJson,
      ),
    ),
  )

  const signed = (labels: Labels = {}): Labels => (config.from ? { [label.from]: config.from, ...labels } : labels)

  const send = Effect.fnUntraced(function*<A>(
    operation: string,
    request: HttpClientRequest.HttpClientRequest,
    schema?: Schema.Codec<A>,
  ): Effect.fn.Return<A, BoardError> {
    const response = yield* client.execute(request).pipe(
      Effect.mapError((cause) => new BoardError({ operation, reason: cause.message, cause })),
    )
    if (response.status >= 400) {
      const raw = yield* response.json.pipe(Effect.catch(() => Effect.succeed(undefined)))
      const parsed = Schema.decodeUnknownOption(WireError)(raw)
      if (parsed._tag === "Some") {
        return yield* new BoardError({
          operation,
          reason: parsed.value.error.message,
          code: parsed.value.error.code,
          status: response.status,
        })
      }
      return yield* new BoardError({ operation, reason: `HTTP ${response.status}`, status: response.status })
    }
    if (!schema) return undefined as A
    const body = yield* response.json.pipe(
      Effect.mapError((cause) => new BoardError({ operation, reason: cause.message, cause })),
    )
    return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.mapError((cause) => new BoardError({ operation, reason: `unexpected board response: ${cause.message}`, cause })),
    )
  })

  const postJson = <A>(operation: string, path: string, body: unknown, schema?: Schema.Codec<A>) =>
    HttpClientRequest.post(path).pipe(
      HttpClientRequest.bodyJson(body),
      Effect.mapError((cause) => new BoardError({ operation, reason: String(cause), cause })),
      Effect.flatMap((req) => send(operation, req, schema)),
    )

  const getJson = <A>(operation: string, path: string, schema: Schema.Codec<A>, query?: URLSearchParams) => {
    const qs = query?.toString()
    return send(operation, HttpClientRequest.get(qs ? `${path}?${qs}` : path), schema)
  }

  const safeSegmentPath = Effect.fnUntraced(function*(operation: string, prefix: string, id: string, suffix = "") {
    if (id === "." || id === "..") {
      return yield* new BoardError({ operation, reason: `no message #${id}`, code: "message_not_found", status: 404 })
    }
    return `${prefix}/${encodeURIComponent(id)}${suffix}`
  })

  // Vercel Board requires a 43-char base64url claim token; deriving it from (token, id, nonce) lets any process with the same board token settle the claim.
  const claimToken = (id: TaskId, nonce: string) =>
    Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${config.token}\n${id}\n${nonce}`))).pipe(
      Effect.map((digest) => base64Url(new Uint8Array(digest))),
    )

  const parseLease = (lease: string) => {
    const [epoch = "", nonce = ""] = lease.split(".")
    return { epoch: Number(epoch), nonce }
  }

  const task = Effect.fn("Board.task")(function*(id: TaskId) {
    const path = yield* safeSegmentPath("task", "/messages", id)
    const { message } = yield* getJson("task", path, OneMessage, new URLSearchParams({ limit: "1" }))
    return yield* toBoardTask("task", message)
  })

  const claimProof = Effect.fnUntraced(function*(operation: string, id: TaskId) {
    const found = yield* task(id)
    const lease = found.labels[label.claim]
    if (found.state !== "claimed" || !lease || parseLease(lease).epoch !== found.epoch) {
      return yield* new BoardError({ operation, reason: `#${id} is ${found.state}, not claimed`, code: "claim_not_held" })
    }
    const { epoch, nonce } = parseLease(lease)
    return { epoch, token: yield* claimToken(id, nonce) }
  })

  return Board.of({
    createTask: Effect.fn("Board.createTask")(function*(input) {
      const { task: root } = yield* postJson(
        "createTask",
        "/tasks",
        {
          channel: input.channel,
          text: input.text,
          labels: signed(input.labels),
          ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
          ...(input.id ? { id: input.id } : {}),
        },
        OneTask,
      )
      return yield* toBoardTask("createTask", root)
    }),

    createTasks: Effect.fn("Board.createTasks")(function*(channel, tasks, id) {
      const { tasks: made } = yield* postJson(
        "createTasks",
        "/tasks/batch",
        {
          channel,
          tasks: tasks.map((t) => ({
            ...(t.key ? { key: t.key } : {}),
            text: t.text,
            labels: signed(t.labels),
            ...(t.needs && t.needs.length > 0 ? { needs: t.needs } : {}),
          })),
          ...(id ? { id } : {}),
        },
        BatchTasks,
      )
      return yield* Effect.forEach(made, (m) => toBoardTask("createTasks", m))
    }),

    makeTask: Effect.fn("Board.makeTask")(function*(root) {
      const { task: m } = yield* postJson("makeTask", "/tasks", { re: root }, OneTask)
      return yield* toBoardTask("makeTask", m)
    }),

    task,

    claim: Effect.fn("Board.claim")(function*(id) {
      const nonce = crypto.randomUUID().replace(/-/g, "")
      const token = yield* claimToken(id, nonce)
      const path = yield* safeSegmentPath("claim", "/tasks", id, "/claim")
      const { task: root, claim } = yield* postJson("claim", path, { token, ...(config.lease ? { lease: config.lease } : {}) }, Claimed)
      const lease = `${claim.epoch}.${nonce}`
      yield* postJson("label", yield* safeSegmentPath("label", "/messages", id, "/labels"), { set: { [label.claim]: lease } })
      return { task: yield* toBoardTask("claim", root), lease }
    }),

    renew: Effect.fn("Board.renew")(function*(id, lease) {
      const { epoch, nonce } = parseLease(lease)
      const token = yield* claimToken(id, nonce)
      yield* postJson("renew", yield* safeSegmentPath("renew", "/tasks", id, "/renew"), {
        epoch,
        token,
        ...(config.lease ? { lease: config.lease } : {}),
      })
    }),

    release: Effect.fn("Board.release")(function*(id, lease) {
      const { epoch, nonce } = parseLease(lease)
      const token = yield* claimToken(id, nonce)
      yield* postJson("release", yield* safeSegmentPath("release", "/tasks", id, "/release"), { epoch, token })
    }),

    complete: Effect.fn("Board.complete")(function*(id, result) {
      const proof = yield* claimProof("complete", id)
      yield* postJson("complete", yield* safeSegmentPath("complete", "/tasks", id, "/complete"), { ...proof, result })
    }),

    fail: Effect.fn("Board.fail")(function*(id, reason) {
      const proof = yield* claimProof("fail", id)
      yield* postJson("fail", yield* safeSegmentPath("fail", "/tasks", id, "/fail"), { ...proof, reason })
    }),

    block: Effect.fn("Board.block")(function*(id, reason) {
      const proof = yield* claimProof("block", id).pipe(Effect.catchIf((e) => e.code === "claim_not_held", () => Effect.succeed(undefined)))
      yield* postJson("block", yield* safeSegmentPath("block", "/tasks", id, "/block"), { reason: reason ?? "", ...(proof ?? {}) })
    }),

    unblock: Effect.fn("Board.unblock")(function*(id) {
      yield* postJson("unblock", yield* safeSegmentPath("unblock", "/tasks", id, "/unblock"), {})
    }),

    reopen: Effect.fn("Board.reopen")(function*(id) {
      yield* postJson("reopen", yield* safeSegmentPath("reopen", "/tasks", id, "/reopen"), {})
    }),

    cancel: Effect.fn("Board.cancel")(function*(id, reason) {
      yield* postJson("cancel", yield* safeSegmentPath("cancel", "/tasks", id, "/cancel"), { reason: reason ?? "" })
    }),

    post: Effect.fn("Board.post")(function*(channel, text, labels, id) {
      const { message } = yield* postJson(
        "post",
        "/messages",
        { channel, text, labels: signed(labels), ...(id ? { id } : {}) },
        OneMessage,
      )
      return toMessage(message)
    }),

    reply: Effect.fn("Board.reply")(function*(thread, text, opts) {
      const { message } = yield* postJson(
        "reply",
        "/messages",
        { re: thread, text, labels: signed(opts?.labels), ...(opts?.id ? { id: opts.id } : {}), ...(opts?.after ? { after: opts.after } : {}) },
        OneMessage,
      )
      return toMessage(message)
    }),

    label: Effect.fn("Board.label")(function*(id, change) {
      yield* postJson("label", yield* safeSegmentPath("label", "/messages", id, "/labels"), change)
    }),

    createChannel: Effect.fn("Board.createChannel")(function*(path) {
      yield* postJson("createChannel", "/channels", { path })
    }),

    principal: Effect.fn("Board.principal")(function*() {
      return (yield* getJson("principal", "/me", MeResponse)).principal
    }),

    react: Effect.fn("Board.react")(function*(id, emoji) {
      yield* postJson("react", yield* safeSegmentPath("react", "/messages", id, "/reactions"), { emoji })
    }),

    listTasks: Effect.fn("Board.listTasks")(function*(channel, filter) {
      const out: Array<BoardTask> = []
      let after: string | undefined
      for (;;) {
        const q = new URLSearchParams({ channel, limit: String(PAGE) })
        if (filter?.state) q.set("state", filter.state)
        if (after) q.set("after", after)
        for (const [k, v] of Object.entries(filter?.labels ?? {})) q.append("label", `${k}=${v}`)
        const page = yield* getJson("listTasks", "/tasks", TaskPage, q)
        for (const { message } of page.tasks) out.push(yield* toBoardTask("listTasks", message))
        if (!page.cursor || page.tasks.length < PAGE) return out
        after = page.cursor
      }
    }),

    threads: Effect.fn("Board.threads")(function*(channel, labels) {
      const out: Array<ThreadSummary> = []
      let before: string | undefined
      for (;;) {
        const q = new URLSearchParams({ channel, limit: String(PAGE) })
        if (before) q.set("before", before)
        for (const [k, v] of Object.entries(labels ?? {})) q.append("label", `${k}=${v}`)
        const page = yield* getJson("threads", "/threads", ThreadPage, q)
        for (const t of page.threads) out.push({ root: toMessage(t.message), ...(t.last ? { last: toMessage(t.last) } : {}) })
        if (!page.older || page.threads.length < PAGE) return out
        before = page.older
      }
    }),

    thread: Effect.fn("Board.thread")(function*(root) {
      const path = yield* safeSegmentPath("thread", "/messages", root)
      const first = yield* getJson("thread", path, WireThread, new URLSearchParams({ limit: String(PAGE) }))
      const replies = first.replies.map(toMessage)
      let batch = first.replies
      while (batch.length === PAGE) {
        const next = yield* getJson(
          "thread",
          path,
          WireThread,
          new URLSearchParams({ limit: String(PAGE), after: String(batch[batch.length - 1]!.id) }),
        )
        batch = next.replies
        for (const r of batch) replies.push(toMessage(r))
      }
      return { root: toMessage(first.message), replies }
    }),
  })
})
