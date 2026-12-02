import { describe, expect, test } from "bun:test"
import { mainChannel, TaskId, TaskRef } from "@agent-board/protocol"
import {
  Composer,
  ComposerParts,
  InboxParts,
  InboxQuery,
  RequestsQuery,
  SendAnswer,
  SendRequest,
  Session,
  SessionParts,
  Shell,
  ShellParts,
  ThreadQuery,
  TreeQuery,
  Workspace,
} from "@agent-board/ui-app"
import { type Component, Story } from "@agent-board/ui-runtime"
import { Option } from "effect"
import { change, task } from "./support/fake-protocol.ts"

const id = (s: string) => TaskId.make(s)

describe("Session", () => {
  const S = SessionParts.Msg
  const story = () => Story.make(Session, { seen: ["q"], body: Workspace })

  test("starts with nothing selected and the inbox open", () => {
    const s = story()
    expect(Option.isNone(s.model.selected)).toBe(true)
    expect(Option.isNone(s.model.project)).toBe(true)
    expect(s.subscriptions).toEqual(["ui-app/Session/discover"])
  })

  test("SelectProject opens the project; Select picks a task and keeps the project open", () => {
    let s = story().send(S.SelectProject({ project: "p" }))
    expect(s.model.selected).toEqual(Option.some({ project: "p" }))
    expect(s.model.project).toEqual(Option.some("p"))
    s = s.send(S.Select({ task: id("7") }))
    expect(s.model.selected).toEqual(Option.some({ task: id("7") }))
    expect(s.model.project).toEqual(Option.some("p"))
    expect(SessionParts.taskOf(s.model.selected)).toEqual(Option.some(id("7")))
  })

  test("ClearSelection goes back to the inbox with nothing selected", () => {
    const s = story().send(S.SelectProject({ project: "p" })).send(S.Select({ task: id("7") })).send(S.ClearSelection())
    expect(Option.isNone(s.model.selected)).toBe(true)
    expect(Option.isNone(s.model.project)).toBe(true)
  })

  test("ProjectsSeen adds new names once; shares merge in the shell's seen projects", () => {
    const s = story().send(S.ProjectsSeen({ projects: ["p", "r"] })).send(S.ProjectsSeen({ projects: ["r", "p", "s"] }))
    expect(s.model.projects).toEqual(["p", "r", "s"])
    const shared = Session.shares(s.model, s.props)
    expect(shared.projects).toEqual(["p", "r", "s", "q"])
  })
})

describe("Composer", () => {
  const C = ComposerParts.Msg
  const request = { action: { _tag: "Request" }, placeholder: "", submitLabel: "Request", fieldId: "request", buttonId: "send-request" } as const
  const answer = { action: { _tag: "Answer", ask: id("14") }, placeholder: "", submitLabel: "Send", fieldId: "answer", buttonId: "send-answer" } as const

  test("Submit runs SendRequest with the text", () => {
    const s = Story.make(Composer, request).send(C.Typed({ value: " ship it " })).send(C.Submit())
    s.expectCommand(SendRequest, "ship it")
    expect(s.model.sending).toBe(true)
  })

  test("Submit on an answer composer runs SendAnswer with the ask and the text", () => {
    Story.make(Composer, answer).send(C.Typed({ value: "pg" })).send(C.Submit()).expectCommand(SendAnswer, id("14"), "pg")
  })

  test("Submit with no text, or while sending, issues nothing", () => {
    Story.make(Composer, request).send(C.Submit()).expectNoCommand()
    Story.make(Composer, request).given({ text: "x", sending: true }).send(C.Submit()).expectNoCommand()
  })

  test("Sent clears the text and invalidates what the send changed", () => {
    const s = Story.make(Composer, answer)
      .send(C.Typed({ value: "pg" }))
      .send(C.Submit())
      .resolve(SendAnswer, C.AnswerSent({ ask: id("14") }))
    expect(s.model).toEqual({ text: "", sending: false, error: Option.none() })
    const invalidated = s.effects.flatMap((e) => e._tag === "Invalidate" ? [[e.query.key, e.args]] : [])
    expect(invalidated).toEqual([
      [InboxQuery.key, undefined],
      [RequestsQuery.key, undefined],
      [ThreadQuery.key, { id: id("14") }],
      [TreeQuery.key, undefined],
    ])
    const r = Story.make(Composer, request).send(C.Typed({ value: "go" })).send(C.Submit())
      .resolve(SendRequest, C.RequestSent({ ref: new TaskRef({ id: id("20"), channel: mainChannel }) }))
    expect(r.model.text).toBe("")
  })

  test("Failed keeps the text and shows the reason", () => {
    const s = Story.make(Composer, request)
      .send(C.Typed({ value: "go" }))
      .send(C.Submit())
      .resolve(SendRequest, C.SendFailed({ reason: "the board said no" }))
    expect(s.model).toEqual({ text: "go", sending: false, error: Option.some("the board said no") })
  })
})

