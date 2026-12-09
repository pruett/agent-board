/**
 * One stub Layer per service, one call through each: proves the contracts are implementable and
 * composable. The stubs keep a little state in Refs so a call can be checked, nothing more.
 */
import { describe, expect, test } from "bun:test"
import { DateTime, Duration, Effect, Exit, Layer, Option, Ref } from "effect"
import {
  Board,
  BoardClaim,
  BoardError,
  BoardTask,
  BoardThread,
  Caller,
  Claim,
  Claims,
  ClaimState,
  RecordedSession,
  Entries,
  Message,
  MessageId,
  NoCurrentTask,
  NotAllowed,
  Read,
  refusal,
  Task,
  TaskId,
  TaskRef,
  Thread,
  ThreadMessage,
  UnknownSetting,
  type Entry,
  type Labels,
  type Resolved,
  type Role,
  type SettingKey,
} from "@agent-board/protocol"
import { Host, HostError, SessionHandle, SessionSpec } from "@agent-board/runner"

const t0 = DateTime.makeUnsafe(0)
const id = (s: string) => TaskId.make(s)

// --- Board: an in-memory board holding tasks and threads --------------------------------------

const boardStub = Layer.effect(
  Board,
  Effect.gen(function*() {
    const tasks = yield* Ref.make<ReadonlyArray<BoardTask>>([])
    const replies = yield* Ref.make<ReadonlyArray<Message>>([])
    let n = 0
    const task = (i: TaskId) =>
      Ref.get(tasks).pipe(
        Effect.flatMap((all) => {
          const t = all.find((t) => t.id === i)
          return t ? Effect.succeed(t) : Effect.fail(new BoardError({ operation: "task", reason: `no task ${i}` }))
        }),
      )
    const update = (i: TaskId, f: (t: BoardTask) => BoardTask) =>
      task(i).pipe(Effect.flatMap((t) => Ref.update(tasks, (all) => all.map((x) => (x.id === i ? f(t) : x)))))
    const setState = (state: BoardTask["state"], result?: string) => (i: TaskId) =>
      update(i, (t) => new BoardTask({ ...t, state, result: Option.fromNullishOr(result) }))
    const message = (channel: string, text: string, labels: Labels, re: Option.Option<MessageId>) =>
      new Message({ id: MessageId.make(`m${++n}`), channel, re, author: "stub", text, labels, reactions: {}, at: t0 })

    return Board.of({
      createTask: (input) =>
        Effect.gen(function*() {
          const m = message(input.channel, input.text, input.labels, Option.none())
          const needs = input.needs ?? []
          const t = new BoardTask({
            id: m.id, channel: m.channel, text: m.text, labels: m.labels, author: m.author, createdAt: m.at,
            state: needs.length ? "waiting" : "ready", needs, result: Option.none(),
          })
          yield* Ref.update(tasks, (all) => [...all, t])
          return t
        }),
      claim: (i) =>
        task(i).pipe(
          Effect.filterOrFail((t) => t.state === "ready", (t) => new BoardError({ operation: "claim", reason: `${t.id} is ${t.state}` })),
          Effect.tap(() => setState("claimed")(i)),
          Effect.map((t) => new BoardClaim({ task: new BoardTask({ ...t, state: "claimed" }), lease: `lease-${t.id}` })),
        ),
      claimNext: (channel, labels, _wait) =>
        Ref.get(tasks).pipe(
          Effect.map((all) =>
            all.find((t) =>
              t.channel === channel && t.state === "ready" && Object.entries(labels).every(([k, v]) => t.labels[k] === v)
            )
          ),
          Effect.flatMap((t) =>
            t
              ? setState("claimed")(t.id).pipe(
                Effect.as(Option.some(new BoardClaim({ task: new BoardTask({ ...t, state: "claimed" }), lease: `lease-${t.id}` }))),
              )
              : Effect.succeedNone
          ),
        ),
      renew: () => Effect.void,
      release: (c) => setState("ready")(c.task.id),
      complete: (i, result) => setState("completed", result)(i),
      fail: (i, reason) => setState("failed", reason)(i),
      block: setState("blocked"),
      unblock: (i) => update(i, (t) => new BoardTask({ ...t, state: t.needs.length ? "waiting" : "ready" })),
      setNeeds: (i, needs) => update(i, (t) => new BoardTask({ ...t, needs })),
      reopen: setState("ready"),
      cancel: setState("canceled"),
      post: (channel, text, labels) => Effect.succeed(message(channel, text, labels ?? {}, Option.none())),
      reply: (thread, text) =>
        Effect.gen(function*() {
          const m = message("", text, {}, Option.some(thread))
          yield* Ref.update(replies, (all) => [...all, m])
          return m
        }),
      setLabels: (m, labels) => update(m, (t) => new BoardTask({ ...t, labels })),
      addLabels: (m, labels) => update(m, (t) => new BoardTask({ ...t, labels: { ...t.labels, ...labels } })),
      removeLabels: (m, keys) =>
        update(m, (t) => new BoardTask({ ...t, labels: Object.fromEntries(Object.entries(t.labels).filter(([k]) => !keys.includes(k))) })),
      react: () => Effect.void,
      createChannel: () => Effect.void,
      principal: () => Effect.succeed("stub"),
      listTasks: (channel, filter) =>
        Ref.get(tasks).pipe(
          Effect.map((all) =>
            all.filter((t) =>
              t.channel === channel
              && (filter?.state === undefined || t.state === filter.state)
              && Object.entries(filter?.labels ?? {}).every(([k, v]) => t.labels[k] === v)
            )
          ),
        ),
      thread: (root) =>
        Effect.gen(function*() {
          const t = yield* task(root)
          const all = yield* Ref.get(replies)
          return new BoardThread({
            root: message(t.channel, t.text, t.labels, Option.none()),
            replies: all.filter((m) => Option.contains(m.re, root)),
          })
        }),
    })
  }),
)

