/**
 * The owner's side of the board, for any client: post to the orchestrator (or a lead), see what waits on the
 * owner, and answer it. Clients (a terminal, a Rex pane, a Herdr popup, a web page, Slack) are thin
 * adapters over this service; `Update` is the one contract they all read.
 */
import { Context, Effect, Layer, Option, Schema, Stream } from "effect"
import { BoardError, decodeOutput, vbRunner } from "@board/agent"
import { Asker, Project } from "@board/messages"

// ---------------------------------------------------------------------------------------------
// The contract clients read

/** One question waiting on the owner: an open `ask=orchestrator` task in hq. */
export const Item = Schema.Struct({
  id: Schema.String,
  /** Who asks (always the orchestrator today: leads ask the orchestrator, never the owner). */
  from: Asker,
  question: Schema.String,
  /** When it was asked (ISO 8601). */
  at: Schema.String,
  replies: Schema.Number,
  /** owner: no answer from the owner yet. The orchestrator: the owner replied last; the orchestrator has yet to close it. */
  waitingOn: Schema.Literals(["owner", "orchestrator"]),
})
export type Item = typeof Item.Type

/** What a following client receives: an item appeared or changed, or it closed. */
export const Update = Schema.Union([
  Schema.Struct({ type: Schema.tag("open"), item: Item }),
  Schema.Struct({ type: Schema.tag("closed"), id: Schema.String }),
]).pipe(Schema.toTaggedUnion("type"))
export type Update = typeof Update.Type

/** A live rule: a root message in hq labeled `msg=rule`, not `status=retired`. */
export const Rule = Schema.Struct({
  id: Schema.String,
  /** `org` (every project) or one project's name. */
  scope: Schema.String,
  text: Schema.String,
  /** When it was posted (ISO 8601). */
  at: Schema.String,
})
export type Rule = typeof Rule.Type

// ---------------------------------------------------------------------------------------------
// The service

export class Owner extends Context.Service<Owner, {
  /** Post as the owner: to the orchestrator in hq, or with `project`, to that project's lead (an @mention in its channel). Returns the message ID. */
  readonly post: (text: string, project?: string) => Effect.Effect<string, BoardError>
  /** What waits on the owner now, oldest first. */
  readonly inbox: Effect.Effect<Array<Item>, BoardError>
  /** Answer an item: a reply in its thread, which wakes the orchestrator. Returns the reply's ID. */
  readonly answer: (id: string, text: string) => Effect.Effect<string, BoardError>
  /** The live rules, oldest first: every scope, or with `project`, the org's and that project's. */
  readonly rules: (project?: string) => Effect.Effect<Array<Rule>, BoardError>
  /** The inbox now (each item as `open`), then each change as it happens. Never ends by itself. */
  readonly follow: Stream.Stream<Update, BoardError>
}>()("@board/owner/Owner") {
  /** Through the `vb` CLI as the person (no `--as`): `owner` is their handle, e.g. pruett. */
  static readonly cli = (options: { readonly vb: ReadonlyArray<string>; readonly owner: string; readonly waitSeconds?: number }) =>
    Layer.succeed(Owner, make({ run: vbRunner({ vb: options.vb }), owner: options.owner, waitSeconds: options.waitSeconds ?? 600 }))
}

/** Runs one `vb` command (without `--json`, which the runner adds) and returns its JSON. */
export type Run = (args: ReadonlyArray<string>) => Effect.Effect<unknown, BoardError>