describe("Shell", () => {
  const M = ShellParts.Msg
  const invalidations = (s: { effects: ReadonlyArray<Component.Effect> }) =>
    s.effects.flatMap((e) => e._tag === "Invalidate" ? [[e.query.key, e.args]] : [])

  test("lists Live always", () => {
    expect(Story.make(Shell).subscriptions).toEqual(["ui-app/Live"])
  })

  test("a change in a project invalidates the inbox, the requests, that project's tree and the task's thread", () => {
    const s = Story.make(Shell).send(M.BoardChanged({ changes: [change("p/p/work", "31")] }))
    expect(invalidations(s)).toEqual([
      [InboxQuery.key, undefined],
      [RequestsQuery.key, undefined],
      [TreeQuery.key, { project: "p" }],
      [ThreadQuery.key, { id: id("31") }],
    ])
    expect(s.model.seen).toEqual(["p"])
  })

  test("a change naming no project invalidates every tree", () => {
    const s = Story.make(Shell).send(M.BoardChanged({ changes: [change("main")] }))
    expect(invalidations(s)).toEqual([
      [InboxQuery.key, undefined],
      [RequestsQuery.key, undefined],
      [TreeQuery.key, undefined],
    ])
    expect(s.model.seen).toEqual([])
  })

  test("changes during the quiet period are held, then invalidated together once", () => {
    const first = Story.make(Shell).send(M.BoardChanged({ changes: [change("main", "1")] }))
    first.expectCommand(ShellParts.Wait)
    const held = first.send(M.BoardChanged({ changes: [change("p/p/work", "2")] })).send(M.BoardChanged({ changes: [change("p/q", "3")] }))
    expect(invalidations(held)).toEqual([])
    expect(held.model.seen).toEqual(["p", "q"])
    const flushed = held.send(M.Quiet())
    expect(invalidations(flushed)).toEqual([
      [InboxQuery.key, undefined],
      [RequestsQuery.key, undefined],
      [TreeQuery.key, { project: "p" }],
      [TreeQuery.key, { project: "q" }],
      [ThreadQuery.key, { id: id("2") }],
      [ThreadQuery.key, { id: id("3") }],
    ])
    expect(flushed.send(M.Quiet()).model.held).toEqual(Option.none())
  })

  test("LiveFailed keeps the reason to show", () => {
    expect(Story.make(Shell).send(M.LiveFailed({ reason: "forbidden" })).model.live).toEqual(Option.some("forbidden"))
  })
})

describe("Inbox", () => {
  test("Open selects the task through Session", () => {
    const s = Story.make(InboxParts.Inbox).send(InboxParts.Msg.Open({ task: id("3") }))
    expect(s.effects).toEqual([{ _tag: "Send", provider: Session, message: SessionParts.Msg.Select({ task: id("3") }) }])
  })

  test("whereNow picks the deepest claimed or ready task", () => {
    const lead = task({ id: "2", kind: "assign", for: "lead", from: "orchestrator", brief: "b", state: "waiting", project: "p" })
    const impl = task({ id: "3", kind: "assign", for: "implementer", from: "lead", brief: "c", state: "claimed", project: "p" })
    expect(InboxParts.whereNow([{ task: lead, children: [{ task: impl, children: [] }] }])?.id).toBe(id("3"))
    expect(InboxParts.whereNow([{ task: lead, children: [] }])?.id).toBe(id("2"))
  })
})
