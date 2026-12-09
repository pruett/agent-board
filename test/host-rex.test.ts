/**
 * The Rex host and HQ map with `RexCommands` replaced by a fake Rex that keeps sessions, blocks and
 * exits in memory. No test prints an env value.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Host, SessionHandle, SessionSpec } from "@agent-board/runner"
import { boardName, hq, hqLabel, layerNoDeps, postgresName, runnerName, projectLabel, RexCommands, type CommandResult } from "@agent-board/host-rex"
import { changedReports, items, nothingSent, render, snapshot, statusReports, worst } from "@agent-board/host-rex/map"

interface FakeBlock { id: string; label: string; window: string; exit: number | null; status?: string }
interface FakeSession { id: string; label: string; blocks: Array<FakeBlock> }

/** A tiny in-memory Rex: enough of `rex` for the host. */
const fakeRex = (sessions: Array<FakeSession> = []) => {
  const calls: Array<ReadonlyArray<string>> = []
  let n = 0
  const ok = (json: unknown): CommandResult => ({ exitCode: 0, stdout: JSON.stringify(json), stderr: "" })
  const bad: CommandResult = { exitCode: 1, stdout: "", stderr: "not found" }
  const blockById = (id: string) => sessions.flatMap((s) => s.blocks).find((b) => b.id === id)
  const answer = (argv: ReadonlyArray<string>): CommandResult => {
    const a = argv.slice(1)
    if (a[0] === "api" && a[1] === "call") {
      const args = JSON.parse(a[3] ?? "{}")
      // Rex's API takes only a session id here, though its CLI's -s takes a block (task #94).
      if (args.session_id !== undefined && !String(args.session_id).startsWith("session:")) {
        return { exitCode: 1, stdout: "", stderr: `Error: invalid session_id: session ID must start with "session:": "${args.session_id}"` }
      }
      switch (a[2]) {
        case "session.list":
          return ok({ sessions: sessions.map((s) => ({ session_id: s.id, label: s.label })) })
        case "session.view": {
          const s = sessions.find((x) => x.id === args.session_id)
          if (!s) return bad
          const windows = [...new Set(s.blocks.map((b) => b.window))].map((w) => ({
            window_id: `window:${w}`,
            label: w,
            layers: [{ blocks: s.blocks.filter((b) => b.window === w).map((b) => ({ block_id: b.id, label: b.label })) }],
          }))
          return ok({ session_id: s.id, label: s.label, windows })
        }
        case "session.set_label": {
          const x = sessions.find((y) => y.id === args.session_id)
          if (x) x.label = args.label
          return ok({})
        }
        case "session.set_block_label": {
          const b = blockById(args.block_id)
          if (b) b.label = args.label
          return ok({})
        }
        default:
          return ok({})
      }
    }
    if (a[0] === "new") {
      const id = `block:${++n}`
      sessions.push({ id: `session:${n}`, label: a[1]!, blocks: [{ id, label: "", window: a[a.indexOf("--window") + 1]!, exit: null }] })
      return ok({ session_id: `session:${n}`, initial_windows: [{ window_id: `window:${n}`, block_ids: [id] }] })
    }
    if (a[0] === "window" && a[1] === "new") {
      const s = sessions.find((x) => x.id === a[a.indexOf("-s") + 1])!
      const id = `block:${++n}`
      s.blocks.push({ id, label: "", window: a[2]!, exit: null })
      return ok({ window_id: `window:${n}`, block_ids: [id] })
    }
    if (a[0] === "run" && a.includes("--split")) {
      const anchor = a[a.indexOf("-b") + 1]!
      const s = sessions.find((x) => x.blocks.some((b) => b.id === anchor))
      if (!s) return bad
      const at = s.blocks.findIndex((b) => b.id === anchor)
      const id = `block:${++n}`
      const block = { id, label: a[a.indexOf("--label") + 1]!, window: s.blocks[at]!.window, exit: null }
      s.blocks.splice(a[a.indexOf("--split") + 1] === "above" ? at : at + 1, 0, block)
      return ok({ block_ids: [id] })
    }
    if (a[0] === "block" && a[1] === "call") {
      const b = blockById(a[a.indexOf("-b") + 1]!)
      if (!b) return bad
      if (a.at(-1) === "process") return ok({ last_exit: b.exit === null ? null : { exit_code: b.exit } })
      return ok({ records: b.status ? [{ state: b.status, msg: `doing ${b.label}` }] : [] })
    }
    if (a[0] === "block" && a[1] === "close") {
      for (const s of sessions) s.blocks = s.blocks.filter((b) => b.id !== a.at(-1))
      return ok({})
    }
    if (a[0] === "kill") {
      sessions.splice(sessions.findIndex((s) => s.id === a[1]), 1)
      return ok({})
    }
    return ok({})
  }
  const layer = Layer.succeed(RexCommands, RexCommands.of({ run: (argv) => Effect.sync(() => (calls.push(argv), answer(argv))) }))
  return { calls, sessions, layer }
}