describe("Board", () => {
  test("create, claim next by label, block, needs, unblock, complete, list, thread", async () => {
    const program = Effect.gen(function*() {
      const board = yield* Board
      const t = yield* board.createTask({ channel: "p/suppco/work", text: "add retry", labels: { for: "implementer" } })
      expect(t.state).toBe("ready")
      const none = yield* board.claimNext("p/suppco/work", { for: "reviewer" }, Duration.seconds(1))
      expect(Option.isNone(none)).toBe(true)
      const claim = yield* board.claimNext("p/suppco/work", { for: "implementer" }, Duration.seconds(1))
      expect(Option.map(claim, (c) => c.task.id)).toEqual(Option.some(t.id))
      yield* board.block(t.id)
      const child = yield* board.createTask({ channel: "p/suppco/work", text: "child", labels: {} })
      yield* board.setNeeds(t.id, [child.id])
      yield* board.unblock(t.id)
      expect((yield* board.listTasks("p/suppco/work", { state: "waiting" })).map((t) => t.id)).toEqual([t.id])
      yield* board.reply(t.id, "started · mac-1")
      yield* board.complete(child.id, "ok")
      const thread = yield* board.thread(t.id)
      expect(thread.replies.map((m) => m.text)).toEqual(["started · mac-1"])
      const again = yield* board.claim(t.id).pipe(Effect.exit)
      expect(Exit.isFailure(again)).toBe(true)
      return yield* board.listTasks("p/suppco/work", { labels: { for: "implementer" } })
    })
    const listed = await Effect.runPromise(program.pipe(Effect.provide(boardStub)))
    expect(listed).toHaveLength(1)
  })
})

// --- Caller -----------------------------------------------------------------------------------

const asLead = Caller.layer({ role: "lead", machine: "mac-1", project: Option.some("suppco"), task: Option.some(id("412")) })
const asOwner = Caller.layer({ role: "owner", machine: "mac-1", project: Option.none(), task: Option.none() })

describe("Caller", () => {
  test("a Layer from plain values", async () => {
    const caller = await Effect.runPromise(Effect.provide(Caller.use((c) => Effect.succeed(c)), asLead))
    expect(caller.role).toBe("lead")
    expect(caller.project).toEqual(Option.some("suppco"))
  })
})

// --- Talk: a stub that enforces the chain and needs a current task ----------------------------

