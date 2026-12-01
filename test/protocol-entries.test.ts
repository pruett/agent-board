/** Context entries against a real VB board, each role with its own token. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect, Exit, Option } from "effect"
import { Entries, type Role } from "@agent-board/protocol"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"

const P = "suppco"
let tb: TestBoard
beforeAll(async () => { tb = await startBoard([P]) })
afterAll(() => tb.close())

const as = <A, E>(role: Role, f: (e: Entries["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(Entries.use(f).pipe(Effect.provide(tb.as(role, { project: role === "owner" || role === "orchestrator" ? undefined : P }))) as Effect.Effect<A, E>)
const exitAs = <A, E>(role: Role, f: (e: Entries["Service"]) => Effect.Effect<A, E>) =>
  as(role, (e) => Effect.exit(f(e)))
const project = { project: P } as const
const session = (role: Role, machine = "mac-1") => ({ project: Option.some(P), role, machine })

describe("entries", () => {
  test("set, then show with the project's value over the org's", async () => {
    await as("owner", (e) => e.set("org", "implementer.model", "sonnet"))
    await as("owner", (e) => e.set("org", "repo", "git@github.com:supp/org.git"))
    await as("lead", (e) => e.set(project, "implementer.model", "opus"))
    const org = await as("lead", (e) => e.show("org"))
    expect(org).toContainEqual({ kind: "setting", key: "implementer.model", value: "sonnet", from: "org" })
    const resolved = await as("implementer", (e) => e.resolve(session("implementer")))
    expect(resolved.settings["implementer.model"]).toBe("opus")
    expect(resolved.settings.repo).toBe("git@github.com:supp/org.git")
  })

  test("a setting set twice keeps one entry whose newest value is current", async () => {
    await as("owner", (e) => e.set("org", "reviewer.model", "a"))
    await as("owner", (e) => e.set("org", "reviewer.model", "b"))
    const org = (await as("owner", (e) => e.show("org"))).filter((x) => x.kind === "setting" && x.key === "reviewer.model")
    expect(org).toEqual([{ kind: "setting", key: "reviewer.model", value: "b", from: "org" }])
  })

  test("an unknown key or a badly shaped value is UnknownSetting; a contributor can't set", async () => {
    const unknown = await exitAs("owner", (e) => e.set("org", "colour" as never, "blue"))
    expect(Option.getOrThrow(Exit.findErrorOption(unknown))).toMatchObject({ _tag: "UnknownSetting", key: "colour" })
    const badPath = await exitAs("lead", (e) => e.set(project, "working_directory.mac-1", "relative/path"))
    expect(Option.getOrThrow(Exit.findErrorOption(badPath))).toMatchObject({ _tag: "UnknownSetting" })
    const byContributor = await exitAs("implementer", (e) => e.set(project, "repo", "x"))
    expect(Option.getOrThrow(Exit.findErrorOption(byContributor))).toMatchObject({ _tag: "NotAllowed", role: "implementer" })
  })

  test("a note aimed at a role reaches only that role in resolve", async () => {
    await as("implementer", (e) => e.remember(project, "Run the full test suite before done.", "implementer"))
    await as("owner", (e) => e.remember("org", "Never test against the production bucket."))
    const impl = await as("implementer", (e) => e.resolve(session("implementer")))
    const rev = await as("reviewer", (e) => e.resolve(session("reviewer")))
    expect(impl.notes.map((n) => n.text)).toEqual(expect.arrayContaining([
      "Run the full test suite before done.",
      "Never test against the production bucket.",
    ]))
    expect(rev.notes.map((n) => n.text)).toContain("Never test against the production bucket.")
    expect(rev.notes.map((n) => n.text)).not.toContain("Run the full test suite before done.")
  })

  test("remove retires the entry and keeps its history; setting it again brings it back", async () => {
    await as("lead", (e) => e.set(project, "repo", "git@github.com:supp/one.git"))
    await as("lead", (e) => e.set(project, "repo", "git@github.com:supp/two.git"))
    await as("lead", (e) => e.remove(project, "repo"))
    expect((await as("lead", (e) => e.show(project))).some((x) => x.kind === "setting" && x.key === "repo")).toBe(false)
    const history = await as("lead", (e) => e.history(project, "repo"))
    expect(history.map((v) => (v.kind === "setting" ? v.value : ""))).toEqual(["git@github.com:supp/one.git", "git@github.com:supp/two.git"])
    expect(history[0]?.by).toBe("token:agent:lead")

    const note = await as("lead", (e) => e.remember(project, "temporary note").pipe(Effect.andThen(e.show(project))))
    const id = note.find((x) => x.kind === "note" && x.text === "temporary note")
    if (id?.kind !== "note") throw new Error("note missing")
    await as("lead", (e) => e.remove(project, id.id))
    expect((await as("lead", (e) => e.show(project))).some((x) => x.kind === "note" && x.id === id.id)).toBe(false)
    expect((await as("lead", (e) => e.history(project, id.id))).length).toBe(1)

    await as("lead", (e) => e.set(project, "repo", "git@github.com:supp/three.git"))
    expect(await as("lead", (e) => e.show(project))).toContainEqual({ kind: "setting", key: "repo", value: "git@github.com:supp/three.git", from: project })
  })

  test("role edit, show, history and reset; resolve gives the role its description", async () => {
    expect(Option.isNone(await as("owner", (e) => e.roleShow("reviewer")))).toBe(true)
    await as("owner", (e) => e.roleEdit("reviewer", "Review carefully."))
    await as("owner", (e) => e.roleEdit("reviewer", "Review carefully; run the tests."))
    expect(await as("lead", (e) => e.roleShow("reviewer"))).toEqual(Option.some({ kind: "role", role: "reviewer", text: "Review carefully; run the tests." }))
    expect((await as("owner", (e) => e.roleHistory("reviewer"))).map((v) => (v.kind === "role" ? v.text : ""))).toEqual([
      "Review carefully.",
      "Review carefully; run the tests.",
    ])
    expect((await as("reviewer", (e) => e.resolve(session("reviewer")))).roleDescription).toEqual(Option.some("Review carefully; run the tests."))
    await as("owner", (e) => e.roleReset("reviewer"))
    expect(Option.isNone(await as("owner", (e) => e.roleShow("reviewer")))).toBe(true)
    expect(Option.isNone((await as("reviewer", (e) => e.resolve(session("reviewer")))).roleDescription)).toBe(true)
    expect((await as("owner", (e) => e.roleHistory("reviewer"))).length).toBe(2)
  })

  test("the working directory in resolve is the one for the session's machine", async () => {
    await as("lead", (e) => e.set(project, "working_directory.mac-1", "~/work/suppco"))
    await as("lead", (e) => e.set(project, "working_directory.vm-2", "/srv/suppco"))
    expect((await as("implementer", (e) => e.resolve(session("implementer", "mac-1")))).workingDirectory).toEqual(Option.some("~/work/suppco"))
    expect((await as("implementer", (e) => e.resolve(session("implementer", "vm-2")))).workingDirectory).toEqual(Option.some("/srv/suppco"))
    expect(Option.isNone((await as("implementer", (e) => e.resolve(session("implementer", "pi-3")))).workingDirectory)).toBe(true)
  })

  test("a contributor can't write org context: VB refuses it", async () => {
    const exit = await exitAs("implementer", (e) => e.remember("org", "sneaky"))
    expect(Option.getOrThrow(Exit.findErrorOption(exit))).toMatchObject({ _tag: "BoardError" })
  })
})
