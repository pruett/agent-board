/**
 * How each role's agent runs, as data: the agent settings in the machine's config file. One place for the dynamic
 * parts of a session that used to live in code or in scattered files:
 *
 * - `harnesses`: the agent programs and how to invoke them (`claude`, `codex`): the command, the
 *   flag that picks a model, the arguments a headless run puts before the prompt, extra env.
 * - `models`: short names for models, each tied to the harness that runs it (`fable` → claude,
 *   `claude-fable-5-2`).
 * - `roles`: per role, its model (or harness), extra arguments, env, and prompt file.
 * - `env`: variables every session gets; `templateFile`: the prompt template.
 *
 * An env value `"$NAME"` (or `"${NAME}"`) is read from the runner's own environment when a session
 * starts, so keys need not sit in the file; such values reach the session but are hidden in its
 * prompt and cut out of what the runner logs and posts.
 *
 * This module is pure: the CLI reads and layers the settings (built-in, then the machine's), and
 * `resolveAgent` turns the result into one session's command and environment.
 */
import { Data, Result, Schema } from "effect"
import type { Role } from "@agent-board/protocol"

const Command = Schema.Array(Schema.String).check(Schema.isMinLength(1, { message: "must name a program" }))
const Env = Schema.Record(Schema.String, Schema.String)

/** An agent program and how to invoke it. */
export const Harness = Schema.Struct({
  /** The program and its fixed flags, without model or prompt, e.g. ["claude", "--permission-mode", "auto"]. */
  command: Command.annotate({ description: "The program and its fixed flags, without model or prompt, e.g. [\"claude\", \"--permission-mode\", \"auto\"]." }),
  /** The flag before a model id; default `--model`. Empty: this harness takes no model. */
  modelFlag: Schema.optionalKey(Schema.String.annotate({ description: "The flag before a model id; default `--model`. Empty: this harness takes no model." })),
  /** The arguments a headless run puts before the prompt (claude: ["-p"], codex: ["exec"]); the host's default when absent. */
  printArgs: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: "The arguments a headless run puts before the prompt (claude: [\"-p\"], codex: [\"exec\"]); the host's default when absent." })),
  /** Variables every session of this harness gets. */
  env: Schema.optionalKey(Env.annotate({ description: "Variables every session of this harness gets." })),
})
export type Harness = typeof Harness.Type

/** A short name for a model, and the harness that runs it. */
export const Model = Schema.Struct({
  /** The harness, a key of `harnesses`. */
  harness: Schema.String.annotate({ description: "The harness, a key of `harnesses`." }),
  /** The id passed with the harness's model flag; none: the harness's own default model. */
  id: Schema.optionalKey(Schema.String.annotate({ description: "The id passed with the harness's model flag; none: the harness's own default model." })),
})
export type Model = typeof Model.Type

/** One role's settings. */
export const RoleAgent = Schema.Struct({
  /** A key of `models`, or a raw model id for the role's harness. Wins over the board's `<role>.model`. */
  model: Schema.optionalKey(Schema.String.annotate({ description: "A key of `models`, or a raw model id for the role's harness. Wins over the board's `<role>.model`." })),
  /** The harness when `model` does not name one; default `defaultHarness`. */
  harness: Schema.optionalKey(Schema.String.annotate({ description: "The harness when `model` does not name one; default `defaultHarness`." })),
  /** Replaces the harness's command for this role. */
  command: Schema.optionalKey(Command.annotate({ description: "Replaces the harness's command for this role." })),
  /** Added after the command (and model flag). */
  args: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: "Added after the command (and model flag)." })),
  /** Variables for this role's sessions; win over the harness's and the file's. */
  env: Schema.optionalKey(Env.annotate({ description: "Variables for this role's sessions; win over the harness's and the file's." })),
  /** The role prompt, a Markdown file (relative to the agents file); wins over the board's role description. */
  promptFile: Schema.optionalKey(Schema.String.annotate({ description: "The role prompt, a Markdown file (relative to the agents file); wins over the board's role description." })),
})
export type RoleAgent = typeof RoleAgent.Type

/** The agents file. Every key is optional; the built-in file fills what the machine's leaves out. */
export const AgentsFile = Schema.Struct({
  $schema: Schema.optionalKey(Schema.String),
  /** The harness a role uses when nothing else names one; default `claude`. */
  defaultHarness: Schema.optionalKey(Schema.String.annotate({ description: "The harness a role uses when nothing else names one; default `claude`." })),
  /** The prompt template (see `buildPrompt`), a file relative to the agents file. */
  templateFile: Schema.optionalKey(Schema.String.annotate({ description: "The prompt template (see `buildPrompt`), a file relative to the agents file." })),
  /** Variables every session gets. */
  env: Schema.optionalKey(Env.annotate({ description: "Variables every session gets." })),
  harnesses: Schema.optionalKey(Schema.Record(Schema.String, Harness)),
  models: Schema.optionalKey(Schema.Record(Schema.String, Model)),
  roles: Schema.optionalKey(Schema.Struct({
    orchestrator: Schema.optionalKey(RoleAgent),
    lead: Schema.optionalKey(RoleAgent),
    implementer: Schema.optionalKey(RoleAgent),
    reviewer: Schema.optionalKey(RoleAgent),
    researcher: Schema.optionalKey(RoleAgent),
  })),
})
export type AgentsFile = typeof AgentsFile.Type

