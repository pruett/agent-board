/**
 * Context over the board: one thread per entry in context/org or context/<project>. The root's
 * labels say what the entry is; the newest message in its thread is its current value; removing
 * labels the root retired, so its history stays.
 */
import { Effect, Layer, Option, Result, Schema } from "effect"
import { Board, type Message, type ThreadSummary } from "./Board.ts"
import { Caller } from "./Caller.ts"
import { contextRefusal, orgContextChannel, projectContextChannel, refusal, type Role, Role as RoleSchema } from "./chain.ts"
import {
  Entries,
  type Entry,
  type EntryVersion,
  type Note,
  type Resolved,
  type RoleDescription,
  type Scope,
  type ScopedEntry,
  type SessionContext,
  SettingKey,
} from "./Entries.ts"
import { BoardError, NotAllowed, UnknownSetting } from "./errors.ts"
import { label } from "./internal.ts"

type Kind = Entry["kind"]

const channelOf = (scope: Scope): string => (scope === "org" ? orgContextChannel : projectContextChannel(scope.project))

const Machine = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/))
const Path = Schema.String.check(Schema.isPattern(/^[/~]\S*/))
const Word = Schema.String.check(Schema.isPattern(/^\S+$/))

/** Why a setting is refused, or none: an unknown key, or a value of the wrong shape for its key. */
const settingProblem = (key: string, value: string): Option.Option<string> => {
  if (Result.isFailure(Schema.decodeUnknownResult(SettingKey)(key))) {
    return Option.some("not a setting: use repo, working_directory.<machine> or <role>.model")
  }
  if (key.startsWith("working_directory.")) {
    if (Result.isFailure(Schema.decodeUnknownResult(Machine)(key.slice("working_directory.".length)))) {
      return Option.some("the machine name is letters, digits, '.', '_' or '-'")
    }
    if (Result.isFailure(Schema.decodeUnknownResult(Path)(value))) {
      return Option.some("a working directory is an absolute path or one under ~, without spaces")
    }
    return Option.none()
  }
  if (Result.isFailure(Schema.decodeUnknownResult(Word)(value))) {
    return Option.some(key === "repo" ? "a repo is one URL or path, without spaces" : "a model is one name, without spaces")
  }
  return Option.none()
}

