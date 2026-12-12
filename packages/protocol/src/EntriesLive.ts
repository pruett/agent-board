/**
 * Context over the board: one thread per entry in context/org or context/<project>. The root's
 * labels say what the entry is; the newest message in its thread is its current value; removing
 * labels the root retired, so its history stays.
 */
import { Effect, Layer, Option, Result, Schema } from "effect"
import { Board, type Message, type TaskId, type ThreadSummary } from "./Board.ts"
import { appendToSection, type DocKey, DocKey as DocKeySchema, docKeyOf, docNotice, docShowCommand } from "./Doc.ts"
import { Caller } from "./Caller.ts"
import { contextRefusal, orgContextChannel, ownerOnlyRefusal, projectChannel, projectContextChannel, refusal, workChannel, type Role, Role as RoleSchema } from "./chain.ts"
import {
  Entries,
  type DocVersion,
  type DocWritten,
  type Entry,
  type EntryVersion,
  type Note,
  projectNote,
  projectOfNote,
  type Resolved,
  type RoleDescription,
  type Scope,
  type ScopedEntry,
  type SessionContext,
  MergeMode,
  SettingKey,
} from "./Entries.ts"
import { BoardError, NotAllowed, StaleVersion, UnknownSetting } from "./errors.ts"
import { allProjects, fits, label } from "./internal.ts"

type Kind = Entry["kind"]

const channelOf = (scope: Scope): string => (scope === "org" ? orgContextChannel : projectContextChannel(scope.project))

const Machine = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/))
const Path = Schema.String.check(Schema.isPattern(/^[/~]\S*/))
const Word = Schema.String.check(Schema.isPattern(/^\S+$/))

