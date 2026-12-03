/**
 * This machine's own prompt and role settings, beside the settings file, for experimenting:
 *
 * - `~/.config/agent-board/prompt.md`: the template every session's prompt is rendered from
 *   (placeholders in `@agent-board/runner`'s prompt.ts). Absent: the built-in template.
 * - `~/.config/agent-board/roles/<role>.md`: frontmatter for the role's runtime settings
 *   (`model`, `command`, `env`), then the role prompt. An empty body keeps the board's or the
 *   built-in prompt; an absent file changes nothing.
 *
 * Both are read for every session, so an edit applies to the next one without restarting the runner.
 */
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Effect, Result, Schema } from "effect"
import type { Role } from "@agent-board/protocol"
import { type RoleConfig, RoleConfigError } from "@agent-board/runner"
import { settingsPath } from "./settings.ts"

/** The folder that holds config.json, prompt.md and roles/. */
export const configDir = (env: Record<string, string | undefined> = process.env): string => dirname(settingsPath(env))
export const templatePath = (env: Record<string, string | undefined> = process.env): string => join(configDir(env), "prompt.md")
export const rolePath = (role: Role, env: Record<string, string | undefined> = process.env): string =>
  join(configDir(env), "roles", `${role}.md`)

/** A role file's frontmatter. `command` may be one string, split on spaces. */
const Frontmatter = Schema.Struct({
  model: Schema.optionalKey(Schema.NonEmptyString),
  command: Schema.optionalKey(Schema.Union([Schema.NonEmptyString, Schema.Array(Schema.String).check(Schema.isMinLength(1))])),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))),
})

/** Split `---\n<yaml>\n---\n<body>`; a file with no frontmatter is all body. */
export const splitFrontmatter = (text: string): { readonly yaml: string; readonly body: string } => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  return match === null ? { yaml: "", body: text } : { yaml: match[1]!, body: match[2]! }
}

/** Parse one role file's text; the error names the file. */
export const parseRoleFile = (text: string, path: string): Result.Result<RoleConfig, RoleConfigError> => {
  const { yaml, body } = splitFrontmatter(text)
  let raw: unknown
  try {
    raw = yaml.trim() === "" ? {} : (Bun.YAML.parse(yaml) ?? {})
  } catch (cause) {
    return Result.fail(new RoleConfigError({ reason: `${path}: frontmatter is not YAML: ${String(cause)}` }))
  }
  const decoded = Schema.decodeUnknownResult(Frontmatter)(raw)
  if (Result.isFailure(decoded)) {
    return Result.fail(new RoleConfigError({ reason: `${path}: ${decoded.failure.message.replace(/\n\s*/g, " ")}` }))
  }
  const f = decoded.success
  return Result.succeed({
    ...(body.trim() === "" ? {} : { prompt: body.trim() }),
    ...(f.model === undefined ? {} : { model: f.model }),
    ...(f.command === undefined ? {} : { command: typeof f.command === "string" ? f.command.trim().split(/\s+/) : f.command }),
    ...(f.env === undefined ? {} : { env: Object.fromEntries(Object.entries(f.env).map(([k, v]) => [k, String(v)])) }),
  })
}

/** The machine's template and role file for one role, read now. */
export const readRoleConfig = (
  role: Role,
  env: Record<string, string | undefined> = process.env,
): Effect.Effect<RoleConfig, RoleConfigError> =>
  Effect.gen(function*() {
    const read = (path: string) =>
      Effect.try({
        try: () => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
        catch: (cause) => new RoleConfigError({ reason: `could not read ${path}: ${String(cause)}` }),
      })
    const template = yield* read(templatePath(env))
    const path = rolePath(role, env)
    const text = yield* read(path)
    const parsed = text === undefined ? {} : yield* Effect.fromResult(parseRoleFile(text, path))
    return { ...parsed, ...(template === undefined || template.trim() === "" ? {} : { template }) }
  })