/** Entries over Board, for the Caller. */
export const EntriesLive: Layer.Layer<Entries, never, Board | Caller> = Layer.effect(
  Entries,
  Effect.gen(function*() {
    const board = yield* Board
    const caller = yield* Caller
    const role = caller.role

    const mayChange = (verb: string) =>
      Option.match(contextRefusal(role), {
        onNone: () => Effect.void,
        onSome: (reason) => Effect.fail(new NotAllowed({ role, verb, reason })),
      })

    /** Every entry thread in a scope of one kind, retired ones included. */
    const threadsOf = (scope: Scope, kind: Kind) => board.threads(channelOf(scope), { [label.entry]: kind })

    const current = (t: ThreadSummary): Message => Option.getOrElse(t.last, () => t.root)
    const live = (t: ThreadSummary) => t.root.labels[label.retired] === undefined

    /** An entry thread as the entry it holds, with this text as its value. */
    const entryOf = (root: Message, text: string): Option.Option<Entry> => {
      const key = root.labels[label.key]
      switch (root.labels[label.entry]) {
        case "setting": {
          const decoded = Schema.decodeUnknownOption(SettingKey)(key)
          return Option.map(decoded, (k) => ({ kind: "setting", key: k, value: text }) as const)
        }
        case "note": {
          const aimed = Schema.decodeUnknownOption(RoleSchema)(root.labels[label.role])
          return Option.some({
            kind: "note",
            id: root.id,
            text,
            ...Option.match(aimed, { onNone: () => ({}), onSome: (r) => ({ role: r }) }),
          } as Note)
        }
        case "role":
          return Option.map(Schema.decodeUnknownOption(RoleSchema)(key), (r) => ({ kind: "role", role: r, text }) as const)
        default:
          return Option.none()
      }
    }

    const show = Effect.fn("Entries.show")(function*(scope: Scope) {
      const found: Array<ScopedEntry> = []
      for (const kind of ["setting", "note", "role"] as const) {
        for (const t of (yield* threadsOf(scope, kind)).filter(live)) {
          const entry = entryOf(t.root, current(t).text)
          if (Option.isSome(entry)) found.push({ ...entry.value, from: scope })
        }
      }
      return found
    })

    /** The thread for a setting key or role (newest if there are several), or a note by id. */
    const find = (scope: Scope, kind: Kind, key: string) =>
      threadsOf(scope, kind).pipe(
        Effect.map((all) =>
          Option.fromNullishOr(
            all.filter((t) => (kind === "note" ? t.root.id === key : t.root.labels[label.key] === key)).at(-1),
          )
        ),
      )

    /** Write a new value for a keyed entry: a reply in its thread (brought back if retired), or a new thread. */
    const write = Effect.fnUntraced(function*(scope: Scope, kind: "setting" | "role", key: string, text: string) {
      const found = yield* find(scope, kind, key)
      if (Option.isNone(found)) {
        yield* board.post(channelOf(scope), text, { [label.entry]: kind, [label.key]: key })
        return
      }
      const root = found.value.root
      yield* board.reply(root.id, text)
      if (!live(found.value)) {
        const { [label.retired]: _, ...rest } = root.labels
        yield* board.setLabels(root.id, rest)
      }
    })

    const retire = Effect.fnUntraced(function*(scope: Scope, kind: Kind, key: string, operation: string) {
      const found = yield* find(scope, kind, key)
      if (Option.isNone(found) || !live(found.value)) {
        return yield* new BoardError({ operation, reason: `no ${kind} ${key} in ${channelOf(scope)}` })
      }
      yield* board.setLabels(found.value.root.id, { ...found.value.root.labels, [label.retired]: "yes" })
    })

    const versions = Effect.fnUntraced(function*(scope: Scope, kind: Kind, key: string, operation: string) {
      const found = yield* find(scope, kind, key)
      if (Option.isNone(found)) return yield* new BoardError({ operation, reason: `no ${kind} ${key} in ${channelOf(scope)}` })
      const thread = yield* board.thread(found.value.root.id)
      const out: Array<EntryVersion> = []
      for (const m of [thread.root, ...thread.replies]) {
        const entry = entryOf(found.value.root, m.text)
        if (Option.isSome(entry)) out.push({ ...entry.value, at: m.at, by: m.author })
      }
      return out
    })

    const set = Effect.fn("Entries.set")(function*(scope: Scope, key: SettingKey, value: string) {
      yield* mayChange("set")
      const problem = settingProblem(key, value)
      if (Option.isSome(problem)) return yield* new UnknownSetting({ key, reason: problem.value })
      yield* write(scope, "setting", key, value)
    })

    const remember = Effect.fn("Entries.remember")(function*(scope: Scope, text: string, aimed?: Role) {
      const refused = refusal(role, "remember")
      if (Option.isSome(refused)) return yield* new NotAllowed({ role, verb: "remember", reason: refused.value })
      yield* board.post(channelOf(scope), text, { [label.entry]: "note", ...(aimed ? { [label.role]: aimed } : {}) })
    })

    const remove = Effect.fn("Entries.remove")(function*(scope: Scope, keyOrId: string) {
      yield* mayChange("remove")
      const isSetting = Result.isSuccess(Schema.decodeUnknownResult(SettingKey)(keyOrId))
      yield* retire(scope, isSetting ? "setting" : "note", keyOrId, "remove")
    })

    const history = Effect.fn("Entries.history")(function*(scope: Scope, keyOrId: string) {
      const isSetting = Result.isSuccess(Schema.decodeUnknownResult(SettingKey)(keyOrId))
      return yield* versions(scope, isSetting ? "setting" : "note", keyOrId, "history")
    })

    const roleShow = Effect.fn("Entries.roleShow")(function*(of: Role) {
      const found = yield* find("org", "role", of)
      return Option.filter(found, live).pipe(
        Option.map((t): RoleDescription => ({ kind: "role", role: of, text: current(t).text })),
      )
    })

    const roleEdit = Effect.fn("Entries.roleEdit")(function*(of: Role, text: string) {
      yield* mayChange("role edit")
      yield* write("org", "role", of, text)
    })

    const roleHistory = Effect.fn("Entries.roleHistory")(function*(of: Role) {
      const found = yield* find("org", "role", of)
      if (Option.isNone(found)) return []
      return yield* versions("org", "role", of, "roleHistory")
    })

    const roleReset = Effect.fn("Entries.roleReset")(function*(of: Role) {
      yield* mayChange("role reset")
      const found = yield* find("org", "role", of)
      if (Option.isSome(found) && live(found.value)) yield* retire("org", "role", of, "roleReset")
    })

    const resolve = Effect.fn("Entries.resolve")(function*(session: SessionContext) {
      const org = yield* show("org")
      const project = Option.isSome(session.project) ? yield* show({ project: session.project.value }) : []
      const settings: Record<string, string> = {}
      for (const e of [...org, ...project]) if (e.kind === "setting") settings[e.key] = e.value
      const notes = [...org, ...project].flatMap((e) =>
        e.kind === "note" && (e.role === undefined || e.role === session.role)
          ? [{ kind: "note", id: e.id, text: e.text, ...(e.role ? { role: e.role } : {}) } as Note]
          : []
      )
      const described = org.find((e) => e.kind === "role" && e.role === session.role)
      const resolved: Resolved = {
        settings,
        workingDirectory: Option.fromNullishOr(settings[`working_directory.${session.machine}`]),
        roleDescription: Option.fromNullishOr(described?.kind === "role" ? described.text : undefined),
        notes,
      }
      return resolved
    })

    return Entries.of({ show, set, remember, remove, history, roleShow, roleEdit, roleHistory, roleReset, resolve })
  }),
)