/** Why a setting is refused, or none: an unknown key, or a value of the wrong shape for its key. */
const settingProblem = (key: string, value: string): Option.Option<string> => {
  if (Result.isFailure(Schema.decodeUnknownResult(SettingKey)(key))) {
    return Option.some("not a setting: use repo, merge, working_directory.<machine> or <role>.model")
  }
  if (key === "merge") {
    return Schema.is(MergeMode)(value) ? Option.none() : Option.some("merge is auto (merge without asking the owner) or owner")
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

/** A keyed entry (setting, role) has a header root and one reply per value; a note is its root. */
const keyed = (root: Message) => root.labels[label.entry] !== "note"
/** The current value's message: the newest reply of a keyed entry (none before its first value lands), a note's root. */
const current = (t: ThreadSummary): Option.Option<Message> => (keyed(t.root) ? t.last : Option.some(t.root))
const live = (t: ThreadSummary) => t.root.labels[label.retired] === undefined
/** Oldest root first, then by id: the order that picks one thread when a key ever has two. */
const canonical = (a: ThreadSummary, b: ThreadSummary) =>
  a.root.at.epochMilliseconds - b.root.at.epochMilliseconds || a.root.id.localeCompare(b.root.id)
/** One thread per key, the canonical one; notes are each their own. */
const oncePerKey = (all: ReadonlyArray<ThreadSummary>) => {
  const seen = new Set<string>()
  return [...all].sort(canonical).filter((t) => {
    if (!keyed(t.root)) return true
    const key = `${t.root.labels[label.entry]}:${t.root.labels[label.key]}`
    return seen.has(key) ? false : (seen.add(key), true)
  })
}

/** A setting's live value in one scope, read straight from the board; none when unset or removed. */
const settingIn = (board: Board["Service"], scope: Scope, key: SettingKey) =>
  board.threads(channelOf(scope), { [label.entry]: "setting" }).pipe(
    Effect.map((all) =>
      Option.fromNullishOr(oncePerKey(all).find((t) => t.root.labels[label.key] === key)).pipe(
        Option.filter(live),
        Option.flatMap(current),
        Option.map((m) => m.text),
      )
    ),
  )

/**
 * How a project's closing review merges: its `merge` setting, over the org's; `owner` (ask the owner
 * once) when neither is set, or when the board can't be read, so a failed read never skips the owner.
 */
export const mergeModeOf = (board: Board["Service"], project: string): Effect.Effect<MergeMode> =>
  settingIn(board, { project }, "merge").pipe(
    Effect.flatMap((value) => Option.isSome(value) ? Effect.succeed(value) : settingIn(board, "org", "merge")),
    Effect.map((value) => Option.getOrUndefined(value) === "auto" ? "auto" as const : "owner" as const),
    Effect.catch((e) => Effect.logWarning("merge setting: not read; the owner is asked", { project, reason: e.reason }).pipe(Effect.as("owner" as const))),
  )

/** Entries over Board, for the Caller. */
export const EntriesLive: Layer.Layer<Entries, never, Board | Caller> = Layer.effect(
  Entries,
  Effect.gen(function*() {
    const board = yield* Board
    const caller = yield* Caller
    const role = caller.role
    const strict = caller.strict ?? true

    const mayChange = (verb: string) =>
      Option.match(contextRefusal(role, strict), {
        onNone: () => Effect.void,
        onSome: (reason) => Effect.fail(new NotAllowed({ role, verb, reason })),
      })

    /** Every entry thread in a scope of one kind, retired ones included. */
    const threadsOf = (scope: Scope, kind: Kind) => board.threads(channelOf(scope), { [label.entry]: kind })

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
        case "doc":
          return Option.map(Schema.decodeUnknownOption(DocKeySchema)(key), (k) => ({ kind: "doc", key: k, text }) as const)
        default:
          return Option.none()
      }
    }

    const show = Effect.fn("Entries.show")(function*(scope: Scope) {
      const found: Array<ScopedEntry> = []
      for (const kind of ["setting", "note", "role", "doc"] as const) {
        for (const t of oncePerKey(yield* threadsOf(scope, kind)).filter(live)) {
          const value = current(t)
          if (Option.isNone(value)) continue
          const entry = entryOf(t.root, value.value.text)
          if (Option.isSome(entry)) found.push({ ...entry.value, from: scope })
        }
      }
      return found
    })

    /** The thread for a setting key or role (the canonical one), or a note by id. */
    const find = (scope: Scope, kind: Kind, key: string) =>
      threadsOf(scope, kind).pipe(
        Effect.map((all) =>
          Option.fromNullishOr(
            oncePerKey(all).find((t) => (kind === "note" ? t.root.id === key : t.root.labels[label.key] === key)),
          )
        ),
      )

    /**
     * Write a new value for a keyed entry: make its thread once (its header root is posted under an
     * id derived from scope, kind and key, so concurrent writers share one root), then reply the
     * value and bring it back if it was retired.
     */
    const write = Effect.fnUntraced(function*(scope: Scope, kind: "setting" | "role" | "doc", key: string, text: string, replyId?: string) {
      yield* fits(kind, text)
      const channel = channelOf(scope)
      const found = yield* find(scope, kind, key)
      const root = Option.isSome(found)
        ? found.value.root
        : yield* board.post(channel, `${kind} ${key}`, { [label.entry]: kind, [label.key]: key }, `ab:${channel}:${kind}:${key}`).pipe(
          // Another principal made it first: theirs is the one.
          Effect.catchIf((e) => e.code === "duplicate_id", () =>
            find(scope, kind, key).pipe(
              Effect.flatMap(Option.match({
                onNone: () => Effect.fail(new BoardError({ operation: kind, reason: `no ${kind} ${key} in ${channel}` })),
                onSome: (t) => Effect.succeed(t.root),
              })),
            )),
        )
      const reply = yield* board.reply(root.id, text, undefined, replyId)
      if (root.labels[label.retired] !== undefined) {
        const { [label.retired]: _, ...rest } = root.labels
        yield* board.setLabels(root.id, rest)
      }
      return reply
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
      for (const m of keyed(thread.root) ? thread.replies : [thread.root]) {
        const entry = entryOf(found.value.root, m.text)
        if (Option.isSome(entry)) out.push({ ...entry.value, at: m.at, by: m.labels[label.from] ?? m.author })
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
      const refused = refusal(role, "remember", strict)
      if (Option.isSome(refused)) return yield* new NotAllowed({ role, verb: "remember", reason: refused.value })
      yield* fits("remember", text)
      yield* board.post(channelOf(scope), text, { [label.entry]: "note", ...(aimed ? { [label.role]: aimed } : {}) })
    })

    const remove = Effect.fn("Entries.remove")(function*(scope: Scope, keyOrId: string) {
      yield* mayChange("remove")
      const isSetting = Result.isSuccess(Schema.decodeUnknownResult(SettingKey)(keyOrId))
      yield* retire(scope, isSetting ? "setting" : "note", keyOrId, "remove")
    })

    const history = Effect.fn("Entries.history")(function*(scope: Scope, keyOrId: string) {
      if (keyOrId === docKeyOf(scope)) return yield* versions(scope, "doc", keyOrId, "history")
      const isSetting = Result.isSuccess(Schema.decodeUnknownResult(SettingKey)(keyOrId))
      return yield* versions(scope, isSetting ? "setting" : "note", keyOrId, "history")
    })

    // --- Documents: the PRD and the rules doc. Version n is the nth reply in the entry's thread;
    // version n+1 is written under a reply id derived from it, so two writers of one version can't both land.

    const docRead = Effect.fnUntraced(function*(scope: Scope) {
      const key = docKeyOf(scope)
      const found = yield* find(scope, "doc", key)
      if (Option.isNone(found)) {
        const none: DocVersion = { key, version: 0, text: "", at: Option.none(), by: Option.none() }
        return none
      }
      const { replies } = yield* board.thread(found.value.root.id)
      const last = replies.at(-1)
      const now: DocVersion = {
        key,
        version: replies.length,
        text: last?.text ?? "",
        at: Option.fromNullishOr(last?.at),
        by: Option.fromNullishOr(last === undefined ? undefined : last.labels[label.from] ?? last.author),
      }
      return now
    })

    const stale = (key: DocKey, read: number, current: number) =>
      new StaleVersion({
        doc: key,
        read,
        current,
        reason: `the ${key === "rules" ? "rules doc" : "PRD"} is at v${current}, not v${read} as read: someone wrote since; ` +
          `re-read it (${docShowCommand(key)}) and retry on the new version`,
      })

    /**
     * Tell each running task in the scope's project (every project, for the org) that the document
     * changed: for a PRD, only the tasks working from it (`ab.request` the scope's request, or none
     * for the project's PRD).
     */
    const notify = Effect.fnUntraced(function*(scope: Scope, key: DocKey, text: string) {
      const channels = scope === "org" ? [allProjects] : [projectChannel(scope.project), workChannel(scope.project)]
      const told: Array<TaskId> = []
      for (const channel of channels) {
        const running = yield* board.listTasks(channel, { state: "claimed" }).pipe(
          Effect.catch((e) =>
            Effect.logWarning("doc notice: could not list running tasks", { channel, reason: e.reason }).pipe(Effect.as([]))
          ),
        )
        for (const t of running) {
          if (told.includes(t.id)) continue
          if (scope !== "org" && t.labels[label.request] !== scope.request) continue
          // A notice that can't be posted doesn't undo the write: the task reads the document anyway.
          const posted = yield* board.reply(t.id, text, { [label.notice]: key }).pipe(
            Effect.as(true),
            Effect.catch((e) => Effect.logWarning("doc notice: not posted", { task: t.id, reason: e.reason }).pipe(Effect.as(false))),
          )
          if (posted) told.push(t.id)
        }
      }
      return told
    })

    /** Write version `read + 1` of the scope's document, if `read` is still current, and tell running tasks. */
    const docWrite = Effect.fnUntraced(function*(scope: Scope, text: string, read: number, reason: string) {
      const key = docKeyOf(scope)
      yield* fits(key, text)
      const now = yield* docRead(scope)
      if (now.version !== read) return yield* stale(key, read, now.version)
      const to = read + 1
      const written = yield* write(scope, "doc", key, text, `ab:${channelOf(scope)}:doc:${key}:v${to}`).pipe(
        Effect.catchIf((e) => e.code === "duplicate_id", () => Effect.fail(stale(key, read, to))),
      )
      // The same principal writing under a taken version id gets the first write back: theirs, not ours.
      if (written.text !== text) return yield* stale(key, read, to)
      const notified = yield* notify(scope, key, docNotice(key, read, to, reason))
      const done: DocWritten = { key, from: read, to, notified }
      return done
    })

    const doc = Effect.fn("Entries.doc")(function*(scope: Scope) {
      return yield* docRead(scope)
    })

    const docUpdate = Effect.fn("Entries.docUpdate")(function*(scope: Scope, text: string, read: number, reason: string) {
      // Rewriting the org rules doc is the owner's alone, whatever `strict` says; others add to its Log.
      if (scope === "org") {
        const ownerOnly = ownerOnlyRefusal(role, "rules update")
        if (Option.isSome(ownerOnly)) return yield* new NotAllowed({ role, verb: "rules update", reason: ownerOnly.value })
      }
      yield* mayChange(`${docKeyOf(scope)} update`)
      return yield* docWrite(scope, text, read, reason)
    })

    /** Appending is open to whoever may remember. */
    const mayAppend = (verb: string) =>
      Option.match(refusal(role, "remember", strict), {
        onNone: () => Effect.void,
        onSome: (reason) => Effect.fail(new NotAllowed({ role, verb, reason })),
      })

    const docAppend = Effect.fn("Entries.docAppend")(function*(scope: Scope, section: string, text: string, read: number) {
      yield* mayAppend(`${docKeyOf(scope)} append`)
      const now = yield* docRead(scope)
      if (now.version !== read) return yield* stale(now.key, read, now.version)
      return yield* docWrite(scope, appendToSection(now.text, section, text), read, `added to ${section}`)
    })

    const docLog = Effect.fn("Entries.docLog")(function*(scope: Scope, text: string) {
      yield* mayAppend("remember")
      const line = `- ${role}: ${text.trim().split("\n").join("\n  ")}`
      const attempt = docRead(scope).pipe(
        Effect.flatMap((now) => docWrite(scope, appendToSection(now.text, "Log", line), now.version, "added to Log")),
      )
      return yield* attempt.pipe(Effect.retry({ times: 3, while: (e) => e._tag === "StaleVersion" }))
    })

    const roleShow = Effect.fn("Entries.roleShow")(function*(of: Role) {
      const found = yield* find("org", "role", of)
      return Option.filter(found, live).pipe(
        Option.flatMap(current),
        Option.map((m): RoleDescription => ({ kind: "role", role: of, text: m.text })),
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

    const projectNotes = show("org").pipe(
      Effect.map((all) => all.flatMap((e) => (e.kind === "note" && projectOfNote(e.text) !== undefined ? [e] : []))),
    )

    const projects = Effect.fn("Entries.projects")(function*() {
      return (yield* projectNotes).map((n) => projectOfNote(n.text)!)
    })

    const closedProjects = Effect.fn("Entries.closedProjects")(function*() {
      const open = yield* projects()
      const retired = (yield* threadsOf("org", "note")).filter((t) => !live(t)).flatMap((t) => {
        const project = projectOfNote(t.root.text)
        return project === undefined || open.includes(project) ? [] : [project]
      })
      return [...new Set(retired)]
    })

    const makeProject = Effect.fn("Entries.makeProject")(function*(name: string) {
      yield* mayChange("project new")
      if ((yield* projects()).includes(name)) return false
      yield* remember("org", projectNote(name), "orchestrator")
      return true
    })

    const closeProject = Effect.fn("Entries.closeProject")(function*(name: string, reason: string) {
      if (role !== "owner" && role !== "orchestrator") {
        return yield* new NotAllowed({ role, verb: "project close", reason: "the owner or the orchestrator closes a project" })
      }
      const notes = (yield* projectNotes).filter((n) => projectOfNote(n.text) === name)
      if (notes.length === 0) return yield* new NotAllowed({ role, verb: "project close", reason: `there is no open project ${name}` })
      const canceled: Array<TaskId> = []
      for (const channel of [projectChannel(name), workChannel(name)]) {
        for (const t of yield* board.listTasks(channel, { state: "all" })) {
          if (t.state === "completed" || t.state === "canceled") continue
          yield* board.cancel(t.id, `project ${name} closed: ${reason}`)
          canceled.push(t.id)
          // A parent outside the project (the orchestrator's task) stops waiting on it.
          const parent = t.labels[label.parent]
          if (parent !== undefined) {
            const up = yield* board.task(parent as TaskId).pipe(Effect.option)
            const open = Option.isSome(up) && up.value.state !== "canceled" && up.value.state !== "completed"
            if (open && up.value.needs.includes(t.id)) {
              yield* board.setNeeds(up.value.id, up.value.needs.filter((n) => n !== t.id))
            }
          }
        }
      }
      for (const n of notes) yield* retire("org", "note", n.id, "project close")
      return canceled
    })

    return Entries.of({
      show,
      set,
      remember,
      remove,
      history,
      roleShow,
      roleEdit,
      roleHistory,
      roleReset,
      doc,
      docUpdate,
      docAppend,
      docLog,
      resolve,
      projects,
      closedProjects,
      makeProject,
      closeProject,
    })
  }),
)

