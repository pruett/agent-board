import { expect, test } from "bun:test"
import { BoardError, Read, Talk, TaskId, type TaskTree } from "@agent-board/protocol"
import { Composer, Shell, type UiConfig } from "@agent-board/ui-app"
import { type Node, Play } from "@agent-board/ui-runtime"
import { Deferred, Effect, Layer, Stream } from "effect"
import { change, makeFake, task, type Fake } from "./support/fake-protocol.ts"

const children = (node: Node): ReadonlyArray<Node> => {
  switch (node.kind) {
    case "stack":
    case "row":
    case "list":
      return node.children
    case "split":
      return [node.sidebar, node.main, ...(node.detail ? [node.detail] : [])]
    default:
      return []
  }
}

const walk = (node: Node): ReadonlyArray<Node> => [node, ...children(node).flatMap(walk)]
const has = (node: Node | undefined, testId: string): boolean =>
  node !== undefined && walk(node).some((n) => "testId" in n && n.testId === testId)
const textOf = (node: Node | undefined): string => node === undefined ? "" : walk(node).flatMap((n) =>
  n.kind === "text" || n.kind === "badge" || n.kind === "empty" ? [n.text] : []).join(" ")
const badges = (node: Node | undefined) => node === undefined ? [] : walk(node).filter((n) => n.kind === "badge")

const scenes: Array<{ readonly name: string; readonly play: Play.Play }> = []
const record = (name: string, play: Play.Play) => {
  scenes.push({ name, play })
  return play
}
const mount = (name: string, layer: Layer.Layer<Read | Talk | UiConfig>) =>
  Effect.map(Play.make(Shell, layer), (play) => record(name, play))
const run = (body: Effect.Effect<void, never, import("effect").Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(body))

const decorateRead = (fake: Fake, decorate: (read: Read["Service"]) => Read["Service"]) =>
  Layer.effect(Read, Read.use((read) => Effect.succeed(decorate(read)))).pipe(Layer.provideMerge(fake.layer))

const seed = (projects: ReadonlyArray<string> = ["p"]) => {
  const fake = makeFake({ projects })
  fake.seed({
    tasks: [
      task({ id: "1", kind: "request", for: "orchestrator", from: "owner", brief: "Parked request", state: "waiting" }),
      task({ id: "2", kind: "assign", for: "lead", from: "orchestrator", brief: "Lead works in p", state: "claimed", project: "p", parent: "1" }),
      task({ id: "3", kind: "assign", for: "implementer", from: "lead", brief: "Implement the change", project: "p", parent: "2" }),
      task({ id: "4", kind: "ask", for: "owner", from: "lead", brief: "Open question", project: "p", parent: "2", channel: "main" }),
      task({ id: "5", kind: "ask", for: "owner", from: "lead", brief: "Answered question", state: "completed", project: "p", parent: "2", channel: "main", result: "already answered" }),
      task({ id: "6", kind: "request", for: "orchestrator", from: "owner", brief: "Failed request", state: "failed", result: "the job failed" }),
      task({ id: "7", kind: "request", for: "orchestrator", from: "owner", brief: "Canceled request", state: "canceled", result: "stopped by owner" }),
      task({ id: "8", kind: "request", for: "orchestrator", from: "owner", brief: "No project assigned" }),
      task({ id: "9", kind: "assign", for: "lead", from: "orchestrator", brief: "Independent work in q", state: "claimed", project: "q" }),
    ],
    threads: { "4": ["Open question"] },
  })
  return fake
}

