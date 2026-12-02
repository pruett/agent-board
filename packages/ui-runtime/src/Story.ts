import type { Invocation } from "./Command.ts"
import type { Command } from "./Command.ts"
import { type Component, type Effect, makeUpdate, resolveNext } from "./Component.ts"

/**
 * A test with no view, no host and no real Commands: send Messages to `update`, assert the Model,
 * the Commands it issued, and feed a Command's result by hand with `resolve`.
 */
export interface Story<Model, Msg, Props> {
  readonly model: Model
  readonly props: Props
  /** The steps the last `send` asked for. */
  readonly effects: ReadonlyArray<Effect>
  /** The Commands the last `send` issued. */
  readonly commands: ReadonlyArray<Invocation>
  /** The keys of the Subscriptions the component lists for the current Model. */
  readonly subscriptions: ReadonlyArray<string>
  readonly given: (model: Partial<Model>) => Story<Model, Msg, Props>
  readonly send: (message: Msg) => Story<Model, Msg, Props>
  /** Throws unless the last `send` issued `command` (and, when given, with these args). */
  readonly expectCommand: (command: Command<any, any, any>, ...args: ReadonlyArray<unknown>) => Story<Model, Msg, Props>
  readonly expectNoCommand: () => Story<Model, Msg, Props>
  /** Throws unless `command` is pending, then sends `message` as its result. */
  readonly resolve: (command: Command<any, any, any>, message: Msg) => Story<Model, Msg, Props>
}

const make_ = <Model, Msg extends { readonly _tag: string }, Props>(
  component: Component<Model, Msg, Props, any>,
  props: Props,
  model: Model,
  effects: ReadonlyArray<Effect>,
  pending: ReadonlyArray<Invocation>
): Story<Model, Msg, Props> => {
  const commands = effects.flatMap((e) => e._tag === "Run" ? [e.invocation] : [])
  const issued = (command: Command<any, any, any>) => commands.filter((c) => c.command === command)
  return {
    model,
    props,
    effects,
    commands,
    subscriptions: (component.subscriptions?.(model, props) ?? []).flatMap((s) => s === false ? [] : [s.key]),
    given: (patch) => make_(component, props, { ...model, ...patch }, effects, pending),
    send: (message) => {
      const next = resolveNext(component.update(makeUpdate(model, props), message))
      const runs = next.effects.flatMap((e) => e._tag === "Run" ? [e.invocation] : [])
      return make_(component, props, next.model, next.effects, [...pending, ...runs])
    },
    expectCommand: (command, ...args) => {
      const found = issued(command)
      if (found.length === 0) {
        throw new Error(`Story: expected ${command.key}; issued: [${commands.map((c) => c.command.key).join(", ")}]`)
      }
      if (args.length > 0 && !found.some((c) => JSON.stringify(c.args) === JSON.stringify(args))) {
        throw new Error(`Story: ${command.key} issued with ${JSON.stringify(found.map((c) => c.args))}, not ${JSON.stringify(args)}`)
      }
      return make_(component, props, model, effects, pending)
    },
    expectNoCommand: () => {
      if (commands.length > 0) throw new Error(`Story: expected no command; issued: [${commands.map((c) => c.command.key).join(", ")}]`)
      return make_(component, props, model, effects, pending)
    },
    resolve: (command, message) => {
      const index = pending.findIndex((c) => c.command === command)
      if (index === -1) throw new Error(`Story: ${command.key} is not pending`)
      return make_(component, props, model, effects, pending.filter((_, i) => i !== index)).send(message)
    }
  }
}

export const make = <Model, Msg extends { readonly _tag: string }, Props>(
  component: Component<Model, Msg, Props, any>,
  ...props: Props extends void ? [] : [props: Props]
): Story<Model, Msg, Props> => {
  const p = props[0] as Props
  return make_(component, p, component.init(p), [], [])
}
