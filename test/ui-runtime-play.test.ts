import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Demo, Play } from "@agent-board/ui-runtime"

const run = (f: (play: Play.Play) => Effect.Effect<void>) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(Play.make(Demo), f)))

describe("Play on Demo over TestHost", () => {
  test("tap + twice shows 2; typing 7 shows 7", () =>
    run((play) =>
      Effect.gen(function*() {
        expect(play.text("count")).toBe("0")
        yield* play.tap("inc")
        yield* play.tap("inc")
        expect(play.text("count")).toBe("2")
        yield* play.type("field", "7")
        expect(play.text("count")).toBe("7")
        expect(play.text("field")).toBe("7")
      })
    ))

  test("the reset command fires after one second", () =>
    run((play) =>
      Effect.gen(function*() {
        yield* play.tap("inc")
        yield* play.tap("reset")
        expect(play.find("reset")).toMatchObject({ disabled: true })
        yield* play.adjust("999 millis")
        expect(play.text("count")).toBe("1")
        yield* play.adjust("1 millis")
        expect(play.text("count")).toBe("0")
        expect(play.find("reset")).toMatchObject({ disabled: false })
      })
    ))

  test("the tick subscription advances the count while on and stops when off", () =>
    run((play) =>
      Effect.gen(function*() {
        yield* play.tap("toggle")
        yield* play.adjust("1 second")
        expect(play.text("count")).toBe("1")
        yield* play.adjust("2 seconds")
        expect(play.text("count")).toBe("3")
        yield* play.tap("toggle")
        yield* play.adjust("5 seconds")
        expect(play.text("count")).toBe("3")
      })
    ))

  test("switch overlap interrupts the first reset when a second is issued", () =>
    run((play) =>
      Effect.gen(function*() {
        yield* play.tap("inc")
        yield* play.tap("reset")
        yield* play.adjust("600 millis")
        yield* play.tap("reset")
        yield* play.adjust("600 millis")
        expect(play.text("count")).toBe("1")
        yield* play.adjust("400 millis")
        expect(play.text("count")).toBe("0")
      })
    ))

  test("every tree round-trips through JSON unchanged", () =>
    run((play) =>
      Effect.gen(function*() {
        yield* play.tap("inc")
        yield* play.type("field", "3")
        yield* play.tap("toggle")
        yield* play.adjust("2 seconds")
        expect(play.trees().length).toBeGreaterThan(4)
        for (const tree of play.trees()) expect(JSON.parse(JSON.stringify(tree))).toStrictEqual(tree)
      })
    ))
})