test("check placement: completed owner ask is absent; waiting is Running; failed/canceled are Finished", () => run(Effect.gen(function*() {
  const fake = seed()
  const play = yield* mount("placement", fake.layer)
  expect(has(play.find("needs-me"), "task-4")).toBe(true)
  expect(has(play.find("needs-me"), "task-5")).toBe(false)
  expect(play.text("needs-me-title")).toBe("Needs me (1)")
  expect(has(play.find("running"), "task-1")).toBe(true)
  expect(has(play.find("finished"), "task-1")).toBe(false)
  expect(badges(play.find("task-1"))).toMatchObject([{ tone: "wait", text: "waiting" }])
  for (const [id, state] of [["6", "failed"], ["7", "canceled"]]) {
    expect(has(play.find("finished"), `task-${id}`)).toBe(true)
    expect(has(play.find("running"), `task-${id}`)).toBe(false)
    expect(badges(play.find(`task-${id}`))).toMatchObject([{ tone: "fail", text: state }])
  }
})))

test("check placement: deepest active implementer is named; an unassigned request has no project", () => run(Effect.gen(function*() {
  const play = yield* mount("deep project and no project", seed(["p", "q", "r"]).layer)
  expect(play.text("where-1")).toBe("→ p · implementer ready")
  expect(textOf(play.find("task-8"))).toBe("ready No project assigned")
  expect(play.find("where-8")).toBeUndefined()
})))

test("check live: unknown project's channel refreshes both inbox and requests", () => run(Effect.gen(function*() {
  const fake = seed()
  const play = yield* mount("unknown live project", fake.layer)
  const beforeInbox = fake.reads.inbox ?? 0
  const beforeRequests = fake.reads.requests ?? 0
  fake.update("4", { state: "completed" })
  fake.update("1", { state: "completed" })
  fake.push(change("p/unknown/work", "88"))
  yield* play.settle
  expect(fake.reads.inbox).toBeGreaterThan(beforeInbox)
  expect(fake.reads.requests).toBeGreaterThan(beforeRequests)
  expect(has(play.find("needs-me"), "task-4")).toBe(false)
  expect(has(play.find("finished"), "task-1")).toBe(true)
  expect(play.find("project-unknown")).toBeDefined()
})))

test("check live: selected task change refreshes the thread", () => run(Effect.gen(function*() {
  const fake = seed()
  const play = yield* mount("selected task live change", fake.layer)
  yield* play.tap("task-4")
  const before = fake.reads.thread ?? 0
  fake.seed({ threads: { "4": ["New line after selection"] } })
  fake.push(change("main", "4"))
  yield* play.settle
  expect(fake.reads.thread).toBeGreaterThan(before)
  expect(textOf(play.find("messages"))).toContain("New line after selection")
})))

test("check live: 50 changes in one burst coalesce instead of 50 serial refetches", () => run(Effect.gen(function*() {
  const fake = seed()
  const play = yield* mount("burst", fake.layer)
  const before = { ...fake.reads }
  fake.update("1", { state: "completed" })
  for (let i = 0; i < 50; i++) fake.push(change("main", "1"))
  yield* play.settle
  const delta = Object.fromEntries(["inbox", "requests", "tree"].map((verb) => [verb, (fake.reads[verb] ?? 0) - (before[verb] ?? 0)]))
  expect(has(play.find("finished"), "task-1")).toBe(true)
  expect(Math.max(...Object.values(delta)), `50-change burst Read runs: ${JSON.stringify(delta)}`).toBeLessThan(50)
  const after = { ...fake.reads }
  yield* play.settle
  expect(fake.reads).toEqual(after)
})))

test("check live: watch failure shows LiveFailed and request/navigation still work", () => run(Effect.gen(function*() {
  const fake = seed()
  const layer = decorateRead(fake, (read) => ({
    ...read,
    watch: () => Stream.fail(new BoardError({ operation: "watch", reason: "watch forbidden", status: 403 })),
  }))
  const play = yield* mount("watch failed", layer)
  expect(play.text("live-error")).toBe("Live updates stopped: watch forbidden")
  expect(has(play.find("needs-me"), "task-4")).toBe(true)
  yield* play.type("request", "Work after watch failure")
  yield* play.submit("request")
  expect(fake.calls.request).toEqual(["Work after watch failure"])
  expect(has(play.find("running"), "task-100")).toBe(true)
  yield* play.tap("project-p")
  expect(has(play.find("tree-p"), "task-3")).toBe(true)
})))

