import { describe, expect, test } from "bun:test"
import { DemoParts, Story } from "@agent-board/ui-runtime"

const { Demo, Msg, ResetAfter, ticker } = DemoParts

describe("Story on Demo", () => {
  test("update changes the model", () => {
    const s = Story.make(Demo).send(Msg.Inc()).send(Msg.Inc()).send(Msg.Dec())
    expect(s.model.count).toBe(1)
    expect(s.model.history).toEqual([1, 2, 1])
    expect(Story.make(Demo).send(Msg.Typed({ value: "7" })).model).toMatchObject({ count: 7, draft: "7" })
    expect(Story.make(Demo).send(Msg.Typed({ value: "x" })).model).toMatchObject({ count: 0, draft: "x" })
    Story.make(Demo).send(Msg.Inc()).expectNoCommand()
  })

  test("a command is issued with switch overlap and can be resolved by hand", () => {
    const s = Story.make(Demo).given({ count: 4 }).send(Msg.ResetLater()).expectCommand(ResetAfter)
    expect(s.commands.map((c) => c.command.overlap)).toEqual(["switch"])
    expect(s.model.count).toBe(4)
    const done = s.resolve(ResetAfter, Msg.Reset())
    expect(done.model.count).toBe(0)
    expect(() => done.resolve(ResetAfter, Msg.Reset())).toThrow("not pending")
    expect(() => done.expectCommand(ResetAfter)).toThrow("expected Demo/ResetAfter")
  })

  test("the tick subscription is listed only while the toggle is on", () => {
    const off = Story.make(Demo)
    expect(off.subscriptions).toEqual([])
    const on = off.send(Msg.Toggle())
    expect(on.subscriptions).toEqual([ticker.key])
    expect(on.send(Msg.Toggle()).subscriptions).toEqual([])
  })
})
