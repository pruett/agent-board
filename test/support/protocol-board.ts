/**
 * A real VB 0.74.1 board in this process, kept in memory (`local({ memory: true })`), with the one token every role shares, and the protocol's
 * layers for any caller on it (each write signed with the caller's role as `ab.from`). Calls go
 * through the board's own `fetch`, so every request is authenticated and answered by VB itself.
 */
import { Duration, Effect, Layer, Option, Redacted } from "effect"
import { FetchHttpClient } from "effect/http"
import { board } from "@vercel/board"
import { local } from "@vercel/board/backend-local"
import { makeTokenAuthFrom } from "@board/auth-token"
import {
  Board,
  Caller,
  ClaimsLive,
  EntriesLive,
  TakeIn,
  TakeInLive,
  type MessageId,
  ReadLive,
  type Role,
  Talk,
  TalkLive,
  TaskId,
  TaskRef,
} from "@agent-board/protocol"

const URL = "http://127.0.0.1:8799/api/board"
const PERSON = "person-token-".repeat(4)

/** The board's token, shared by every role. */
export const TOKEN = PERSON

export interface TestBoard {
  /** Every protocol service as this role, on this project and current task. */
  readonly as: (role: Role, opts?: { readonly task?: TaskId; readonly project?: string; readonly machine?: string }) => Layer.Layer<
    Board | Caller | import("@agent-board/protocol").Talk | import("@agent-board/protocol").Read | import("@agent-board/protocol").Entries | import("@agent-board/protocol").Claims
  >
  /** The raw Board for a role's token, without the verbs. */
  readonly boardAs: (role: Role) => Layer.Layer<Board>
  /** The raw Board as the web app (or Rex) writes for the owner: the owner's principal itself, no profile and no \`ab.from\`. */
  readonly web: Layer.Layer<Board>
  /**
   * The owner starts a thread in main and the orchestrator's take-in watch takes it in, as its runner
   * would: the thread itself becomes the orchestrator's task.
   */
  readonly request: (text: string) => Promise<TaskRef & { readonly thread: MessageId }>
  /** Run the orchestrator's take-in watch on one thread of main, as its runner would on the feed. */
  readonly takeIn: (thread: MessageId) => Promise<void>
  readonly run: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A>
  /** The board's URL, and an HttpClient that reaches it (for a client with its own token, like the gateway). */
  readonly url: string
  readonly httpClient: Layer.Layer<import("effect/http").HttpClient.HttpClient>
  readonly close: () => void
}

/** A fresh board. `fetch`, when given, sits between the protocol and the board (to inject faults). */
export async function startBoard(
  _projects: ReadonlyArray<string> = [],
  opts: {
    readonly fetch?: (request: Request, board: (request: Request) => Promise<Response>) => Promise<Response>
    /** `BOARD_TOKENS`: the agent tokens' JSON, as config.toml's `[board] tokens` holds it. */
    readonly env?: { readonly BOARD_TOKENS?: string }
  } = {},
): Promise<TestBoard> {
  const agents = opts.env?.BOARD_TOKENS
  const authenticate = Effect.runSync(makeTokenAuthFrom({
    token: Redacted.make(PERSON),
    ownerId: "token:user:person",
    ownerHandle: "person",
    ...(agents === undefined ? {} : { agents: Redacted.make(agents) }),
  }))
  const backend = local({ memory: true })
  const team = board({ url: URL, backend, authenticate })
  const fetchLayer = FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, ((input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const direct = (r: Request) => Promise.resolve(team.fetch(r))
      return opts.fetch ? opts.fetch(request, direct) : direct(request)
    }) as typeof fetch)),
  )
  const boardAs = (role: Role) => Board.layer({ url: URL, token: PERSON, from: role }).pipe(Layer.provide(fetchLayer))
  const web = Board.layer({ url: URL, token: PERSON }).pipe(Layer.provide(fetchLayer))
  const as: TestBoard["as"] = (role, opts = {}) =>
    Layer.mergeAll(TalkLive, ReadLive, EntriesLive, ClaimsLive({ wait: Duration.millis(300), poll: Duration.millis(50) })).pipe(
      Layer.provideMerge(Layer.merge(
        boardAs(role),
        Caller.layer({
          role,
          machine: opts.machine ?? "mac-1",
          project: Option.fromNullishOr(opts.project),
          task: Option.fromNullishOr(opts.task),
        }),
      )),
    )
  const runAs = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect)
  const takeIn = (thread: MessageId) =>
    runAs(TakeIn.use((i) => i.thread(thread)).pipe(Effect.provide(TakeInLive.pipe(Layer.provide(boardAs("orchestrator"))))))
  const request = async (text: string) => {
    const posted = await runAs(Talk.use((t) => t.request(text)).pipe(Effect.provide(as("owner"))))
    await takeIn(posted.id)
    return Object.assign(new TaskRef({ id: TaskId.make(posted.id), channel: "main" }), { thread: posted.id })
  }
  return {
    as,
    boardAs,
    web,
    request,
    takeIn,
    run: (effect) => Effect.runPromise(effect),
    url: URL,
    httpClient: fetchLayer,
    close: () => {
      void backend.close()
    },
  }
}