const run = <A, E>(fake: ReturnType<typeof fakeRex>, effect: Effect.Effect<A, E, Host>) =>
  Effect.runPromise(effect.pipe(Effect.provide(layerNoDeps({ settleSeconds: 0 }).pipe(Layer.provide(fake.layer)))))

const spec = (role: string, project: string | undefined, task: string) =>
  new SessionSpec({
    name: `${project ?? "orchestrator"}-${task}-${role}`,
    role,
    ...(project === undefined ? {} : { project }),
    cwd: "/work",
    command: ["claude"],
    prompt: "the whole prompt",
    followUp: `## Task ${task}`,
    env: { AGENT_BOARD_ROLE: role, AGENT_BOARD_TASK: task, ...(project === undefined ? {} : { AGENT_BOARD_PROJECT: project }) },
  })

describe("rex host", () => {
  test("a contributor opens its project's Rex session, then later ones open tabs in it", async () => {
    const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [] }])
    const first = await run(fake, Host.use((h) => h.start(spec("implementer", "demo", "12"))))
    const second = await run(fake, Host.use((h) => h.start(spec("reviewer", "demo", "13"))))
    const demo = fake.sessions.find((s) => s.label === projectLabel("demo"))!
    expect(demo.blocks.map((b) => [b.label, b.window])).toEqual([
      ["demo-12-implementer", "🔨 implementer 12"],
      ["demo-13-reviewer", "🔍 reviewer 13"],
    ])
    expect(first.id).toBe(demo.blocks[0]!.id)
    expect(second.where).toContain(`"📁 demo"`)
    const newCall = fake.calls.find((c) => c[1] === "new")!
    expect(newCall.slice(newCall.indexOf("--"))).toEqual(["--", "env", "AGENT_BOARD_ROLE=implementer", "AGENT_BOARD_TASK=12", "AGENT_BOARD_PROJECT=demo", "claude", "the whole prompt"])
  })

  test("a standing lead starts once, then each later task is pasted into it", async () => {
    const fake = fakeRex()
    const first = await run(fake, Host.use((h) => h.start(spec("lead", "demo", "1"))))
    expect(first.id).toBe("ab-lead-demo")
    const lead = fake.sessions[0]!.blocks[0]!
    expect([lead.label, lead.window]).toEqual(["ab-lead-demo", "⭐ lead"])
    await run(fake, Host.use((h) => h.start(spec("lead", "demo", "2"))))
    expect(fake.sessions[0]!.blocks).toHaveLength(1)
    const paste = fake.calls.find((c) => c[3] === "block.event")!
    expect(JSON.parse(paste[4]!).event).toEqual({ type: "paste", payload: { text: "## Task 2" } })
    // The standing session's environment names no task.
    expect(fake.calls.find((c) => c[1] === "new")!.some((x) => x.startsWith("AGENT_BOARD_TASK"))).toBe(false)
  })

  test("status reads the block's process; a gone block has exited", async () => {
    const fake = fakeRex([{ id: "session:1", label: projectLabel("demo"), blocks: [
      { id: "block:a", label: "x", window: "w", exit: null },
      { id: "block:b", label: "y", window: "w", exit: 3 },
    ] }])
    const status = (id: string) => run(fake, Host.use((h) => h.status(new SessionHandle({ host: "rex", id, where: "" }))))
    expect(await status("block:a")).toEqual({ _tag: "Running" })
    expect(await status("block:b")).toEqual({ _tag: "Exited", code: 3 })
    expect(await status("block:gone")).toEqual({ _tag: "Exited", code: -1 })
  })

  test("projects are the 📁 sessions with a live lead; closing one kills its session", async () => {
    const fake = fakeRex([
      { id: "session:1", label: projectLabel("live"), blocks: [{ id: "block:1", label: "ab-lead-live", window: "lead", exit: null }] },
      { id: "session:2", label: projectLabel("dead"), blocks: [{ id: "block:2", label: "ab-lead-dead", window: "lead", exit: 0 }] },
      { id: "session:3", label: "unrelated", blocks: [] },
    ])
    expect(await run(fake, Host.use((h) => h.projects()))).toEqual(["live"])
    await run(fake, Host.use((h) => h.closeProject("live")))
    expect(fake.sessions.map((s) => s.label)).toEqual([projectLabel("dead"), "unrelated"])
  })
})

