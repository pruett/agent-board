import { expect, test } from "bun:test"
import { TaskId } from "@agent-board/protocol"
import { Shell, ShellParts } from "@agent-board/ui-app"
import { type Node, Play } from "@agent-board/ui-runtime"
import { Effect } from "effect"
import { change, makeFake, task } from "./support/fake-protocol.ts"

const children = (node: Node): ReadonlyArray<Node> =>
  node.kind === "stack" || node.kind === "list" || node.kind === "row"
    ? node.children
    : node.kind === "split"
    ? [node.sidebar, node.main, ...(node.detail ? [node.detail] : [])]
    : []

/** Every text in a subtree, joined: what a reader of that part of the screen sees. */
const textOf = (node: Node | undefined): string => {
  if (!node) return ""
  const own = node.kind === "text" || node.kind === "badge" || node.kind === "empty" ? node.text : node.kind === "button" ? node.label : ""
  return [own, ...children(node).map(textOf)].filter((s) => s !== "").join(" ")
}

const has = (node: Node | undefined, testId: string): boolean =>
  !!node && (("testId" in node && node.testId === testId) || children(node).some((c) => has(c, testId)))

/** The scene: a request in main being worked in p, a lead's ask for the owner, and a finished request whose work in p completed. */
const seeded = () => {
  const fake = makeFake({ projects: ["p"] })
  fake.seed({
    tasks: [
      task({ id: "1", kind: "request", for: "orchestrator", from: "owner", brief: "Add retry to the export job" }),
      task({ id: "2", kind: "assign", for: "lead", from: "orchestrator", brief: "Retry in p", state: "claimed", project: "p", parent: "1" }),
      task({ id: "3", kind: "ask", for: "owner", from: "lead", brief: "Which DB: pg or d1?", project: "p", parent: "2", channel: "main" }),
      task({ id: "4", kind: "request", for: "orchestrator", from: "owner", brief: "Fix login", state: "completed", result: "Login fixed in p." }),
      task({ id: "5", kind: "assign", for: "lead", from: "orchestrator", brief: "Fix login in p", state: "completed", project: "p", parent: "4", result: "done" }),
    ],
    threads: { "3": ["Which DB: pg or d1?"] },
  })
  return fake
}

test("Shell over the fake: the three inbox places, the tree, answering, requesting, and live changes", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const fake = seeded()
    const play = yield* Play.make(Shell, fake.layer)

    expect(play.text("title")).toBe("Agent Board")
    expect(has(play.find("projects"), "project-p")).toBe(true)

    // Needs me holds the ask; Running holds the open request and names p; Finished holds the closed one with its result.
    expect(has(play.find("needs-me"), "task-3")).toBe(true)
    expect(play.text("needs-me-title")).toBe("Needs me (1)")
    expect(has(play.find("running"), "task-1")).toBe(true)
    expect(play.text("where-1")).toBe("→ p · lead claimed")
    expect(has(play.find("finished"), "task-4")).toBe(true)
    expect(has(play.find("running"), "task-4")).toBe(false)
    expect(textOf(play.find("task-4"))).toContain("Login fixed in p.")

    // The completed task is in p's tree.
    yield* play.tap("project-p")
    expect(has(play.find("tree-p"), "task-5")).toBe(true)
    expect(has(play.find("tree-p"), "task-2")).toBe(true)
    yield* play.tap("inbox-nav")
    expect(play.find("needs-me")).toBeDefined()

    // Open the ask, answer it.
    yield* play.tap("task-3")
    expect(textOf(play.find("thread-3"))).toContain("Which DB: pg or d1?")
    yield* play.type("answer", "pg")
    expect(play.text("answer")).toBe("pg")
    yield* play.tap("send-answer")
    expect(fake.calls.answer).toEqual([[TaskId.make("3"), "pg"]])

    // The board's event arrives; the ask is gone from Needs me with no other action.
    fake.push(change("main", "3"))
    yield* play.adjust(ShellParts.quiet)
    expect(has(play.find("needs-me"), "task-3")).toBe(false)
    expect(play.text("needs-me-title")).toBe("Needs me (0)")

    // A new request.
    yield* play.type("request", "Export to CSV")
    yield* play.tap("send-request")
    expect(fake.calls.request).toEqual(["Export to CSV"])
    expect(play.text("request")).toBe("")
    expect(has(play.find("running"), "task-100")).toBe(true)

    // When the open request closes on the board, it moves to Finished.
    fake.update("1", { state: "completed" })
    fake.push(change("main", "1"))
    yield* play.adjust(ShellParts.quiet)
    expect(has(play.find("finished"), "task-1")).toBe(true)
    expect(has(play.find("running"), "task-1")).toBe(false)

    // A task created on the board appears in the open tree.
    yield* play.tap("project-p")
    expect(has(play.find("tree-p"), "task-6")).toBe(false)
    fake.seed({ tasks: [task({ id: "6", kind: "assign", for: "implementer", from: "lead", brief: "Write the retry", project: "p", parent: "2" })] })
    fake.push(change("p/p/work", "6"))
    yield* play.adjust(ShellParts.quiet)
    expect(has(play.find("tree-p"), "task-6")).toBe(true)
  }))))

test("a refused send keeps the text and shows the reason", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const fake = seeded()
    fake.failTalk = "the board said no"
    const play = yield* Play.make(Shell, fake.layer)
    yield* play.type("request", "Do a thing")
    yield* play.tap("send-request")
    expect(play.text("request")).toBe("Do a thing")
    expect(play.text("request-error")).toBe("Not sent: the board said no")
  }))))

test("a project the live feed names joins the sidebar", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const fake = seeded()
    const play = yield* Play.make(Shell, fake.layer)
    expect(play.find("project-q")).toBeUndefined()
    fake.push(change("p/q", "9"))
    yield* play.adjust(ShellParts.quiet)
    expect(play.find("project-q")).toBeDefined()
  }))))