test("check composer: empty and whitespace submits send nothing", () => run(Effect.gen(function*() {
  const fake = seed()
  const play = yield* mount("empty submit", fake.layer)
  yield* play.submit("request")
  yield* play.type("request", " \n\t ")
  yield* play.submit("request")
  yield* play.tap("task-4")
  yield* play.submit("answer")
  yield* play.type("answer", " \n\t ")
  yield* play.tap("send-answer")
  expect(fake.calls.request).toEqual([])
  expect(fake.calls.answer).toEqual([])
})))

test("check composer: a second Submit during an in-flight send does not double-send", () => run(Effect.gen(function*() {
  const fake = seed()
  const gate = yield* Deferred.make<void>()
  const layer = Layer.effect(Talk, Talk.use((talk) => Effect.succeed({
    ...talk,
    request: (text) => talk.request(text).pipe(Effect.tap(() => Deferred.await(gate))),
  }))).pipe(Layer.provideMerge(fake.layer))
  const play = yield* mount("duplicate submit", layer)
  yield* play.type("request", "Send once")
  yield* play.submit("request")
  expect(play.text("send-request")).toBe("Sending…")
  yield* play.submit("request")
  yield* play.tap("send-request")
  expect(fake.calls.request).toEqual(["Send once"])
  yield* Deferred.succeed(gate, undefined)
  yield* play.settle
  expect(play.text("request")).toBe("")
})))

test("check composer: SendFailed preserves answer text/reason; success closes the ask without a watch event", () => run(Effect.gen(function*() {
  const fake = seed()
  const play = yield* mount("failed then successful answer", fake.layer)
  yield* play.tap("task-4")
  fake.failTalk = "permission denied for answer"
  yield* play.type("answer", "Keep this answer")
  yield* play.submit("answer")
  expect(play.text("answer")).toBe("Keep this answer")
  expect(play.text("answer-error")).toBe("Not sent: permission denied for answer")
  fake.failTalk = undefined
  yield* play.submit("answer")
  expect(fake.calls.answer).toEqual([[TaskId.make("4"), "Keep this answer"], [TaskId.make("4"), "Keep this answer"]])
  expect(play.find("answer")).toBeUndefined()
  expect(play.text("thread-result")).toBe("Result: Keep this answer")
  expect(has(play.find("needs-me"), "task-4")).toBe(false)
})))

test("check composer: AnswerSent clears text on the mounted answer Composer", () => run(Effect.gen(function*() {
  const fake = seed()
  const play = record("standalone answer composer", yield* Play.make(Composer, fake.layer, {
    action: { _tag: "Answer", ask: TaskId.make("4") },
    placeholder: "Answer", submitLabel: "Send", fieldId: "answer", buttonId: "send-answer",
  }))
  yield* play.type("answer", "yes")
  yield* play.submit("answer")
  expect(play.text("answer")).toBe("")
  expect(play.text("send-answer")).toBe("Send")
})))

test("check composer: closed asks and non-ask tasks have no answer Composer", () => run(Effect.gen(function*() {
  const fake = seed()
  const play = yield* mount("answer availability", fake.layer)
  yield* play.tap("project-p")
  for (const id of ["5", "2", "3"]) {
    yield* play.tap(`task-${id}`)
    expect(play.find(`thread-${id}`)).toBeDefined()
    expect(play.find("answer")).toBeUndefined()
    expect(play.find("send-answer")).toBeUndefined()
  }
  yield* play.tap("task-4")
  expect(play.find("answer")).toBeDefined()
})))