describe("session ids (#94)", () => {
  const apiArgs = (fake: ReturnType<typeof fakeRex>, method: string) =>
    fake.calls.filter((c) => c[1] === "api" && c[3] === method).map((c) => JSON.parse(c[4]!))

  test("pasting into a standing session, and showing a block name the session that holds the block, not the block", async () => {
    const fake = fakeRex([
      { id: "session:hq", label: hqLabel, blocks: [{ id: "block:o", label: "ab-orchestrator", window: "HQ", exit: null }] },
      { id: "session:d", label: projectLabel("demo"), blocks: [{ id: "block:l", label: "ab-lead-demo", window: "lead", exit: null }] },
    ])
    await run(fake, Host.use((h) => h.start(spec("lead", "demo", "2"))))
    expect(apiArgs(fake, "block.event")).toEqual([{ session_id: "session:d", block_id: "block:l", event: { type: "paste", payload: { text: "## Task 2" } } }])

    await run(fake, Host.use((h) => h.show(new SessionHandle({ host: "rex", id: "ab-orchestrator", where: "" }))))
    expect(apiArgs(fake, "session.focus_block")).toEqual([{ session_id: "session:hq", block_id: "block:o" }])
  })

  test("a block id in session_id fails as Rex fails it", async () => {
    const fake = fakeRex([{ id: "session:d", label: projectLabel("demo"), blocks: [{ id: "block:l", label: "ab-lead-demo", window: "lead", exit: null }] }])
    const out = await Effect.runPromise(RexCommands.use((r) => r.run(["rex", "api", "call", "block.event", JSON.stringify({ session_id: "block:l", block_id: "block:l", event: { type: "paste" } })])).pipe(Effect.provide(fake.layer)))
    expect(out.exitCode).toBe(1)
    expect(out.stderr).toContain(`session ID must start with "session:"`)
  })
})

describe("renamed sessions", () => {
  test("an agent renaming HQ or a project's session gets its name back, and the host still finds it", async () => {
    const fake = fakeRex([
      { id: "session:hq", label: "sup-5284-club-reorder", blocks: [{ id: "block:o", label: "ab-orchestrator", window: "HQ", exit: null }] },
      { id: "session:d", label: "fix-the-thing", blocks: [{ id: "block:l", label: "ab-lead-demo", window: "lead", exit: null }] },
    ])
    expect(await run(fake, Host.use((h) => h.projects()))).toEqual(["demo"])
    expect(fake.sessions.map((s) => s.label)).toEqual([hqLabel, projectLabel("demo")])
    // A standing orchestrator in a renamed HQ is found, not started a second time.
    fake.sessions[0]!.label = "renamed-again"
    await run(fake, Host.use((h) => h.start(spec("orchestrator", undefined, "7"))))
    expect(fake.sessions).toHaveLength(2)
    expect(fake.calls.some((c) => c[3] === "block.event")).toBe(true)
  })
})

