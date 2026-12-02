/**
 * A real VB 0.57.0 board in this process, with one token per role whose grants come from
 * `permissions` in chain.ts, and the protocol's layers for any caller on it. Calls go through the
 * board's own `fetch`, so every request is authenticated, scoped and answered by VB itself.
 */
import { ConfigProvider, Duration, Effect, Layer, Option } from "effect"
import { FetchHttpClient } from "effect/http"
import { board } from "@vercel/board"
import { a2, a2SqliteStore, memoryBlob, sqlTables } from "@board/internals"
import { nodeSqlDriver } from "@board/sql-node"
import { boardDb, registerDriver } from "@board/sql"
import { makeTokenAuth, sha256Hex } from "@board/auth-token"
import {
  Board,
  Caller,
  ClaimsLive,
  EntriesLive,
  Intake,
  IntakeLive,
  type MessageId,
  permissions,
  ReadLive,
  type Role,
  roles,
  Talk,
  TalkLive,
  TaskId,
  TaskRef,
} from "@agent-board/protocol"

const URL = "http://127.0.0.1:8799/api/board"
const PERSON = "person-token-".repeat(4)

/** A token per role: 52+ characters, unique. */
export const tokenOf = (role: Role) => `${role}-token-`.repeat(5)

export interface TestBoard {
  /** Every protocol service as this role, on this project and current task. */
  readonly as: (role: Role, opts?: { readonly task?: TaskId; readonly project?: string; readonly machine?: string }) => Layer.Layer<
    Board | Caller | import("@agent-board/protocol").Talk | import("@agent-board/protocol").Read | import("@agent-board/protocol").Entries | import("@agent-board/protocol").Claims
  >
  /** The raw Board for a role's token, without the verbs. */
  readonly boardAs: (role: Role) => Layer.Layer<Board>
  /**
   * The owner starts a thread in main and the orchestrator's intake takes it in, as its runner
   * would: the task made for it in the orchestrator's channel, and the thread's root in main.
   */
  readonly request: (text: string) => Promise<TaskRef & { readonly thread: MessageId }>
  /** Run the orchestrator's intake on one thread of main, as its runner would on the feed. */
  readonly intake: (thread: MessageId) => Promise<void>
  readonly run: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A>
  readonly close: () => void
}

/** A fresh board whose tokens serve `projects`. */
export async function startBoard(projects: ReadonlyArray<string>): Promise<TestBoard> {
  const agents: Record<string, unknown> = {}
  for (const role of roles) {
    agents[await sha256Hex(tokenOf(role))] = { id: `token:agent:${role}`, handle: role, can: permissions(role, projects) }
  }
  const env = {
    BOARD_TOKEN: PERSON,
    BOARD_OWNER_ID: "token:user:person",
    BOARD_OWNER_HANDLE: "person",
    BOARD_TOKENS: JSON.stringify(agents),
  }
  const authenticate = Effect.runSync(makeTokenAuth.pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
  ))
  const name = "protocol-" + crypto.randomUUID()
  const driver = nodeSqlDriver(":memory:")
  const unregister = registerDriver(name, driver)
  const store = { log: a2SqliteStore({ path: name }), tables: sqlTables(boardDb(driver)), close: async () => {} }
  const team = board({ url: URL, backend: a2({ store, blob: memoryBlob() }), authenticate })
  const fetchLayer = FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, ((input: RequestInfo | URL, init?: RequestInit) =>
      team.fetch(new Request(input, init))) as typeof fetch)),
  )
  const boardAs = (role: Role) => Board.layer({ url: URL, token: tokenOf(role) }).pipe(Layer.provide(fetchLayer))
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
  const intake = (thread: MessageId) =>
    runAs(Intake.use((i) => i.thread(thread)).pipe(Effect.provide(IntakeLive.pipe(Layer.provide(boardAs("orchestrator"))))))
  const request = async (text: string) => {
    const posted = await runAs(Talk.use((t) => t.request(text)).pipe(Effect.provide(as("owner"))))
    await intake(posted.id)
    const root = await runAs(Board.use((b) => b.thread(posted.id)).pipe(Effect.provide(boardAs("orchestrator"))))
    const task = root.root.labels["ab.task"]
    if (task === undefined) throw new Error(`intake made no task for #${posted.id}`)
    return Object.assign(new TaskRef({ id: TaskId.make(task), channel: "orchestrator" }), { thread: posted.id })
  }
  return {
    as,
    boardAs,
    request,
    intake,
    run: (effect) => Effect.runPromise(effect),
    close: () => {
      unregister()
      driver.close()
    },
  }
}