/** The agents file as the runner uses it: decoded, with its prompt and template files read. */
export interface AgentsConfig {
  readonly file: AgentsFile
  /** Each role's prompt, from its `promptFile`. */
  readonly prompts: Partial<Record<Role, string>>
  /** The template, from `templateFile`. */
  readonly template?: string
}

/** The agents file could not be read, or names something it does not define. */
export class AgentsError extends Data.TaggedError("AgentsError")<{ readonly reason: string }> {}

/** What one session runs: its command, environment and prompt pieces. */
export interface SessionAgent {
  readonly harness: string
  /** The model id passed, if any. */
  readonly model?: string
  /** The full command without the prompt. */
  readonly command: ReadonlyArray<string>
  /** What a headless run puts before the prompt, when the harness says. */
  readonly printArgs?: ReadonlyArray<string>
  /** Every variable the session gets from the agents file. */
  readonly env: Readonly<Record<string, string>>
  /** The same, with values read from the runner's environment shown as `[hidden]`: for the prompt. */
  readonly promptEnv: Readonly<Record<string, string>>
  /** Values read from the runner's environment, to cut out of logs. */
  readonly secrets: ReadonlyArray<string>
  /** Variables named by `$NAME` that the runner's environment does not have; left out. */
  readonly unset: ReadonlyArray<string>
  readonly prompt?: string
  readonly template?: string
}

const reference = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/

/** `$NAME` and `${NAME}` read from `from`; any other value is literal. */
const expand = (env: Readonly<Record<string, string>>, from: Readonly<Record<string, string | undefined>>) => {
  const out: Record<string, string> = {}
  const shown: Record<string, string> = {}
  const secrets: Array<string> = []
  const unset: Array<string> = []
  for (const [key, value] of Object.entries(env)) {
    const ref = reference.exec(value)
    if (ref === null) {
      out[key] = value
      shown[key] = value
      continue
    }
    const name = ref[1] ?? ref[2]!
    const found = from[name]
    if (found === undefined || found === "") {
      unset.push(key)
      continue
    }
    out[key] = found
    shown[key] = "[hidden]"
    secrets.push(found)
  }
  return { env: out, promptEnv: shown, secrets, unset }
}

/**
 * One role's session from the agents config. The model is the role's own, else the board's
 * `<role>.model`; a model named in `models` brings its harness and id, any other value is passed as
 * the id to the role's harness. `from` is the runner's environment, for `$NAME` values.
 */
export const resolveAgent = (
  config: AgentsConfig,
  role: Role,
  boardSettings: Readonly<Record<string, string | undefined>> = {},
  from: Readonly<Record<string, string | undefined>> = {},
): Result.Result<SessionAgent, AgentsError> => {
  const file = config.file
  const own: RoleAgent = role === "owner" ? {} : file.roles?.[role] ?? {}
  const modelName = own.model ?? boardSettings[`${role}.model`]
  const named = modelName === undefined ? undefined : file.models?.[modelName]
  const harnessName = named?.harness ?? own.harness ?? file.defaultHarness ?? "claude"
  const harness = file.harnesses?.[harnessName]
  if (harness === undefined) {
    const via = named !== undefined ? `model ${modelName}` : own.harness !== undefined ? `role ${role}` : "defaultHarness"
    const known = Object.keys(file.harnesses ?? {})
    return Result.fail(
      new AgentsError({
        reason: `${via} names harness ${harnessName}, which the agents file does not define (it has: ${known.join(", ") || "none"})`,
      }),
    )
  }
  const id = named === undefined ? modelName : named.id
  const flag = harness.modelFlag ?? "--model"
  const command = [
    ...(own.command ?? harness.command),
    ...(id === undefined || flag === "" ? [] : [flag, id]),
    ...(own.args ?? []),
  ]
  const env = expand({ ...file.env, ...harness.env, ...own.env }, from)
  const prompt = config.prompts[role]
  return Result.succeed({
    harness: harnessName,
    ...(id === undefined || flag === "" ? {} : { model: id }),
    command,
    ...(harness.printArgs === undefined ? {} : { printArgs: harness.printArgs }),
    ...env,
    ...(prompt === undefined || prompt.trim() === "" ? {} : { prompt: prompt.trim() }),
    ...(config.template === undefined || config.template.trim() === "" ? {} : { template: config.template }),
  })
}

/**
 * Layer agents files: objects merge key by key, anything else (arrays included) is replaced, and
 * `null` removes a key. Later layers win.
 */
export const mergeLayers = (...layers: ReadonlyArray<unknown>): unknown => layers.reduce(mergeTwo, {})

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const mergeTwo = (base: unknown, over: unknown): unknown => {
  if (over === undefined) return base
  if (!isObject(base) || !isObject(over)) return over
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(over)) {
    if (value === null) delete out[key]
    else out[key] = mergeTwo(out[key], value)
  }
  return out
}

/** The agents config with nothing but the claude harness: what a runner without one uses. */
export const fallbackAgents: AgentsConfig = {
  file: { harnesses: { claude: { command: ["claude"] } } },
  prompts: {},
}