describe("needs you", () => {
  test("questions first, then blocked agents, then failed ones; idle and working agents never", () => {
    const agent = (blockId: string, state: string, role = "implementer") => ({ blockId, role, task: "1", alive: true, status: { state, msg: `${state} msg` } })
    const list = items({
      hqContributors: [],
      projects: [{ project: "demo", sessionId: "s", lead: agent("l", "working", "lead"), contributors: [agent("e", "error"), agent("b", "blocked")] }],
      questions: [{ task: "94", project: "demo", question: "accept the recommendations?", at: new Date(0) }],
    })
    expect(list.map((i) => (i._tag === "Question" ? `q${i.ask.task}` : i.agent.blockId))).toEqual(["q94", "b", "e"])
    const snap = {
      hqContributors: [],
      projects: [{ project: "demo", sessionId: "s", lead: agent("l", "working", "lead"), contributors: [agent("e", "error"), agent("b", "blocked")] }],
      questions: [{ task: "94", project: "demo", question: "accept the recommendations?", at: new Date(0) }],
    }
    const answering = { task: "94", response: "r-0001", text: "yes" }
    const text = render(snap, { width: 80, frame: 0, now: new Date(3_600_000), answering })
      .join("\n").replace(/\x1b\[[0-9;]*m/g, "")
    expect(text).toContain("📥 needs you (3)")
    expect(text).toContain("[a] ❓ #94 📁 demo · 1h")
    expect(text).toContain("[b] 🔨 implementer 1 📁 demo ▲ blocked")
    expect(text).toContain("answer #94 › yes")
    expect(text).toContain("response r-0001")
  })
})

describe("hq map", () => {
  test("snapshot and render: the orchestrator over each project's lead and contributors", async () => {
    const fake = fakeRex([
      { id: "session:hq", label: hqLabel, blocks: [
        { id: "block:o", label: "ab-orchestrator", window: "🧭 HQ", exit: null, status: "idle" },
        { id: "block:m", label: "ab-map", window: "🧭 HQ", exit: null },
      ] },
      { id: "session:d", label: projectLabel("demo"), blocks: [
        { id: "block:l", label: "ab-lead-demo", window: "⭐ lead", exit: null, status: "working" },
        { id: "block:i", label: "demo-12-implementer", window: "🔨 implementer 12", exit: null, status: "blocked" },
      ] },
    ])
    const snap = await Effect.runPromise(snapshot.pipe(Effect.provide(fake.layer)))
    expect(snap.orchestrator?.status?.state).toBe("idle")
    expect(snap.projects).toHaveLength(1)
    expect(snap.projects[0]!.contributors[0]).toMatchObject({ role: "implementer", task: "12" })
    const text = render(snap, { width: 100, frame: 0, now: new Date(0) }).join("\n").replace(/\x1b\[[0-9;]*m/g, "")
    expect(text).toContain("📁 demo")
    expect(text).toContain("▲ blocked")
    expect(text).toContain("doing demo-12-implementer")

    const { reports, ids } = statusReports(snap, new Set(["old"]))
    expect([...ids]).toEqual(["demo"])
    expect(reports[0]).toStartWith("\x1b]7501;id=demo:state=blocked:")
    expect(reports[1]).toBe("\x1b]7501;id=old:state=clear\x1b\\")
    expect(reports[2]).toStartWith("\x1b]7501;state=blocked:app=agent-board:")
  })

  test("HQ's own panes (map, board serve, the Postgres log) are not agents on the map", async () => {
    const fake = fakeRex([
      { id: "session:hq", label: hqLabel, blocks: [
        { id: "block:o", label: "ab-orchestrator", window: "🧭 HQ", exit: null, status: "idle" },
        { id: "block:m", label: "ab-map", window: "🧭 HQ", exit: null },
        { id: "block:r", label: "ab-runner", window: "logs", exit: null },
        { id: "block:b", label: "ab-board", window: "logs", exit: null },
        { id: "block:p", label: "ab-postgres", window: "logs", exit: null },
      ] },
    ])
    const snap = await Effect.runPromise(snapshot.pipe(Effect.provide(fake.layer)))
    expect(snap.runner?.blockId).toBe("block:r")
    expect(snap.hqContributors).toEqual([])
  })

  test("questions waiting on the owner come first, flag their project, and each reports its own blocked record", () => {
    const snap = {
      hqContributors: [],
      projects: [{ project: "demo", sessionId: "session:d", contributors: [] }],
      questions: [{ task: "412", project: "demo", question: "staging or prod?", at: new Date(0) }],
    }
    const text = render(snap, { width: 80, frame: 0, now: new Date(120_000) }).join("\n").replace(/\x1b\[[0-9;]*m/g, "")
    expect(text.indexOf("📥 needs you (1)")).toBeLessThan(text.indexOf("orchestrator"))
    expect(text).toContain("[a] ❓ #412 📁 demo · 2m")
    expect(text).toContain("staging or prod?")
    expect(text).toMatch(/📁 demo .*❓ 1/)
    const { reports, ids } = statusReports(snap, new Set())
    expect(reports[0]).toStartWith("\x1b]7501;id=demo:state=idle:")
    expect(reports[1]).toStartWith("\x1b]7501;id=ask-412:state=blocked:kind=question:app=agent-board:")
    expect(reports.at(-1)).toStartWith("\x1b]7501;state=idle:app=agent-board:")
    // Answered, the question's record is cleared.
    const after = statusReports({ ...snap, questions: [] }, ids).reports
    expect(after).toContain("\x1b]7501;id=ask-412:state=clear\x1b\\")
  })

  test("the map sends Rex the same reports once, and again only when they change", () => {
    const snap = (state: string) => ({
      hqContributors: [],
      projects: [{ project: "demo", sessionId: "session:d", lead: { blockId: "block:l", role: "lead", alive: true, status: { state } }, contributors: [] }],
    })
    const first = changedReports(snap("done"), nothingSent)
    expect(first.send).toContain("id=demo:state=done")
    const same = changedReports(snap("done"), first.sent)
    expect(same.send).toBe("")
    expect([...same.sent.ids]).toEqual(["demo"])
    const changed = changedReports(snap("working"), same.sent)
    expect(changed.send).toContain("id=demo:state=working")
    // A project that is gone is cleared once, then nothing more is sent.
    const gone = changedReports({ hqContributors: [], projects: [] }, changed.sent)
    expect(gone.send).toContain("id=demo:state=clear")
    expect([...gone.sent.ids]).toEqual([])
    const after = changedReports({ hqContributors: [], projects: [] }, gone.sent)
    expect(after.send).toBe("")
  })

  test("worst picks the state that most needs a person", () => {
    expect(worst(["idle", "working", "blocked"])).toBe("blocked")
    expect(worst(["idle", "done"])).toBe("done")
    expect(worst([])).toBe("idle")
  })
})

describe("HQ's logs tab (#11028)", () => {
  const panes = [runnerName, boardName, postgresName].map((name) => ({ name, cwd: "/home", argv: ["run", name] }))
  const orchestrator = { id: "block:o", label: "ab-orchestrator", window: "🧭 HQ", exit: null }
  const logs = (fake: ReturnType<typeof fakeRex>) =>
    Effect.runPromise(Effect.gen(function*() {
      const h = yield* hq
      return yield* h.logs("block:o", panes)
    }).pipe(Effect.provide(fake.layer)))
  const tabOf = (fake: ReturnType<typeof fakeRex>, window: string) =>
    fake.sessions[0]!.blocks.filter((b) => b.window === window).map((b) => b.label)
  const creates = (fake: ReturnType<typeof fakeRex>) =>
    fake.calls.filter((c) => c[1] === "run" || (c[1] === "window" && c[2] === "new"))

  test("no logs tab: one tab with ab-board, ab-postgres, ab-runner top to bottom", async () => {
    const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [{ ...orchestrator }] }])
    const out = await logs(fake)
    expect(tabOf(fake, "logs")).toEqual([boardName, postgresName, runnerName])
    expect(fake.calls.filter((c) => c[1] === "window" && c[2] === "new")).toHaveLength(1)
    expect(out.every((p) => p.started)).toBe(true)
  })

  test("a logs tab with only ab-runner: board and postgres are added above it, no second tab", async () => {
    const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
      { ...orchestrator },
      { id: "block:r", label: runnerName, window: "logs", exit: null },
    ] }])
    const out = await logs(fake)
    expect(tabOf(fake, "logs")).toEqual([boardName, postgresName, runnerName])
    expect(fake.calls.some((c) => c[1] === "window" && c[2] === "new")).toBe(false)
    expect(out.find((p) => p.name === runnerName)).toEqual({ name: runnerName, blockId: "block:r", started: false })
  })

  test("all three live: up creates no pane", async () => {
    const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
      { ...orchestrator },
      { id: "block:b", label: boardName, window: "logs", exit: null },
      { id: "block:p", label: postgresName, window: "logs", exit: null },
      { id: "block:r", label: runnerName, window: "logs", exit: null },
    ] }])
    const out = await logs(fake)
    expect(creates(fake)).toEqual([])
    expect(out.map((p) => p.started)).toEqual([false, false, false])
  })

  test("an ab-runner in a different tab is left alone and not duplicated", async () => {
    const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
      { ...orchestrator },
      { id: "block:r", label: runnerName, window: "old", exit: null },
      { id: "block:b", label: boardName, window: "logs", exit: null },
    ] }])
    await logs(fake)
    expect(tabOf(fake, "old")).toEqual([runnerName])
    expect(tabOf(fake, "logs")).toEqual([boardName, postgresName])
    expect(fake.sessions[0]!.blocks.filter((b) => b.label === runnerName)).toHaveLength(1)
    expect(fake.calls.some((c) => c[1] === "window" && c[2] === "new")).toBe(false)
  })

  test("dead ab-runner alone in the logs tab: up restarts all three in one logs tab", async () => {
    const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
      { ...orchestrator },
      { id: "block:r", label: runnerName, window: "logs", exit: 1 },
    ] }])
    const out = await logs(fake)
    expect(tabOf(fake, "logs")).toEqual([boardName, postgresName, runnerName])
    expect(fake.sessions[0]!.blocks.some((b) => b.id === "block:r")).toBe(false)
    expect(fake.calls.filter((c) => c[1] === "window" && c[2] === "new")).toHaveLength(1)
    expect(out.every((p) => p.started)).toBe(true)
  })

  test("all three dead: restarted in one logs tab", async () => {
    const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
      { ...orchestrator },
      { id: "block:b", label: boardName, window: "logs", exit: 1 },
      { id: "block:p", label: postgresName, window: "logs", exit: 1 },
      { id: "block:r", label: runnerName, window: "logs", exit: 1 },
    ] }])
    const out = await logs(fake)
    expect(tabOf(fake, "logs")).toEqual([boardName, postgresName, runnerName])
    expect(fake.sessions[0]!.blocks.filter((b) => ["block:b", "block:p", "block:r"].includes(b.id))).toEqual([])
    expect(fake.calls.filter((c) => c[1] === "window" && c[2] === "new")).toHaveLength(1)
    expect(out.every((p) => p.started)).toBe(true)
  })

  test("dead ab-runner beside a live ab-board: only the runner is restarted, below ab-postgres", async () => {
    const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
      { ...orchestrator },
      { id: "block:b", label: boardName, window: "logs", exit: null },
      { id: "block:p", label: postgresName, window: "logs", exit: null },
      { id: "block:r", label: runnerName, window: "logs", exit: 1 },
    ] }])
    const out = await logs(fake)
    expect(tabOf(fake, "logs")).toEqual([boardName, postgresName, runnerName])
    expect(fake.sessions[0]!.blocks.some((b) => b.id === "block:r")).toBe(false)
    expect(out.map((p) => [p.name, p.started])).toEqual([[boardName, false], [postgresName, false], [runnerName, true]])
    const split = creates(fake)
    expect(split).toHaveLength(1)
    expect(split[0]!.slice(1, 7)).toEqual(["run", "-s", "block:p", "-b", "block:p", "--split"])
    expect(split[0]![7]).toBe("below")
  })
})
