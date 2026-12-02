import { Schema } from "effect"

type Ctor<Tag extends string, Fields extends Schema.Struct.Fields> = keyof Fields extends never
  ? () => Schema.TaggedStruct<Tag, Fields>["Type"]
  : (payload: Omit<Schema.TaggedStruct<Tag, Fields>["Type"], "_tag">) => Schema.TaggedStruct<Tag, Fields>["Type"]

export type Messages<Cases extends Record<string, Schema.Struct.Fields>> =
  & Schema.TaggedUnion<{ readonly [K in keyof Cases & string]: Schema.TaggedStruct<K, Cases[K]> }>
  & { readonly [K in keyof Cases & string]: Ctor<K, Cases[K]> }

/** The message union of a set of Messages built with `make`. */
export type Type<M extends { readonly Type: unknown }> = M["Type"]

/**
 * A tagged union of messages as a Schema, with one constructor per tag:
 * `const M = Message.make({ Send: {}, Typed: { value: Schema.String } })` gives `M.Send()` and `M.Typed({ value })`.
 */
export const make = <const Cases extends Record<string, Schema.Struct.Fields>>(cases: Cases): Messages<Cases> => {
  const union = Schema.TaggedUnion(cases)
  const ctors: Record<string, (payload?: object) => unknown> = {}
  for (const tag of Object.keys(cases)) {
    if (tag in union) throw new Error(`Message.make: tag "${tag}" clashes with a Schema member`)
    ctors[tag] = (payload) => ({ _tag: tag, ...payload })
  }
  return Object.assign(union, ctors) as unknown as Messages<Cases>
}
