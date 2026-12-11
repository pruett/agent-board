/**
 * Board documents: a project's PRD and the org rules doc. Versions in the context history, the
 * stale-write refusal, the notice to running tasks, `remember` into the Log, Jev's project lines,
 * the gateway's actions and the CLI's commands.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Exit, Option } from "effect"
import {
  appendToSection,
  Board,
  Claims,
  docSection,
  Entries,
  openProject,
  prdGoal,
  prdTicket,
  projectLine,
  type Role,
  type Scope,
  Talk,
  type TaskId,
} from "@agent-board/protocol"
import { openProjects, request as jevRequest } from "../packages/cli/src/jev.ts"
import { templateMeanings } from "./support/config-folder.ts"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"
import { sessionOf, World } from "./support/cli-world.ts"

const PRD = `# PRD: export retries

## Source *

Owner request #4211, Linear SUP-88.

## Goal *

Make the nightly export retry failed uploads.
Second line of the goal.

## Decisions *

- Retry 3 times.

## Log
`

describe("documents: parsing", () => {
  test("a section's body, by heading or by a `Name:` line; none when missing", () => {
    expect(docSection(PRD, "Goal")).toBe("Make the nightly export retry failed uploads.\nSecond line of the goal.")
    expect(docSection(PRD, "goal")).toBe(docSection(PRD, "Goal"))
    expect(docSection("Goal: ship it\nSource: #12", "Source")).toBe("#12")
    expect(docSection(PRD, "Unknowns")).toBeUndefined()
    expect(docSection(PRD, "Log")).toBeUndefined()
  })

  test("the goal is the Goal section's first line; the ticket is the Source's ticket-like id", () => {
    expect(prdGoal(PRD)).toBe("Make the nightly export retry failed uploads.")
    expect(prdTicket(PRD)).toBe("SUP-88")
    expect(prdTicket("## Source\n\nthe owner's thread #4211\n")).toBe("#4211")
    expect(prdTicket("## Source\n\na chat with the owner\n")).toBe("a chat with the owner")
    expect(prdGoal("")).toBeUndefined()
  })

  test("appending lands at the end of the section, before the next one; a missing section is added", () => {
    const decided = appendToSection(PRD, "Decisions", "- Back off 2 s.")
    expect(docSection(decided, "Decisions")).toBe("- Retry 3 times.\n- Back off 2 s.")
    expect(docSection(decided, "Log")).toBeUndefined()
    const logged = appendToSection(decided, "Log", "- lead: first")
    expect(docSection(logged, "Log")).toBe("- lead: first")
    expect(docSection(appendToSection(logged, "Log", "- lead: second"), "Log")).toBe("- lead: first\n- lead: second")
    const fresh = appendToSection("", "Log", "- one")
    expect(fresh).toBe("## Log\n\n- one\n")
    expect(docSection(appendToSection(PRD, "Unknowns", "- which bucket?"), "Unknowns")).toBe("- which bucket?")
  })

  test("Jev's project line: name: goal · ticket, the name alone without a PRD", () => {
    expect(projectLine(openProject("export", PRD))).toBe("export: Make the nightly export retry failed uploads. · SUP-88")
    expect(projectLine(openProject("bare", ""))).toBe("bare")
    expect(projectLine(openProject("goal-only", "## Goal\n\nShip it\n"))).toBe("goal-only: Ship it")
  })

  test("Jev's request lists each open project as its line; the project choice is still by name", () => {
    const body = jevRequest("retry the export", [openProject("export", PRD), { name: "bare" }], templateMeanings)
    expect(body.state.projects).toEqual(["export: Make the nightly export retry failed uploads. · SUP-88", "bare"])
    expect(Object.keys(body.questions.project?.criteria ?? {})).toEqual(["export", "bare"])
    expect(jevRequest("x", ["plain"], templateMeanings).state.projects).toEqual(["plain"])
  })
})

describe("documents: on the board", () => {
  const P = "docs"
  const OTHER = "docs-other"
  let tb: TestBoard
  beforeAll(async () => { tb = await startBoard([P, OTHER]) })
  afterAll(() => tb.close())

  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
    Effect.runPromise(
      effect.pipe(Effect.provide(tb.as(role, { project: role === "owner" || role === "orchestrator" ? undefined : P, ...opts }))) as Effect.Effect<A, E>,
    )
  const entries = <A, E>(role: Role, f: (e: Entries["Service"]) => Effect.Effect<A, E>, opts: { project?: string } = {}) =>
    as(role, Entries.use(f), opts)
  const prd: Scope = { project: P }

  /** A lead task in `project`, claimed: a running task there. */
  const runningLead = async (project: string) => {
    const request = await tb.request(`work in ${project}`)
    const orch = await as("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
    if (Option.isNone(orch)) throw new Error("no orchestrator task")
    await as("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: "x", projects: [project] })), { task: request.id })
    const lead = await as("orchestrator", Talk.use((t) => t.assign({ to: "lead", brief: `lead in ${project}`, project })), { task: request.id })
    await as("orchestrator", Talk.use((t) => t.wait()), { task: request.id })
    const claimed = await as("lead", Claims.use((c) => c.next(["lead"], { projects: [project] })), { project })
    if (Option.isNone(claimed) || claimed.value.task.id !== lead.id) throw new Error("the lead's task was not claimed")
    return lead.id
  }

  const repliesOf = (id: TaskId) => as("owner", Board.use((b) => b.thread(id))).then((t) => t.replies)

  test("each write is a new version in the context history; show gives the current one", async () => {
    expect(await entries("lead", (e) => e.doc(prd))).toMatchObject({ key: "prd", version: 0, text: "" })
    const one = await entries("lead", (e) => e.docUpdate(prd, PRD, 0, "first draft"))
    expect(one).toMatchObject({ key: "prd", from: 0, to: 1 })
    const edited = PRD.replace("Retry 3 times.", "Retry 5 times.")
    await entries("lead", (e) => e.docUpdate(prd, edited, 1, "five retries"))
    const now = await entries("implementer", (e) => e.doc(prd))
    expect(now).toMatchObject({ version: 2, text: edited })
    expect(Option.getOrNull(now.by)).toBe("lead")
    const history = await entries("lead", (e) => e.history(prd, "prd"))
    expect(history.map((v) => (v.kind === "doc" ? v.text : ""))).toEqual([PRD, edited])
    // context show lists it as a document, not a note.
    expect(await entries("lead", (e) => e.show(prd))).toContainEqual({ kind: "doc", key: "prd", text: edited, from: prd })
  })

  test("a write on a version that is no longer current is refused, saying to re-read; nothing is written", async () => {
    const before = await entries("lead", (e) => e.doc(prd))
    const stale = await as("lead", Entries.use((e) => Effect.exit(e.docUpdate(prd, "stale text", before.version - 1, "late"))))
    const error = Option.getOrThrow(Exit.findErrorOption(stale))
    expect(error).toMatchObject({ _tag: "StaleVersion", doc: "prd", read: before.version - 1, current: before.version })
    expect(error._tag === "StaleVersion" && error.reason).toMatch(/re-read it \(prd show\)/)
    const ahead = await as("lead", Entries.use((e) => Effect.exit(e.docAppend(prd, "Log", "- x", before.version + 1))))
    expect(Option.getOrThrow(Exit.findErrorOption(ahead))).toMatchObject({ _tag: "StaleVersion" })
    expect(await entries("lead", (e) => e.doc(prd))).toMatchObject({ version: before.version, text: before.text })
  })

  test("two writers on the same version: one lands, the other is refused", async () => {
    const before = await entries("lead", (e) => e.doc(prd))
    const [a, b] = await Promise.all([
      as("lead", Entries.use((e) => Effect.exit(e.docUpdate(prd, `${before.text}\nA`, before.version, "a")))),
      as("orchestrator", Entries.use((e) => Effect.exit(e.docUpdate(prd, `${before.text}\nB`, before.version, "b")))),
    ])
    expect([a, b].filter(Exit.isSuccess)).toHaveLength(1)
    expect(Option.getOrThrow(Exit.findErrorOption([a, b].find(Exit.isFailure)!))).toMatchObject({ _tag: "StaleVersion" })
    expect((await entries("lead", (e) => e.doc(prd))).version).toBe(before.version + 1)
  })

  test("a PRD write tells each running task in the project: PRD v<n> → v<n+1>: <reason>; other projects hear nothing", async () => {
    const lead = await runningLead(P)
    const elsewhere = await runningLead(OTHER)
    const before = await entries("lead", (e) => e.doc(prd))
    const w = await entries("lead", (e) => e.docUpdate(prd, `${before.text}\nmore`, before.version, "scope narrowed"))
    expect(w.notified).toEqual([lead])
    const notice = (await repliesOf(lead)).at(-1)!
    expect(notice.text).toBe(`PRD v${before.version} → v${before.version + 1}: scope narrowed`)
    expect(notice.labels["ab.notice"]).toBe("prd")
    expect((await repliesOf(elsewhere)).some((m) => m.text.startsWith("PRD v"))).toBe(false)

    // The rules doc tells running tasks in every project.
    const rules = await entries("owner", (e) => e.doc("org"))
    const r = await entries("owner", (e) => e.docUpdate("org", "## Rules\n\n- Branch per task.\n", rules.version, "branch rule"))
    expect([...r.notified].sort()).toEqual([lead, elsewhere].sort())
    expect((await repliesOf(elsewhere)).at(-1)!.text).toBe(`Rules v${rules.version} → v${rules.version + 1}: branch rule`)
  })

  test("remember (docLog) appends to the Log on the current version, for every role; a contributor can't replace the PRD", async () => {
    const before = await entries("lead", (e) => e.doc(prd))
    const w = await entries("implementer", (e) => e.docLog(prd, "the tests need bun --no-env-file"))
    expect(w).toMatchObject({ from: before.version, to: before.version + 1 })
    expect(docSection((await entries("lead", (e) => e.doc(prd))).text, "Log")).toContain("- implementer: the tests need bun --no-env-file")
    const refused = await as("implementer", Entries.use((e) => Effect.exit(e.docUpdate(prd, "mine now", w.to, "x"))))
    expect(Option.getOrThrow(Exit.findErrorOption(refused))).toMatchObject({ _tag: "NotAllowed", role: "implementer" })

    await entries("owner", (e) => e.docLog("org", "Never test against the production bucket."))
    expect(docSection((await entries("owner", (e) => e.doc("org"))).text, "Log")).toBe("- owner: Never test against the production bucket.")
  })

  test("each request in a project has its own PRD: writing B's leaves A's and the project's unchanged (A1)", async () => {
    const a = await tb.request(`request A in ${P}`)
    const b = await tb.request(`request B in ${P}`)
    const prdA: Scope = { project: P, request: a.id }
    const prdB: Scope = { project: P, request: b.id }
    const project = await entries("lead", (e) => e.doc(prd))
    expect(await entries("lead", (e) => e.doc(prdA))).toMatchObject({ key: `prd:${a.id}`, version: 0, text: "" })
    await entries("lead", (e) => e.docUpdate(prdA, PRD, 0, "A's plan"))
    const before = await entries("lead", (e) => e.doc(prdA))

    const textB = PRD.replace("nightly export", "weekly import")
    expect(await entries("lead", (e) => e.docUpdate(prdB, textB, 0, "B's plan"))).toMatchObject({ key: `prd:${b.id}`, from: 0, to: 1 })
    await entries("implementer", (e) => e.docLog(prdB, "B only"))
    const after = await entries("lead", (e) => e.doc(prdA))
    expect(after).toMatchObject({ key: `prd:${a.id}`, version: before.version, text: PRD })
    expect(await entries("lead", (e) => e.doc(prdB))).toMatchObject({ version: 2 })
    expect(await entries("lead", (e) => e.doc(prd))).toMatchObject({ version: project.version, text: project.text })
    expect(await entries("lead", (e) => e.history(prdB, `prd:${b.id}`))).toHaveLength(2)

    // A stale write names the request's own show command.
    const stale = await as("lead", Entries.use((e) => Effect.exit(e.docUpdate(prdB, "late", 0, "late"))))
    expect(Option.getOrThrow(Exit.findErrorOption(stale))).toMatchObject({ _tag: "StaleVersion", doc: `prd:${b.id}` })
    expect(JSON.stringify(stale)).toContain(`re-read it (prd show --request ${b.id})`)
  })

  test("Jev's open projects: each with its PRD's goal and ticket; a project without a PRD by name", async () => {
    await entries("owner", (e) => e.makeProject(P))
    await entries("owner", (e) => e.makeProject("no-prd"))
    const fresh: Scope = { project: P }
    const current = await entries("lead", (e) => e.doc(fresh))
    await entries("lead", (e) => e.docUpdate(fresh, PRD, current.version, "reset"))
    const open = await as("orchestrator", openProjects)
    expect(open.map(projectLine)).toEqual(expect.arrayContaining([
      `${P}: Make the nightly export retry failed uploads. · SUP-88`,
      "no-prd",
    ]))
  })
})