const sampleTask = (over: Partial<ConstructorParameters<typeof Task>[0]> = {}) =>
  new Task({
    id: id("412"), channel: "p/suppco/work", for: "implementer", from: "lead", kind: "assign",
    project: Option.some("suppco"), parent: Option.some(id("400")), state: "claimed", brief: "add retry",
    result: Option.none(), ...over,
  })

const talkStub = Layer.effect(
  Talk,
  Effect.gen(function*() {
    const caller = yield* Caller
    const log = yield* Ref.make<ReadonlyArray<string>>([])
    const allowed = (verb: Parameters<typeof refusal>[1]): Effect.Effect<void, NotAllowed> =>
      Option.match(refusal(caller.role, verb), {
        onNone: () => Effect.void,
        onSome: (reason) => Effect.fail(new NotAllowed({ role: caller.role, verb, reason })),
      })
    const current = (verb: string): Effect.Effect<TaskId, NoCurrentTask> =>
      Option.match(caller.task, {
        onNone: () => Effect.fail(new NoCurrentTask({ role: caller.role, verb, reason: "no BOARD_TASK in this session" })),
        onSome: Effect.succeed,
      })
    const ref = (channel: string) => new TaskRef({ id: id("new"), channel })
    return Talk.of({
      request: (text) => allowed("request").pipe(Effect.tap(() => Ref.update(log, (l) => [...l, `request ${text}`])), Effect.as(ref("main"))),
      assign: (input) => allowed("assign").pipe(Effect.andThen(current("assign")), Effect.as(ref(`p/suppco/work`)), Effect.tap(() => Ref.update(log, (l) => [...l, `assign ${input.to}`]))),
      ask: (q) => allowed("ask").pipe(Effect.andThen(current("ask")), Effect.as(ref("p/suppco")), Effect.tap(() => Ref.update(log, (l) => [...l, `ask ${q}`]))),
      answer: (ask, text) => allowed("answer").pipe(Effect.andThen(Ref.update(log, (l) => [...l, `answer ${ask} ${text}`]))),
      done: (result) => allowed("done").pipe(Effect.andThen(current("done")), Effect.andThen(Ref.update(log, (l) => [...l, `done ${result}`]))),
      fail: (reason) => allowed("fail").pipe(Effect.andThen(current("fail")), Effect.andThen(Ref.update(log, (l) => [...l, `fail ${reason}`]))),
      wait: () => allowed("wait").pipe(Effect.andThen(current("wait")), Effect.andThen(Ref.update(log, (l) => [...l, "wait"]))),
      cancel: (task, reason) => allowed("cancel").pipe(Effect.andThen(Ref.update(log, (l) => [...l, `cancel ${task} ${reason}`]))),
    })
  }),
)
import { Talk } from "@agent-board/protocol"

describe("Talk", () => {
  test("a lead assigns, asks, waits, cancels, and is done", async () => {
    const program = Effect.gen(function*() {
      const talk = yield* Talk
      const ref = yield* talk.assign({ to: "implementer", brief: "add retry", after: [id("411")] })
      expect(ref.channel).toBe("p/suppco/work")
      yield* talk.ask("3 times or until timeout?")
      yield* talk.wait()
      yield* talk.cancel(ref.id, "no longer needed")
      yield* talk.done("PR 88")
    })
    await Effect.runPromise(program.pipe(Effect.provide(talkStub), Effect.provide(asLead)))
  })

  test("the owner may request and answer but not ask", async () => {
    const program = Effect.gen(function*() {
      const talk = yield* Talk
      yield* talk.request("ship it")
      yield* talk.answer(id("415"), "3 times")
      return yield* talk.ask("why?").pipe(Effect.flip)
    })
    const error = await Effect.runPromise(program.pipe(Effect.provide(talkStub), Effect.provide(asOwner)))
    expect(error).toBeInstanceOf(NotAllowed)
    expect(error).toMatchObject({ role: "owner", verb: "ask", reason: "the owner has no role above it" })
  })

  test("done without a current task", async () => {
    const noTask = Caller.layer({ role: "implementer", machine: "mac-1", project: Option.some("suppco"), task: Option.none() })
    const error = await Effect.runPromise(
      Talk.use((talk) => talk.done("x")).pipe(Effect.flip, Effect.provide(talkStub), Effect.provide(noTask)),
    )
    expect(error).toBeInstanceOf(NoCurrentTask)
  })
})

