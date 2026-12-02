import { Effect, Schema, Stream } from "effect"
import * as Command from "./Command.ts"
import * as Component from "./Component.ts"
import * as Message from "./Message.ts"
import * as Subscription from "./Subscription.ts"

/** A counter: +/-, a field that sets the count, a reset after 1 second, a ticker, and the last five values. */
export const Model = Schema.Struct({
  count: Schema.Number,
  draft: Schema.String,
  ticking: Schema.Boolean,
  history: Schema.Array(Schema.Number)
})
export type Model = typeof Model.Type

export const Msg = Message.make({
  Inc: {},
  Dec: {},
  Typed: { value: Schema.String },
  ResetLater: {},
  Reset: {},
  Toggle: {},
  Tick: {}
})
export type Msg = Message.Type<typeof Msg>

/** Waits one second, then resets; a second request restarts the wait. */
export const ResetAfter = Command.make("Demo/ResetAfter", { overlap: "switch" }, () =>
  Effect.sleep("1 second").pipe(Effect.as(Msg.Reset())))

export const ticker = Subscription.make("Demo/tick", Stream.tick("1 second").pipe(Stream.drop(1), Stream.map(() => Msg.Tick())))

const withCount = (model: Model, count: number): Partial<Model> =>
  count === model.count ? {} : { count, history: [...model.history, count].slice(-5) }

export const Demo = Component.make({
  name: "Demo",
  Model,
  Message: Msg,
  init: (): Model => ({ count: 0, draft: "", ticking: false, history: [] }),
  update: (ctx, message) => {
    const m = ctx.model
    switch (message._tag) {
      case "Inc":
      case "Tick":
        return ctx.evolve(withCount(m, m.count + 1))
      case "Dec":
        return ctx.evolve(withCount(m, m.count - 1))
      case "Typed": {
        const n = Number(message.value)
        return ctx.evolve({ draft: message.value, ...(message.value.trim() !== "" && Number.isFinite(n) ? withCount(m, n) : {}) })
      }
      case "ResetLater":
        return ctx.run(ResetAfter)
      case "Reset":
        return ctx.evolve(withCount(m, 0))
      case "Toggle":
        return ctx.evolve({ ticking: !m.ticking })
    }
  },
  subscriptions: (model) => [model.ticking && ticker],
  view: (h, model) =>
    h.stack({ gap: 8, testId: "demo" }, [
      h.text({ role: "title", testId: "count" }, String(model.count)),
      h.stack({ direction: "row", gap: 4 }, [
        h.button({ label: "-", onPress: Msg.Dec(), testId: "dec" }),
        h.button({ label: "+", onPress: Msg.Inc(), testId: "inc", variant: "primary" }),
        h.button({ label: "Reset in 1s", onPress: Msg.ResetLater(), testId: "reset", disabled: h.isRunning(ResetAfter) }),
        h.button({ label: model.ticking ? "Stop" : "Tick", onPress: Msg.Toggle(), testId: "toggle" })
      ]),
      h.field({ value: model.draft, placeholder: "Set the count", onInput: (value) => Msg.Typed({ value }), testId: "field" }),
      model.history.length === 0
        ? h.empty({ text: "No values yet" })
        : h.list({ testId: "history" }, model.history.map((n, i) => h.text({ key: `h${i}`, role: "mono" }, String(n))))
    ])
})