test("check selection: switching projects clears a selected task from the other project", () => run(Effect.gen(function*() {
  const play = yield* mount("switch project", seed(["p", "q"]).layer)
  yield* play.tap("project-p")
  yield* play.tap("task-3")
  expect(play.find("thread-3")).toBeDefined()
  yield* play.tap("project-q")
  expect(play.find("tree-q")).toBeDefined()
  expect(play.find("thread-3")).toBeUndefined()
  expect(play.find("thread-title")).toBeUndefined()
})))

test("check selection: inbox nav returns to inbox and consistently clears detail", () => run(Effect.gen(function*() {
  const play = yield* mount("inbox nav", seed().layer)
  yield* play.tap("project-p")
  yield* play.tap("task-3")
  yield* play.tap("inbox-nav")
  expect(play.find("inbox")).toBeDefined()
  expect(play.find("tree-p")).toBeUndefined()
  expect(play.find("thread-3")).toBeUndefined()
  yield* play.tap("task-4")
  yield* play.tap("inbox-nav")
  expect(play.find("inbox")).toBeDefined()
  expect(play.find("thread-4")).toBeUndefined()
})))

test("check selection: a removed selected task shows an error/empty state and the program keeps working", () => run(Effect.gen(function*() {
  const fake = seed()
  // The existing fake has no delete API. This overlay removes tasks consistently from every Read verb.
  const removed = new Set<string>()
  const prune = (nodes: ReadonlyArray<TaskTree>): ReadonlyArray<TaskTree> => nodes
    .filter((node) => !removed.has(node.task.id))
    .map((node) => ({ ...node, children: prune(node.children) }))
  const layer = decorateRead(fake, (read) => ({
    ...read,
    inbox: () => read.inbox().pipe(Effect.map((tasks) => tasks.filter((t) => !removed.has(t.id)))),
    requests: () => read.requests().pipe(Effect.map((tasks) => tasks.filter((t) => !removed.has(t.id)))),
    tree: (project) => read.tree(project).pipe(Effect.map(prune)),
    thread: (id) => removed.has(id)
      ? Effect.fail(new BoardError({ operation: "thread", reason: `no task ${id}`, status: 404 }))
      : read.thread(id),
  }))
  const play = yield* mount("removed selected task", layer)
  yield* play.tap("task-4")
  expect(play.find("answer")).toBeDefined()
  removed.add("4")
  fake.push(change("main", "4"))
  yield* play.settle
  expect(has(play.find("needs-me"), "task-4")).toBe(false)
  // Prove the rest of the program still accepts input before inspecting the failed thread.
  yield* play.type("request", "Still responsive")
  yield* play.submit("request")
  expect(fake.calls.request).toEqual(["Still responsive"])
  const detail = play.find("thread-4")
  expect(detail ? textOf(detail) : "Select a task", "Thread after selected task 4 is removed").toMatch(/Could not load:.*no task 4|not found|removed|Select a task/i)
})))

test("check trees: every rendered tree round-trips through JSON unchanged", () => {
  expect(scenes.length).toBeGreaterThan(0)
  for (const scene of scenes) {
    for (const [index, tree] of scene.play.trees().entries()) {
      expect(JSON.parse(JSON.stringify(tree)), `${scene.name} render ${index}`).toStrictEqual(tree)
    }
  }
})

test("check trees: no rendered tree contains duplicate sibling keys", () => {
  const defects = new Set<string>()
  let renders = 0
  for (const scene of scenes) {
    for (const tree of scene.play.trees()) {
      renders++
      for (const parent of walk(tree)) {
        const keys = children(parent).map((node) => node.key)
        const duplicates = [...new Set(keys.filter((key, index) => keys.indexOf(key) !== index))]
        if (duplicates.length > 0) defects.add(`${scene.name}: parent=${parent.key}, duplicate=${duplicates.join(",")}`)
      }
    }
  }
  expect(renders).toBeGreaterThan(0)
  expect([...defects].slice(0, 8), `Duplicate sibling keys across ${renders} rendered trees`).toEqual([])
})