// --- Read -------------------------------------------------------------------------------------

const readStub = Layer.succeed(
  Read,
  Read.of({
    inbox: () => Effect.succeed([sampleTask({ state: "ready" })]),
    tree: () => Effect.succeed([{ task: sampleTask({ id: id("400"), for: "lead", from: "orchestrator", parent: Option.none() }), children: [{ task: sampleTask(), children: [] }] }]),
    thread: (i) => Effect.succeed(new Thread({ task: sampleTask({ id: i }), messages: [new ThreadMessage({ id: i, from: "lead", at: t0, text: "add retry" })] })),
  }),
)

describe("Read", () => {
  test("inbox, tree, thread", async () => {
    const program = Effect.gen(function*() {
      const read = yield* Read
      const inbox = yield* read.inbox()
      expect(inbox[0]?.kind).toBe("assign")
      expect(inbox[0]?.parent).toEqual(Option.some(id("400")))
      const tree = yield* read.tree("suppco")
      expect(tree[0]?.children[0]?.task.id).toBe(id("412"))
      const thread = yield* read.thread(id("412"))
      expect(thread.messages.map((m) => m.text)).toEqual(["add retry"])
    })
    await Effect.runPromise(program.pipe(Effect.provide(readStub)))
  })
})

// --- Entries ----------------------------------------------------------------------------------

const entriesStub = Layer.effect(
  Entries,
  Effect.gen(function*() {
    const org = yield* Ref.make<ReadonlyArray<Entry>>([{ kind: "role", role: "implementer", text: "You implement." }])
    const projects = yield* Ref.make<Record<string, ReadonlyArray<Entry>>>({})
    const scoped = (scope: Parameters<Entries["Service"]["show"]>[0]) =>
      scope === "org" ? Ref.get(org) : Ref.get(projects).pipe(Effect.map((p) => p[scope.project] ?? []))
    const add = (scope: Parameters<Entries["Service"]["show"]>[0], entry: Entry) =>
      scope === "org"
        ? Ref.update(org, (l) => [...l, entry])
        : Ref.update(projects, (p) => ({ ...p, [scope.project]: [...(p[scope.project] ?? []), entry] }))
    const settings = (entries: ReadonlyArray<Entry>) =>
      Object.fromEntries(entries.flatMap((e) => (e.kind === "setting" ? [[e.key, e.value]] : []))) as Partial<Record<SettingKey, string>>
    return Entries.of({
      show: (scope) => scoped(scope).pipe(Effect.map((es) => es.map((e) => ({ ...e, from: scope })))),
      set: (scope, key, value) =>
        key === "repo" && !value.includes(":")
          ? Effect.fail(new UnknownSetting({ key, reason: "repo must be a git URL" }))
          : add(scope, { kind: "setting", key, value }),
      remember: (scope, text, role) => add(scope, role ? { kind: "note", id: `n${text.length}`, text, role } : { kind: "note", id: `n${text.length}`, text }),
      remove: () => Effect.void,
      history: (scope, keyOrId) => scoped(scope).pipe(Effect.map((es) => es.filter((e) => e.kind !== "role" && (e.kind === "setting" ? e.key : e.id) === keyOrId).map((e) => ({ ...e, at: t0, by: "stub" })))),
      roleShow: (role) => Ref.get(org).pipe(Effect.map((es) => Option.fromNullishOr(es.find((e) => e.kind === "role" && e.role === role) as Extract<Entry, { kind: "role" }> | undefined))),
      roleEdit: (role, text) => {
        const entry: Entry = { kind: "role", role, text }
        return Ref.update(org, (es) => [...es.filter((e) => !(e.kind === "role" && e.role === role)), entry])
      },
      roleHistory: (role) => Ref.get(org).pipe(Effect.map((es) => es.filter((e) => e.kind === "role" && e.role === role).map((e) => ({ ...e, at: t0, by: "stub" })))),
      roleReset: (role) => Ref.update(org, (es) => es.filter((e) => !(e.kind === "role" && e.role === role))),
      projects: () => Effect.succeed([]),
      closedProjects: () => Effect.succeed([]),
      makeProject: () => Effect.succeed(true),
      closeProject: () => Effect.succeed([]),
      resolve: ({ project, role, machine }) =>
        Effect.gen(function*() {
          const o = yield* Ref.get(org)
          const p = Option.isSome(project) ? yield* scoped({ project: project.value }) : []
          const merged = { ...settings(o), ...settings(p) }
          const notes = [...o, ...p].flatMap((e) => (e.kind === "note" && (e.role === undefined || e.role === role) ? [e] : []))
          const description = o.find((e) => e.kind === "role" && e.role === role)
          const resolved: Resolved = {
            settings: merged,
            workingDirectory: Option.fromNullishOr(merged[`working_directory.${machine}`]),
            roleDescription: description?.kind === "role" ? Option.some(description.text) : Option.none(),
            notes,
          }
          return resolved
        }),
    })
  }),
)