const Posted = Schema.Struct({ message: Schema.Struct({ id: Schema.String }) })
const TaskPage = Schema.Struct({
  tasks: Schema.Array(Schema.Struct({
    message: Schema.Struct({
      id: Schema.String,
      text: Schema.String,
      labels: Schema.Record(Schema.String, Schema.String),
      createdAt: Schema.String,
    }),
    replies: Schema.Number,
    last: Schema.NullOr(Schema.Struct({ author: Schema.Struct({ kind: Schema.String, handle: Schema.String }) })),
  })),
  cursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const ThreadPage = Schema.Struct({
  threads: Schema.Array(Schema.Struct({
    message: Schema.Struct({
      id: Schema.String,
      text: Schema.String,
      labels: Schema.Record(Schema.String, Schema.String),
      createdAt: Schema.String,
    }),
  })),
  /** The cursor for the next older page (`--before`); null when this is the last. */
  older: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const Waited = Schema.Struct({ event: Schema.Struct({ cursor: Schema.String }) })

const asksFilter = ["--label", "msg=ask", "--label", "ask=orchestrator"]
const decodeAsker = Schema.decodeUnknownOption(Asker)

/** A key that changes whenever a client should redraw the item. */
const version = (item: Item) => `${item.replies}:${item.waitingOn}`

export const make = (options: { readonly run: Run; readonly owner: string; readonly waitSeconds: number }): Owner["Service"] => {
  const { run, owner } = options

  const post = (text: string, project?: string) =>
    Effect.gen(function*() {
      if (project !== undefined && !Schema.is(Project)(project)) {
        return yield* new BoardError({ command: "post", reason: "bad_project", message: `not a project name: ${project}` })
      }
      const args = project === undefined ? ["post", "hq", text] : ["post", project, `@${owner}/lead-${project} ${text}`]
      const { message } = yield* run(args).pipe(Effect.flatMap(decodeOutput(Posted, "post")))
      return message.id
    })

  const page = run(["tasks", "hq", ...asksFilter, "--limit", "200"]).pipe(
    Effect.flatMap(decodeOutput(TaskPage, "tasks hq")),
    Effect.map(({ tasks, cursor }) => ({
      cursor: cursor ?? undefined,
      items: tasks.flatMap(({ message, replies, last }): Array<Item> =>
        Option.match(decodeAsker(message.labels.ask), {
          onNone: () => [],
          onSome: (from) => [{
            id: message.id,
            from,
            question: message.text,
            at: message.createdAt,
            replies,
            waitingOn: last?.author.kind === "person" && last.author.handle === owner ? "orchestrator" : "owner",
          }],
        })
      ),
    })),
  )

  const answer = (id: string, text: string) =>
    run(["reply", id, text]).pipe(Effect.flatMap(decodeOutput(Posted, "reply")), Effect.map(({ message }) => message.id))

  const rules = (project?: string) =>
    Effect.gen(function*() {
      if (project !== undefined && !Schema.is(Project)(project)) {
        return yield* new BoardError({ command: "rules", reason: "bad_project", message: `not a project name: ${project}` })
      }
      // Repeated --label flags must all match, so "org or the project" takes one read each.
      const filters = project === undefined ? [[]] : [...new Set(["org", project])].map((scope) => ["--label", `scope=${scope}`])
      // Every page: retired rules pile up, and a live one may sit behind 200 of them.
      const readAll = (filter: ReadonlyArray<string>) =>
        Effect.gen(function*() {
          const pages: Array<typeof ThreadPage.Type> = []
          let before: string | null | undefined = undefined
          do {
            const page: typeof ThreadPage.Type = yield* run(["read", "hq", "--label", "msg=rule", ...filter, "--limit", "200", ...(before ? ["--before", before] : [])])
              .pipe(Effect.flatMap(decodeOutput(ThreadPage, "read hq")))
            pages.push(page)
            before = page.older
          } while (before)
          return pages
        })
      // One thread may come back from both reads: keep each once.
      const threads = (yield* Effect.forEach(filters, readAll)).flat().flatMap((page) => page.threads)
      const unique = [...new Map(threads.map((thread) => [thread.message.id, thread])).values()]
      // A label on a reply also lists its thread, so the root's own labels decide.
      return unique
        .flatMap(({ message: { id, text, labels, createdAt } }): Array<Rule> =>
          labels.msg !== "rule" || labels.scope === undefined || labels.status === "retired" ||
            (project !== undefined && labels.scope !== "org" && labels.scope !== project)
            ? []
            : [{ id, scope: labels.scope, text, at: createdAt }]
        )
        .sort((a, b) => a.at.localeCompare(b.at))
    })

  /** Waits for the next event on an ask thread after `cursor`; a timeout is not an error, just a recheck. */
  const next = (cursor: string | undefined) =>
    run(["wait", "hq", ...asksFilter, ...(cursor === undefined ? [] : ["--after", cursor]), "--timeout", `${options.waitSeconds}s`]).pipe(
      Effect.flatMap(decodeOutput(Waited, "wait")),
      Effect.asVoid,
      Effect.catchIf((e) => e.reason === "timeout", () => Effect.void),
    )

  interface FollowState {
    readonly started: boolean
    readonly cursor: string | undefined
    readonly seen: ReadonlyMap<string, string>
  }

  const follow = Stream.paginate<FollowState, Update, BoardError>(
    { started: false, cursor: undefined, seen: new Map() },
    (state) =>
      Effect.gen(function*() {
        if (state.started) yield* next(state.cursor)
        const { items, cursor } = yield* page
        const updates: Array<Update> = []
        const seen = new Map<string, string>()
        for (const item of items) {
          seen.set(item.id, version(item))
          if (state.seen.get(item.id) !== version(item)) updates.push({ type: "open", item })
        }
        for (const id of state.seen.keys()) if (!seen.has(id)) updates.push({ type: "closed", id })
        return [updates, Option.some({ started: true, cursor: cursor ?? state.cursor, seen })] as const
      }),
  )

  return Owner.of({ post, inbox: Effect.map(page, ({ items }) => items), answer, rules, follow })
}
