/**
 * The organization's files (`org/` at the repo root): the rules every agent follows, and one file
 * per role. Frontmatter is what code reads; the body is the role's instructions.
 */
import { join } from "node:path"
import { Effect, Schema } from "effect"

/** `org/` in this repo, next to the code that reads it. */
export const orgDir = join(import.meta.dir, "..", "..", "..", "org")

export const RoleMeta = Schema.Struct({
  role: Schema.String,
  answers_to: Schema.Literals(["owner", "k2", "lead"]),
  model: Schema.String,
})
export type RoleMeta = typeof RoleMeta.Type

export interface RoleFile {
  readonly meta: RoleMeta
  readonly instructions: string
}

export class OrgError extends Schema.TaggedError<OrgError>()("OrgError", {
  file: Schema.String,
  message: Schema.String,
}) {}

const read = (file: string) =>
  Effect.tryPromise({
    try: () => Bun.file(file).text(),
    catch: (cause) => new OrgError({ file, message: `can't read: ${String(cause)}` }),
  })

/** Splits `---\nyaml\n---\nbody`; a file without frontmatter is an error. */
const frontmatter = (file: string, text: string) => {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text)
  return match === null
    ? Effect.fail(new OrgError({ file, message: "no frontmatter (--- yaml --- body)" }))
    : Effect.try({
      try: () => ({ yaml: Bun.YAML.parse(match[1]!) as unknown, body: match[2]!.trim() }),
      catch: (cause) => new OrgError({ file, message: `bad frontmatter: ${String(cause)}` }),
    })
}

/** Fills `{{name}}` from `values`; a placeholder with no value is an error, so a typo stops the launch. */
export const fill = (file: string, template: string, values: Readonly<Record<string, string>>) =>
  Effect.gen(function*() {
    const missing = [...template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!).filter((name) => values[name] === undefined)
    if (missing.length > 0) return yield* new OrgError({ file, message: `no value for {{${[...new Set(missing)].join("}}, {{")}}}` })
    return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => values[name]!)
  })

/** The org rules, filled. */
export const loadOrg = Effect.fnUntraced(function*(values: Readonly<Record<string, string>>, dir: string = orgDir) {
  const file = join(dir, "org.md")
  return yield* fill(file, (yield* read(file)).trim(), values)
})

/** One role's file: its frontmatter checked, its instructions filled. */
export const loadRole = Effect.fnUntraced(function*(role: string, values: Readonly<Record<string, string>>, dir: string = orgDir) {
  const file = join(dir, "roles", `${role}.md`)
  const { yaml, body } = yield* frontmatter(file, yield* read(file))
  const meta = yield* Schema.decodeUnknownEffect(RoleMeta)(yaml).pipe(
    Effect.mapError((e) => new OrgError({ file, message: `frontmatter: ${e.message}` })),
  )
  if (meta.role !== role) return yield* new OrgError({ file, message: `role: ${meta.role}, but the file is ${role}.md` })
  return { meta, instructions: yield* fill(file, body, values) } satisfies RoleFile
})