describe("Entries", () => {
  test("settings, notes, role descriptions, resolve", async () => {
    const program = Effect.gen(function*() {
      const entries = yield* Entries
      yield* entries.set("org", "repo", "git@github.com:supp/suppco.git")
      yield* entries.set({ project: "suppco" }, "working_directory.mac-1", "~/work/suppco")
      yield* entries.set({ project: "suppco" }, "implementer.model", "opus")
      yield* entries.set("org", "implementer.model", "sonnet")
      yield* entries.remember("org", "Never test against the production bucket.")
      yield* entries.remember({ project: "suppco" }, "Run the full test suite before done.", "implementer")
      yield* entries.remember({ project: "suppco" }, "Reviewers: check the migration.", "reviewer")
      const bad = yield* entries.set("org", "repo", "not a url").pipe(Effect.flip)
      expect(bad).toBeInstanceOf(UnknownSetting)
      expect((yield* entries.show("org")).map((e) => e.from)).toEqual(["org", "org", "org", "org"])
      expect(yield* entries.history({ project: "suppco" }, "implementer.model")).toHaveLength(1)
      const shown = yield* entries.roleShow("implementer")
      expect(Option.map(shown, (r) => r.text)).toEqual(Option.some("You implement."))
      yield* entries.roleEdit("implementer", "You implement, then test.")
      expect(yield* entries.roleHistory("implementer")).toHaveLength(1)
      const resolved = yield* entries.resolve({ project: Option.some("suppco"), role: "implementer", machine: "mac-1" })
      expect(resolved.settings).toEqual({ repo: "git@github.com:supp/suppco.git", "working_directory.mac-1": "~/work/suppco", "implementer.model": "opus" })
      expect(resolved.workingDirectory).toEqual(Option.some("~/work/suppco"))
      expect(resolved.roleDescription).toEqual(Option.some("You implement, then test."))
      expect(resolved.notes.map((n) => n.text)).toEqual(["Never test against the production bucket.", "Run the full test suite before done."])
      yield* entries.roleReset("implementer")
      expect(yield* entries.roleShow("implementer")).toEqual(Option.none())
      yield* entries.remove("org", "repo")
    })
    await Effect.runPromise(program.pipe(Effect.provide(entriesStub)))
  })
})

// --- Claims -----------------------------------------------------------------------------------

const claimsStub = Layer.effect(
  Claims,
  Effect.gen(function*() {
    const held = yield* Ref.make<Record<string, Claim>>({})
    const startLines = yield* Ref.make<ReadonlyArray<string>>([])
    return Claims.of({
      next: (roles) =>
        roles.includes("implementer")
          ? Effect.gen(function*() {
            const claim = new Claim({ task: sampleTask(), lease: "lease-412" })
            yield* Ref.update(held, (h) => ({ ...h, [claim.lease]: claim }))
            return Option.some(claim)
          })
          : Effect.succeedNone,
      renew: () => Effect.void,
      release: (c) => Ref.update(held, ({ [c.lease]: _, ...rest }) => rest),
      state: (c) =>
        Ref.get(held).pipe(
          Effect.map((h) => new ClaimState({ state: c.lease in h ? "claimed" : "ready", held: c.lease in h, lapsed: false, restarts: 0 })),
        ),
      fail: (c, reason) => Ref.update(startLines, (l) => [...l, `fail ${c.task.id}: ${reason}`]).pipe(Effect.andThen(Ref.update(held, ({ [c.lease]: _, ...rest }) => rest))),
      restart: (c) => Ref.update(held, ({ [c.lease]: _, ...rest }) => rest),
      resetRestarts: () => Effect.void,
      started: (c, where) => Ref.update(startLines, (l) => [...l, `started · ${where} (${c.task.id})`]),
      orphans: () => Effect.succeed([]),
      reclaim: (task) => Effect.succeed(new Claim({ task, lease: "lease-again" })),
    })
  }),
)

