import type { AnyQueries, Component, QueriesR, Spec } from "./Component.ts"

/**
 * A Component whose `shares` value every descendant can read (declare it under `reads`, read `h.reads.name`)
 * and message with `ctx.send(Provider, message)`. It draws its subtree with `h.child`.
 */
export interface Provider<Shared, Model, Msg extends { readonly _tag: string }, Props, R>
  extends Component<Model, Msg, Props, R>
{
  readonly shares: (model: Model, props: Props) => Shared
}

export const make = <
  Shared,
  Model,
  Msg extends { readonly _tag: string },
  Props = void,
  R = never,
  Q extends AnyQueries = {},
  const Rd extends Record<string, Component<any, any, any, any>> = {}
>(
  spec: Spec<Model, Msg, Props, R, Q, Rd> & { readonly shares: (model: Model, props: Props) => Shared }
): Provider<Shared, Model, Msg, Props, R | QueriesR<Q>> =>
  spec as unknown as Provider<Shared, Model, Msg, Props, R | QueriesR<Q>>
