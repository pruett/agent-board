import { Duration, Schema } from "effect"
import type { Effect } from "effect"

/** Fetched data, cached by query and encoded args, read by views as an AsyncResult. */
export interface Query<Args, A, E, R> {
  readonly _tag: "Query"
  readonly key: string
  readonly args: Schema.Codec<Args, unknown>
  readonly run: (args: Args) => Effect.Effect<A, E, R>
  /** How long a result stays fresh; unset means until invalidated. */
  readonly staleTime: Duration.Duration | undefined
}

export const make = <Args, A, E = never, R = never>(
  key: string,
  options: {
    readonly args: Schema.Codec<Args, any>
    readonly run: (args: Args) => Effect.Effect<A, E, R>
    readonly staleTime?: Duration.Input
  }
): Query<Args, A, E, R> => ({
  _tag: "Query",
  key,
  args: options.args as Schema.Codec<Args, unknown>,
  run: options.run,
  staleTime: options.staleTime === undefined ? undefined : Duration.fromInputUnsafe(options.staleTime)
})

/** The cache key: the query's key and its args as encoded JSON. */
export const cacheKey = (query: Query<any, any, any, any>, args: unknown): string =>
  `${query.key}:${JSON.stringify(Schema.encodeUnknownSync(query.args as any)(args))}`