const session = new RecordedSession({ machine: "mac-1", host: "herdr", id: "t7", where: "tab", startedAt: 0 })

describe("Claims", () => {
  test("next, started, renew, state, release, fail", async () => {
    const program = Effect.gen(function*() {
      const claims = yield* Claims
      expect(yield* claims.next(["reviewer"])).toEqual(Option.none())
      const claim = Option.getOrThrow(yield* claims.next(["implementer", "reviewer"]))
      expect(claim.task.id).toBe(id("412"))
      yield* claims.started(claim, 'Herdr tab "suppco-412-implementer"', session)
      yield* claims.renew(claim)
      expect(yield* claims.state(claim)).toEqual(new ClaimState({ state: "claimed", held: true, lapsed: false, restarts: 0 }))
      yield* claims.release(claim)
      expect((yield* claims.state(claim)).held).toBe(false)
      yield* claims.fail(claim, "session died")
    })
    await Effect.runPromise(program.pipe(Effect.provide(claimsStub)))
  })
})

// --- Host -------------------------------------------------------------------------------------

const hostStub = Layer.succeed(
  Host,
  Host.of({
    start: (spec) => Effect.succeed(new SessionHandle({ host: "stub", id: spec.name, where: `stub session "${spec.name}" in ${spec.cwd}` })),
    status: (h) => Effect.succeed(h.id.endsWith("-done") ? { _tag: "Exited", code: 0 } : { _tag: "Running" }),
    stop: () => Effect.void,
    show: () => Effect.void,
    projects: () => Effect.succeed([]),
    closeProject: () => Effect.void,
  }),
)

const spec = new SessionSpec({
  name: "suppco-412-implementer",
  role: "implementer",
  cwd: "/tmp/suppco",
  command: ["claude", "--model", "opus"],
  prompt: "You are the implementer. Add retry.",
  env: { BOARD_ROLE: "implementer", BOARD_PROJECT: "suppco", BOARD_TASK: "412" },
})

describe("Host", () => {
  test("start, status, show, stop through a stub", async () => {
    const program = Effect.gen(function*() {
      const host = yield* Host
      const handle = yield* host.start(spec)
      expect(handle.where).toContain("suppco-412-implementer")
      expect(yield* host.status(handle)).toEqual({ _tag: "Running" })
      expect(yield* host.status(new SessionHandle({ ...handle, id: "x-done" }))).toEqual({ _tag: "Exited", code: 0 })
      yield* host.show(handle)
      yield* host.stop(handle)
    })
    await Effect.runPromise(program.pipe(Effect.provide(hostStub)))
  })
})

// --- All together -----------------------------------------------------------------------------

describe("composition", () => {
  test("every service in one layer, one program using them all", async () => {
    const all = Layer.mergeAll(boardStub, talkStub, readStub, entriesStub, claimsStub, hostStub).pipe(Layer.provideMerge(asLead))
    const program = Effect.gen(function*() {
      const [board, talk, read, entries, claims, host, caller] = yield* Effect.all([Board, Talk, Read, Entries, Claims, Host, Caller])
      const created = yield* board.createTask({ channel: "main", text: "hello", labels: {} })
      const claim = Option.getOrThrow(yield* claims.next(["implementer"]))
      const resolved = yield* entries.resolve({ project: caller.project, role: claim.task.for, machine: caller.machine })
      const handle = yield* host.start(new SessionSpec({ ...spec, cwd: Option.getOrElse(resolved.workingDirectory, () => "/tmp") }))
      yield* claims.started(claim, handle.where, session)
      yield* talk.done("ok")
      const inbox = yield* read.inbox()
      return [created.id, inbox.length] as const
    })
    const [createdId, inboxLength] = await Effect.runPromise(program.pipe(Effect.provide(all)))
    expect(createdId).toBe(id("m1"))
    expect(inboxLength).toBe(1)
  })
})
