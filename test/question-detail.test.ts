/**
 * A question waiting on the owner, in full (#12560): the map's [a] and the palette's q:<task> show
 * the whole question, who asks, its task and project, and the thread it came from, scrollable, and
 * answer it from there under a response id.
 */
import { expect, test } from "bun:test"
import { join } from "node:path"
import { Effect } from "effect"
import { Board, Claims, MessageId, Read, Talk } from "@agent-board/protocol"
import type { Answering, OwnerAsk } from "@agent-board/host-rex/map"
import { questionBody, renderQuestion, wrap } from "@agent-board/host-rex/question"
import { pickRow, toOwnerAsks } from "../packages/cli/src/commands/map.ts"
import { type QuestionView, toDetail, viewKey } from "../packages/cli/src/questionView.ts"
import { startBoard } from "./support/protocol-board.ts"

const plain = (lines: ReadonlyArray<string>) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""))

const long = [
  "Two ways to ship the Postgres cutover, and I need you to pick one before the lead goes on:",
  "",
  "1. Cut over tonight: stop the runner, pg_dump the old board, restore into agent_board, start board serve on :8788. " +
  "Risk: a question asked during the ten minutes it is down waits until it is back, and the HQ map shows the read error meanwhile.",
  "2. Run both for a day: the old board stays the source of truth, a mirror copies every write, and we switch when the counts match. " +
  "Risk: more moving parts, and a mirror bug could post twice.",
  "",
  "My recommendation: 1, tonight, because the board is quiet after 22:00 and the backup is tested.",
  "Last line: THE-END-MARKER",
].join("\n")

const ask: OwnerAsk = { task: "12481", project: "agent-board", question: long, at: new Date(0), asker: "lead" }
const thread = [
  { id: "m1", from: "orchestrator", at: new Date(0), text: "assign: cut the board over to Postgres" },
  { id: "m2", from: "lead", at: new Date(1000), text: `❓ ${long}` },
]

test("a long multi-line question renders fully in the detail view: every line, wrapped, with who asks, its task, project and thread", () => {
  const width = 60
  const body = plain(questionBody({ ask, thread }, { width, now: new Date(120_000) }))
  expect(body.slice(0, 2)).toEqual(["❓ #12481 📁 agent-board", "asked by the lead, via the orchestrator · 2m ago"])
  // Every word of the question is there, in order, on lines no wider than the screen; nothing is clipped.
  const words = (text: string) => text.split(/\s+/).filter((w) => w !== "")
  const shown = body.slice(3, body.findIndex((l, i) => i > 3 && l.startsWith("─")))
  expect(words(shown.join(" "))).toEqual(words(long))
  expect(shown).toContain("Last line: THE-END-MARKER")
  expect(shown.filter((l) => l === "")).toHaveLength(2)
  for (const l of body) expect(l.length).toBeLessThanOrEqual(width)
  expect(body.some((l) => l.includes("…"))).toBe(false)
  // Then the thread it came from: each message with who wrote it and its id.
  expect(body).toContain("thread #12481 · agent-board thread 12481")
  expect(body.some((l) => l.startsWith("orchestrator · ") && l.endsWith("· #m1"))).toBe(true)
  expect(body).toContain("  assign: cut the board over to Postgres")

  // A screen shorter than the detail scrolls: page by page, the whole body is seen, and the footer stays.
  const height = 12
  const top = renderQuestion({ ask, thread }, { width, height, now: new Date(120_000), scroll: 0 })
  expect(top.maxScroll).toBeGreaterThan(0)
  for (let scroll = 0; scroll <= top.maxScroll; scroll++) {
    const lines = plain(renderQuestion({ ask, thread }, { width, height, now: new Date(120_000), scroll }).lines)
    expect(lines.length).toBeLessThan(height)
    expect(lines.at(-1)).toBe("↑↓ scroll · pgup/pgdn page · a answer · esc back")
    expect(lines.at(-2)).toContain(`lines ${scroll + 1}-`)
    const room = lines.length - 2
    expect(lines.slice(0, room)).toEqual(body.slice(scroll, scroll + room))
    if (scroll === top.maxScroll) expect(scroll + room).toBe(body.length)
  }
  // Scrolling past the end clamps to the last screen.
  const end = renderQuestion({ ask, thread }, { width, height, now: new Date(0), scroll: 10_000 })
  expect(end.scroll).toBe(end.maxScroll)
})

test("wrap keeps the text's own line breaks and breaks a word longer than a line inside it", () => {
  expect(wrap("ab cd ef\n\nxyz", 5)).toEqual(["ab cd", "ef", "", "xyz"])
  expect(wrap("0123456789", 4)).toEqual(["0123", "4567", "89"])
})

