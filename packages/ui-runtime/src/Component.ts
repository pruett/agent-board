import type { Schema } from "effect"
import type { AsyncResult } from "effect/reactivity"
import { type Invocation, type Runnable, toInvocation } from "./Command.ts"
import type { H, Node } from "./Node.ts"
import type { Query } from "./Query.ts"
import type { Subscription } from "./Subscription.ts"

/** What `update` may ask of the runtime besides the next Model. */
export type Effect =
  | { readonly _tag: "Run"; readonly invocation: Invocation }
  | { readonly _tag: "Send"; readonly provider: Component<any, any, any, any>; readonly message: unknown }
  | { readonly _tag: "Invalidate"; readonly query: Query<any, any, any, any>; readonly args?: unknown }

const UpdateId: unique symbol = Symbol.for("@agent-board/ui-runtime/Update") as never

type Patch<Model> = { readonly [K in keyof Model]?: Model[K] | ((old: Model[K]) => Model[K]) }

/** The update context: the current Model and props, and chainable steps that build the next state. */
export interface Update<Model, Msg, Props> {
  readonly [UpdateId]: ReadonlyArray<Effect>
  readonly model: Model
  readonly props: Props
  readonly evolve: (patch: Patch<Model>) => Update<Model, Msg, Props>
  readonly run: (command: Runnable<Msg>) => Update<Model, Msg, Props>
  readonly send: <PM extends { readonly _tag: string }>(provider: Component<any, PM, any, any>, message: NoInfer<PM>) => Update<Model, Msg, Props>
  readonly invalidate: <Args>(query: Query<Args, any, any, any>, args?: Args) => Update<Model, Msg, Props>
}

/** What `update` returns: a plain next Model, or a context with its steps. */
export type Next<Model, Msg, Props> = Model | Update<Model, Msg, Props>

export const makeUpdate = <Model, Msg, Props>(
  model: Model,
  props: Props,
  effects: ReadonlyArray<Effect> = []
): Update<Model, Msg, Props> => ({
  [UpdateId]: effects,
  model,
  props,
  evolve: (patch) => {
    const next: Record<string, unknown> = { ...(model as object) }
    for (const [k, v] of Object.entries(patch)) next[k] = typeof v === "function" ? v(next[k]) : v
    return makeUpdate(next as Model, props, effects)
  },
  run: (command) => makeUpdate(model, props, [...effects, { _tag: "Run", invocation: toInvocation(command) }]),
  send: (provider, message) => makeUpdate(model, props, [...effects, { _tag: "Send", provider, message }]),
  invalidate: (query, args) =>
    makeUpdate(model, props, [...effects, args === undefined ? { _tag: "Invalidate", query } : { _tag: "Invalidate", query, args }])
})

/** Normalises what `update` returned into the next Model and its effects. */
export const resolveNext = <Model>(next: Next<Model, any, any>): { model: Model; effects: ReadonlyArray<Effect> } =>
  typeof next === "object" && next !== null && UpdateId in next
    ? { model: (next as Update<Model, any, any>).model, effects: (next as Update<Model, any, any>)[UpdateId] }
    : { model: next as Model, effects: [] }

export interface QuerySpec<Model, Props, R> {
  readonly query: Query<any, any, any, R>
  readonly args: (model: Model, props: Props) => unknown
}

export type AnyQueries = Record<string, Query<any, any, any, any>>
export type QueriesR<Q extends AnyQueries> = { [K in keyof Q]: Q[K] extends Query<any, any, any, infer R> ? R : never }[keyof Q]
type QueryResults<Q extends AnyQueries> = {
  readonly [K in keyof Q]: Q[K] extends Query<any, infer A, infer E, any> ? AsyncResult.AsyncResult<A, E> : never
}
/** A component's queries as it writes them: each names a Query and derives its args from the Model and props. */
export type QuerySpecs<Model, Props, Q extends AnyQueries> = {
  readonly [K in keyof Q]: {
    readonly query: Q[K]
    readonly args: (model: Model, props: Props) => Q[K] extends Query<infer Args, any, any, any> ? Args : never
  }
}
type ReadValues<Rd> = { readonly [K in keyof Rd]: Rd[K] extends { shares: (...a: any) => infer S } ? S : never }

/** Contract B: a mini Elm program. A Component with `shares` is a Provider. */
export interface Component<Model, Msg extends { readonly _tag: string }, Props, R> {
  readonly name: string
  readonly Model: Schema.Schema<Model>
  readonly Message: Schema.Schema<Msg>
  readonly init: (props: Props) => Model
  readonly update: (ctx: Update<Model, Msg, Props>, message: Msg) => Next<Model, Msg, Props>
  readonly subscriptions?: (model: Model, props: Props) => ReadonlyArray<Subscription<Msg, R> | false>
  readonly queries?: Record<string, QuerySpec<Model, Props, R>>
  readonly reads?: Record<string, Component<any, any, any, any>>
  readonly shares?: (model: Model, props: Props) => unknown
  readonly view: (h: H<Msg, any, any>, model: Model, props: Props) => Node
}

export interface Spec<
  Model,
  Msg extends { readonly _tag: string },
  Props,
  R,
  Q extends AnyQueries,
  Rd extends Record<string, Component<any, any, any, any>>
> extends Omit<Component<Model, Msg, Props, R>, "queries" | "reads" | "view"> {
  readonly queries?: QuerySpecs<Model, Props, Q>
  readonly reads?: Rd
  readonly view: (h: H<Msg, QueryResults<Q>, ReadValues<Rd>>, model: Model, props: Props) => Node
}

export const make = <
  Model,
  Msg extends { readonly _tag: string },
  Props = void,
  R = never,
  Q extends AnyQueries = {},
  const Rd extends Record<string, Component<any, any, any, any>> = {}
>(spec: Spec<Model, Msg, Props, R, Q, Rd>): Component<Model, Msg, Props, R | QueriesR<Q>> =>
  spec as Component<Model, Msg, Props, R | QueriesR<Q>>