describe("documents: the CLI", () => {
  const w = new World("prd", { roles: "orchestrator,lead,implementer", projects: ["demo"] })
  beforeAll(async () => { await w.setup() })
  afterAll(() => w.close())

  test("prd show, update and append name the version; a stale one is refused saying to re-read", async () => {
    const shown = JSON.parse(await w.ok(["prd", "show", "--project", "demo", "--json"]))
    expect(shown).toMatchObject({ project: "demo", doc: "prd", version: 0, text: "" })
    const file = join(w.dir, "prd.md")
    writeFileSync(file, PRD)
    expect(await w.ok(["prd", "update", "--project", "demo", "--reason", "first draft", "--file", file, "--version", "0"]))
      .toContain("PRD of demo v0 → v1")
    const plain = await w.ab(["prd", "show", "--project", "demo"])
    expect(plain.stdout).toBe(`${PRD.trimEnd()}\n`)
    expect(plain.stderr).toContain("v1")

    const stale = await w.ab(["prd", "update", "--project", "demo", "--reason", "late", "--file", file, "--version", "0"])
    expect(stale.code).toBe(1)
    expect(stale.stderr).toContain("re-read it (prd show)")

    const appended = JSON.parse(await w.ok(["prd", "append", "--project", "demo", "--version", "1", "--json", "Decisions", "Back off 2 s."]))
    expect(appended).toMatchObject({ doc: "prd", from: 1, version: 2 })
    const history = JSON.parse(await w.ok(["context", "history", "prd", "--project", "demo", "--json"]))
    expect(history).toHaveLength(2)
  })

  test("prd show|update --request: one request's PRD, apart from the project's and another request's (A1)", async () => {
    const a = await w.request("request A")
    const b = await w.request("request B")
    const file = join(w.dir, "prd-a.md")
    writeFileSync(file, PRD)
    expect(await w.ok(["prd", "update", "--project", "demo", "--request", a, "--reason", "A's plan", "--file", file, "--version", "0"]))
      .toContain(`PRD of request #${a} in demo v0 → v1`)
    const showA = () => w.ok(["prd", "show", "--project", "demo", "--request", a])
    const before = await showA()
    const project = await w.ok(["prd", "show", "--project", "demo"])

    const fileB = join(w.dir, "prd-b.md")
    writeFileSync(fileB, PRD.replace("nightly export", "weekly import"))
    await w.ok(["prd", "update", "--project", "demo", "--request", b, "--reason", "B's plan", "--file", fileB, "--version", "0"])
    expect(await showA()).toBe(before)
    expect(before).toContain("nightly export")
    expect(await w.ok(["prd", "show", "--project", "demo", "--request", b])).toContain("weekly import")
    expect(await w.ok(["prd", "show", "--project", "demo"])).toBe(project)
    expect(JSON.parse(await w.ok(["prd", "show", "--project", "demo", "--request", b, "--json"])))
      .toMatchObject({ project: "demo", request: b, doc: `prd:${b}`, version: 1 })
  })

  test("remember in a project goes to its PRD's Log; in the org to the rules doc's; --role keeps a note", async () => {
    const env = sessionOf(w, "implementer", "demo")
    expect(await w.ok(["remember", "use bun"], env)).toContain("PRD's Log")
    const prd = JSON.parse(await w.ok(["prd", "show", "--json"], env))
    expect(docSection(prd.text, "Log")).toBe("- implementer: use bun")
    expect(await w.ok(["remember", "org-wide rule"])).toContain("rules doc's Log")
    const rules = JSON.parse(await w.ok(["rules", "show", "--json"]))
    expect(docSection(rules.text, "Log")).toBe("- owner: org-wide rule")
    expect(await w.ok(["remember", "--role", "implementer", "aimed note"])).toContain("for implementer")

    const file = join(w.dir, "rules.md")
    writeFileSync(file, "## Rules\n\n- One branch per task.\n")
    expect(await w.ok(["rules", "update", "--reason", "branch rule", "--file", file, "--version", String(rules.version)]))
      .toContain(`rules doc of the org v${rules.version} → v${rules.version + 1}`)
  })
})