test("the palette's pick of a question opens its detail: the row opens `question <task>`, and the plugin runs that in a new tab", async () => {
  const row = pickRow({ _tag: "Question", ask }, new Date(0))
  expect(row.id).toBe("q:12481")
  expect(row.open).toEqual(["question", "12481"])

  // The Rex plugin itself, under a stand-in `rex`: picking q:12481 opens a tab running `agent-board question 12481`.
  const luajit = Bun.which("luajit") ?? Bun.which("lua")
  if (luajit === null) return
  const plugin = join(import.meta.dir, "..", "packages", "host-rex", "rex", "init.lua")
  const script = `
    local opened
    local actions = {}
    rex = {
      exec = function(argv) return { ok = true, stdout = "rows" } end,
      json = { decode = function() return { { id = "q:12481", title = "❓ #12481", open = { "question", "12481" } }, { id = "map", title = "map" } } end },
      ui = { pick = function() return "q:12481" end, input = function() error("no input prompt: the detail answers") end },
      layout = { block = function(spec) return spec end },
      session = { new_window = function(spec) opened = spec; return {} end },
      action = function(a) actions[a.name] = a end,
      log = function() end,
    }
    dofile(${JSON.stringify(plugin)}).setup({ bin = { "/bin/agent-board" }, commands = false })
    actions.agent_board_needs_you.run()
    print(opened.window_label)
    print(table.concat(opened.layout.options.command, " "))
  `
  const out = Bun.spawnSync([luajit, "-e", script])
  expect(out.stderr.toString()).toBe("")
  expect(out.stdout.toString().trim().split("\n")).toEqual(["❓ #12481", "/bin/agent-board question 12481"])
})

test("answering from the detail posts once, under the response id it showed", async () => {
  const tb = await startBoard(["a"])
  try {
    function runAs<A, E, R>(role: "owner" | "orchestrator" | "lead", effect: Effect.Effect<A, E, R>, task?: string): Promise<A> {
      const layer = tb.as(role, { ...(role === "lead" ? { project: "a" } : {}), ...(task ? { task: task as never } : {}) })
      return Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, E>)
    }
    const root = await tb.request("owner request")
    await runAs("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
    await runAs("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: "w", projects: ["a"] })), root.id)
    const lead = await runAs("orchestrator", Talk.use((t) => t.assign({ to: "lead", project: "a", brief: "lead task" })), root.id)
    await runAs("orchestrator", Talk.use((t) => t.wait()), root.id)
    await runAs("lead", Claims.use((c) => c.next(["lead"], { projects: ["a"] })))
    const q = await runAs("lead", Talk.use((t) => t.ask("staging or prod?\nstaging is safer;\nprod is what the owner asked for.")), lead.id)
    await runAs("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
    await runAs("orchestrator", Talk.use((t) => t.ask("staging or prod, for a?\nstaging is safer;\nprod is what you asked for.")), q.id)

    // The owner picks it: the detail shows it in full, asked by the lead, with its thread.
    const [picked] = toOwnerAsks(await runAs("owner", Read.use((r) => r.questions())))
    expect(picked!.task).toBe(q.id)
    expect(picked!.asker).toBe("lead")
    const detail = toDetail(picked!, await runAs("owner", Read.use((r) => r.thread(q.id))))
    const body = plain(questionBody(detail, { width: 80, now: new Date() }))
    expect(body.slice(3, 6)).toEqual(["staging or prod, for a?", "staging is safer;", "prod is what you asked for."])
    expect(body.some((l) => l.includes("staging or prod?"))).toBe(true)

    // a opens the answer line under a response id, the footer shows it, enter sends the typed text under it.
    const unsent = new Map<string, Answering>()
    let view: QuestionView = { task: q.id, scroll: 0 }
    view = viewKey(view, { name: "a", text: "a", pasting: false }, 10, unsent).view!
    const response = view.answering!.response
    expect(response).toMatch(/^r-/)
    expect(plain(renderQuestion(detail, { width: 80, height: 30, now: new Date(), scroll: 0, answering: view.answering! }).lines))
      .toContain(`response ${response} · enter send · esc cancel`)
    for (const ch of "staging") view = viewKey(view, { name: ch, text: ch, pasting: false }, 10, unsent).view!
    // esc keeps it unsent; a brings back the same id and text.
    view = viewKey(view, { name: "escape", text: "\x1b", pasting: false }, 10, unsent).view!
    expect(view.answering).toBeUndefined()
    view = viewKey(view, { name: "a", text: "a", pasting: false }, 10, unsent).view!
    expect(view.answering).toEqual({ task: q.id, response, text: "staging" })
    view = viewKey(view, { name: "", text: ", then prod", pasting: true }, 10, unsent).view!
    const step = viewKey(view, { name: "return", text: "\r", pasting: false }, 10, unsent)
    expect(step.send).toEqual({ task: q.id, response, text: "staging, then prod" })

    // Sent as `agent-board answer <task> <text> --response <id>` sends it: twice (a retry), it posts once.
    const send = step.send!
    for (let i = 0; i < 2; i++) await runAs("owner", Talk.use((t) => t.answer(send.task, send.text, send.response)))
    const main = await tb.run(Board.use((b) => b.thread(MessageId.make(root.thread))).pipe(Effect.provide(tb.boardAs("owner"))))
    const replies = main.replies.filter((m) => m.labels["ab.response"] === response)
    expect(replies.map((m) => m.text)).toEqual(["staging, then prod"])
    // q or esc closes the detail.
    expect(viewKey({ task: q.id, scroll: 0 }, { name: "q", text: "q", pasting: false }, 10, unsent).view).toBeUndefined()
  } finally {
    tb.close()
  }
})
