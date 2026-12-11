/**
 * How each role's agent runs, as data: the agent settings in the machine's config file. One place for the dynamic
 * parts of a session that used to live in code or in scattered files:
 *
 * - `harnesses`: the agent programs and how to invoke them (`claude`, `codex`): the command, the
 *   flag that picks a model, arguments every session gets (claude: `--settings` with the hook that
 *   denies AskUserQuestion), the arguments a headless run puts before the prompt, extra env.
 * - `models`: short names for models, each tied to the harness that runs it (`fable` → claude,
 *   `claude-fable-5-2`).
 * - `roles`: per role, its model (or harness), extra arguments, env, and prompt (inline or a file).
 * - `env`: variables every session gets; `templateFile`: the prompt template, a file.
 * - `agents` and `routes`: the agents a phase's task may go to (how each is reached, how it gets
 *   skills) and the default one per kind of task (docs/design/phases.md, "Agents and routes").
 * - `prompt`: every text a session's prompt is made of: the template, the idle text, one line per
 *   verb, the reading, finishing and standing lines, the task section's pieces and the built-in
 *   role prompts. A text is a string, or an array of lines joined with newlines.
 *
 * An env value `"$NAME"` (or `"${NAME}"`) is read from the runner's own environment when a session
 * starts, so keys need not sit in the file; such values reach the session but are hidden in its
 * prompt and cut out of what the runner logs and posts. A value `"op://vault/item/field"` is a
 * 1Password reference: the runner reads it (once per process, see the CLI's opRef.ts) and the session
 * gets the value; one the runner cannot read fails the task with the reason.
 *
 * This module is pure: the CLI reads and layers the settings (built-in, then the machine's), and
 * `resolveAgent` turns the result into one session's command and environment.
 */
import { Data, Result, Schema } from "effect"
import type { IntentsFile, Role } from "@agent-board/protocol"

const Command = Schema.Array(Schema.String).check(Schema.isMinLength(1, { message: "must name a program" }))
const Env = Schema.Record(Schema.String, Schema.String)

/** A text in the agents file: a string, or an array of lines joined with newlines. */
export const Text = Schema.Union([Schema.String, Schema.Array(Schema.String)]).annotate({
  description: "A text: a string, or an array of lines joined with newlines.",
})
export type Text = typeof Text.Type

/** A text as written in the agents file: a string, or its lines joined with newlines. */
export const joinText = (text: Text): string => (typeof text === "string" ? text : text.join("\n"))

const text = (description: string) => Schema.optionalKey(Text.annotate({ description }))

/** An agent program and how to invoke it. */
export const Harness = Schema.Struct({
  /** The program and its fixed flags, without model or prompt, e.g. ["claude", "--permission-mode", "auto"]. */
  command: Command.annotate({ description: "The program and its fixed flags, without model or prompt, e.g. [\"claude\", \"--permission-mode\", \"auto\"]." }),
  /** The model id a session gets when its role, the board and its model name give none. */
  model: Schema.optionalKey(Schema.String.annotate({ description: "The model id a session gets when its role, the board and its model name give none, e.g. \"fusion\" for devin." })),
  /** The flag before a model id; default `--model`. Empty: this harness takes no model. */
  modelFlag: Schema.optionalKey(Schema.String.annotate({ description: "The flag before a model id; default `--model`. Empty: this harness takes no model." })),
  /** Arguments every session of this harness gets, after the command and model flag, before the role's args; a role's `command` drops them. */
  args: Schema.optionalKey(Schema.Array(Schema.String).annotate({
    description: "Arguments every session of this harness gets, after the command and model flag, before the role's args (claude: --settings with the hook that denies AskUserQuestion). A role's command replaces them with the harness's command.",
  })),
  /** The arguments a headless run puts before the prompt (claude: ["-p"], codex: ["exec"]); the host's default when absent. */
  printArgs: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: "The arguments a headless run puts before the prompt (claude: [\"-p\"], codex: [\"exec\"]); the host's default when absent." })),
  /** The arguments an interactive run puts right before the prompt (devin: ["--"]); none when absent. */
  promptArgs: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: "The arguments an interactive run puts right before the prompt (devin: [\"--\"]); none when absent." })),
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
  /** Replaces the harness's command, and its args, for this role. */
  command: Schema.optionalKey(Command.annotate({ description: "Replaces the harness's command, and its args, for this role." })),
  /** Added after the command (and model flag). */
  args: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: "Added after the command (and model flag)." })),
  /** Variables for this role's sessions; win over the harness's and the file's. */
  env: Schema.optionalKey(Env.annotate({ description: "Variables for this role's sessions; win over the harness's and the file's." })),
  /** The role prompt, a Markdown file (relative to the agents file); wins over the board's role description. */
  promptFile: Schema.optionalKey(Schema.String.annotate({ description: "The role prompt, a Markdown file (relative to the agents file); wins over the board's role description." })),
  /** The role prompt, inline; wins over the board's role description. `promptFile` wins over it. */
  prompt: text("The role prompt, inline; wins over the board's role description. promptFile wins over it."),
  /** The phase whose prompt this role's sessions get as their whole head, in place of the template. */
  phase: Schema.optionalKey(Schema.String.annotate({
    description: "The phase (a folder under phases/) whose prompt.md this role's sessions get as their whole head, in place of prompt.template.",
  })),
})
export type RoleAgent = typeof RoleAgent.Type

/** The texts a session's prompt is made of; see `buildPrompt` for the placeholders. */
export const PromptConfig = Schema.Struct({
  /** The template every prompt is rendered from; `templateFile` wins over it. */
  template: text(
    "The template every prompt is rendered from; templateFile wins over it. Placeholders: {{role}}, {{env}}, {{commands}}, {{role_prompt}}, {{notes}}, {{task}}, {{manual}}.",
  ),
  /** What the idle orchestrator (`agent-board up`) is told in place of a task. */
  idle: text("What the idle orchestrator (agent-board up) is told in place of a task."),
  /** One line per verb, keyed by the verb: how to call it and what it does. */
  commands: Schema.optionalKey(
    Schema.Record(Schema.String, Text).annotate({ description: "One line per verb, keyed by the verb: how to call it and what it does." }),
  ),
  /** The line for the reading commands, after the verbs. */
  reading: text("The line for the reading commands, after the verbs."),
  /** How a task ends; `{{finishing_verbs}}` lists the role's finishing verbs. */
  finishing: text("How a task ends; {{finishing_verbs}} lists the role's finishing verbs."),
  /** For a role that waits: how a standing session takes its tasks. */
  standing: text("For a role that waits: how a standing session takes its tasks."),
  /** The notes section's heading. */
  notes: text("The notes section's heading."),
  /** The task section's pieces. */
  task: Schema.optionalKey(
    Schema.Struct({
      heading: text("The task section's heading; {{task_id}}."),
      from: text("Who sent the task and where; {{from}}, {{for}}, {{channel}}, {{project}} (task.project filled, or nothing), {{kind}}."),
      project: text("How the task's project shows in the from line; {{project}}."),
      brief: text("The brief's heading."),
      thread: text("The thread's heading."),
      assigned: text("The heading over the tasks assigned from this one."),
      tag: text("For a role that waits: which task to name with --task; {{task_id}}."),
    }).annotate({ description: "The task section's pieces." }),
  ),
  /** The built-in role prompts; the board's role description and the role's own prompt win over them. */
  roles: Schema.optionalKey(
    Schema.Struct({
      orchestrator: text("The orchestrator's built-in role prompt."),
      lead: text("The lead's built-in role prompt."),
      implementer: text("The implementer's built-in role prompt."),
      reviewer: text("The reviewer's built-in role prompt."),
      researcher: text("The researcher's built-in role prompt."),
    }).annotate({
      description: "The built-in role prompts; the board's role description and roles.<role>.prompt or promptFile win over them.",
    }),
  ),
})
export type PromptConfig = typeof PromptConfig.Type

/** An agent a phase's task may go to: how it is reached and how it gets its skills. */
export const AgentEntry = Schema.Struct({
  /** local: a runner on this machine starts it; push: a cloud host starts it; pull: it claims through the gateway. */
  reach: Schema.Literals(["local", "push", "pull"]).annotate({
    description: "local: a runner on this machine starts it; push: a cloud host starts the vendor session; pull: the bot claims through the gateway.",
  }),
  /** How it gets skills: cli (`agent-board skill show`), mcp (the `get_skill` tool) or inline (in its prompt). */
  skills: Schema.Literals(["cli", "mcp", "inline"]).annotate({
    description: "How it gets skills: cli (agent-board skill show), mcp (the get_skill tool) or inline (in its prompt).",
  }),
  /** A few words on what it is, shown beside its name in the plan prompt's Agents section. */
  about: Schema.optionalKey(Schema.String.annotate({ description: "A few words on what it is, shown beside its name in the plan prompt." })),
  /** For reach = local: the harness (a key of `harnesses`) a session of a task routed here runs, over its role's. */
  harness: Schema.optionalKey(Schema.String.annotate({
    description: "For reach = local: the harness (a key of harnesses) a session of a task routed to this agent runs, over its role's.",
  })),
  /** For reach = local: the model (a key of `models`, or a raw id for the harness) such a session gets, over its role's. */
  model: Schema.optionalKey(Schema.String.annotate({
    description: "For reach = local: the model (a key of models, or a raw id for the harness) a session of a task routed to this agent gets, over its role's.",
  })),
})
export type AgentEntry = typeof AgentEntry.Type

/**
 * The default agent per kind of task: `<phase> = "<agent>"`, or `<phase>.<area> = "<agent>"` for a
 * phase whose tasks differ by area (`build.web`). A kind with no route is open for any bot to claim.
 */
export const Routes = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)])).annotate({
  description: "The default agent per kind of task: <phase> = \"<agent>\", or <phase>.<area> = \"<agent>\" (build.web). No route: open for any bot to claim.",
})
export type Routes = typeof Routes.Type

/** The agents file. Every key is optional; the built-in file fills what the machine's leaves out. */
export const AgentsFile = Schema.Struct({
  $schema: Schema.optionalKey(Schema.String),
  /** The harness a role uses when nothing else names one; default `claude`. */
  defaultHarness: Schema.optionalKey(Schema.String.annotate({ description: "The harness a role uses when nothing else names one; default `claude`." })),
  /** The prompt template (see `buildPrompt`), a file relative to the agents file. */
  templateFile: Schema.optionalKey(Schema.String.annotate({ description: "The prompt template (see `buildPrompt`), a file relative to the agents file." })),
  /** Variables every session gets. */
  env: Schema.optionalKey(Env.annotate({ description: "Variables every session gets." })),
  /** The texts every prompt is made of. */
  prompt: Schema.optionalKey(
    PromptConfig.annotate({ description: "The texts every prompt is made of: template, idle, commands, reading, finishing, standing, notes, task, roles." }),
  ),
  harnesses: Schema.optionalKey(Schema.Record(Schema.String, Harness)),
  /** The agents a route may name: how each is reached and gets skills. */
  agents: Schema.optionalKey(Schema.Record(Schema.String, AgentEntry).annotate({ description: "The agents a route may name: reach and skills." })),
  /** The default agent per kind of task; see `Routes`. */
  routes: Schema.optionalKey(Routes),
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

/**
 * A phase's `phase.toml` (docs/design/phases.md, "Phases"): its name, the record it takes, what it
 * puts out, and how long a session of it may run. No agent: a phase never names its agent.
 */
export const PhaseFile = Schema.Struct({
  name: Schema.String,
  /** The record the phase starts from (the owner's request, a task row of the PRD, ...). */
  takes: Schema.String,
  /** What the phase leaves behind. */
  output: Schema.String,
  /** How long one session may run: a number and s, m or h (`45m`). */
  time_box: Schema.String.check(Schema.isPattern(/^[0-9]+(s|m|h)$/, { message: "time_box is a number and s, m or h, e.g. 45m" })),
})
export type PhaseFile = typeof PhaseFile.Type

/** `pipeline.toml`: the default order of the phases; an agent may enter at any of them. */
export const PipelineFile = Schema.Struct({ order: Schema.Array(Schema.String) })
export type PipelineFile = typeof PipelineFile.Type

/**
 * A skill: a folder with a `SKILL.md`, named by its folder. `description` is its front matter's (or
 * its first line of text); `text` is the whole file; `source` says where it was found, for logs.
 */
export interface Skill {
  readonly name: string
  readonly description: string
  readonly text: string
  readonly source: string
}

/** One phase as loaded: its `phase.toml`, its `prompt.md`, its other Markdown files by stem (`prd`), and its skills. */
export interface Phase {
  readonly config: PhaseFile
  readonly prompt: string
  readonly files: Readonly<Record<string, string>>
  /** The skills shipped with the phase (`phases/<name>/skills/<skill>/SKILL.md`), the machine's over them. */
  readonly skills?: ReadonlyArray<Skill>
}

/** Every phase, the pipeline's order and the intents: shipped defaults with the machine's files over them. */
export interface PhaseSet {
  readonly order: ReadonlyArray<string>
  readonly phases: Readonly<Record<string, Phase>>
  /** Phases whose files did not load, with why: a session or command that uses one fails with it. */
  readonly broken?: Readonly<Record<string, string>>
  readonly intents: IntentsFile
}

/** The agents file as the runner uses it: decoded, with its prompt and template files read. */
export interface AgentsConfig {
  readonly file: AgentsFile
  /** Each role's prompt, from its `promptFile`. */
  readonly prompts: Partial<Record<Role, string>>
  /** The template, from `templateFile`. */
  readonly template?: string
  /** The phases (shipped, with the machine's files over them); a role with a `phase` gets its prompt. */
  readonly phases?: PhaseSet
  /** Why the phases could not be read at all; only a session of a role with a `phase` fails with it. */
  readonly phasesError?: string
  /** The task repo's skills, read from a session's workspace (`.agents/skills`, else `.claude/skills`). */
  readonly repoSkills?: (workspace: string) => ReadonlyArray<Skill>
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
  /** What an interactive run puts right before the prompt, when the harness says. */
  readonly promptArgs?: ReadonlyArray<string>
  /** Every variable the session gets from the agents file. */
  readonly env: Readonly<Record<string, string>>
  /** The same, with values read from the runner's environment shown as `[hidden]`: for the prompt. */
  readonly promptEnv: Readonly<Record<string, string>>
  /** Values read from the runner's environment, to cut out of logs. */
  readonly secrets: ReadonlyArray<string>
  /** Variables named by `$NAME` that the runner's environment does not have; left out. */
  readonly unset: ReadonlyArray<string>
  /** Why each `op://` value that could not be read was not, naming the variable and reference; left out. */
  readonly unresolved: ReadonlyArray<string>
  readonly prompt?: string
  readonly template?: string
  /** The phase whose prompt the session gets, from the role's `phase`. */
  readonly phase?: string
}

const reference = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/

/** Whether a value is a 1Password reference, `op://vault/item/field` (names may contain spaces). */
export const isOpReference = (value: unknown): value is string =>
  typeof value === "string" && /^op:\/\/[^/]+\/[^/]+\/[^/].*$/.test(value)

/** Reads an `op://` reference; the error is a reason naming it, never a value. */
export type ResolveRef = (ref: string) => Result.Result<string, string>

/**
 * `$NAME` and `${NAME}` read from `from`; `op://` references read with `resolveRef` (without one,
 * left out and shown as written: nothing here reads them); any other value is literal.
 */
const expand = (
  env: Readonly<Record<string, string>>,
  from: Readonly<Record<string, string | undefined>>,
  resolveRef?: ResolveRef,
) => {
  const out: Record<string, string> = {}
  const shown: Record<string, string> = {}
  const secrets: Array<string> = []
  const unset: Array<string> = []
  const unresolved: Array<string> = []
  for (const [key, value] of Object.entries(env)) {
    if (isOpReference(value)) {
      if (resolveRef === undefined) {
        shown[key] = value
        continue
      }
      const read = resolveRef(value)
      if (Result.isFailure(read)) {
        unresolved.push(`env ${key}: ${read.failure}`)
        continue
      }
      out[key] = read.success
      shown[key] = "[hidden]"
      secrets.push(read.success)
      continue
    }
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
  return { env: out, promptEnv: shown, secrets, unset, unresolved }
}

/**
 * One role's session from the agents config. The model is the role's own, else the board's
 * `<role>.model`; a model named in `models` brings its harness and id, any other value is passed as
 * the id to the role's harness. `from` is the runner's environment, for `$NAME` values;
 * `resolveRef` reads `op://` values (see `expand`).
 *
 * `agent`: the `[agents]` entry the task is routed to (its `ab.agent`). When that entry names a
 * `model`, or a `harness` other than the role's, they win over the role's and the board's: a review routed to `codex` runs
 * codex, whatever the reviewer role's own harness is. The role's `command` and `args` belong to
 * its own harness, so they are left out then; its env, prompt and phase stay.
 */
export const resolveAgent = (
  config: AgentsConfig,
  role: Role,
  boardSettings: Readonly<Record<string, string | undefined>> = {},
  from: Readonly<Record<string, string | undefined>> = {},
  resolveRef?: ResolveRef,
  agent?: string,
): Result.Result<SessionAgent, AgentsError> => {
  const file = config.file
  const roleOwn: RoleAgent = role === "owner" ? {} : file.roles?.[role] ?? {}
  const routed = agent === undefined ? undefined : file.agents?.[agent]
  // The role's own harness, as it would resolve: an agent naming that same harness changes nothing.
  const roleModel = roleOwn.model ?? boardSettings[`${role}.model`]
  const roleHarness = (roleModel === undefined ? undefined : file.models?.[roleModel]?.harness) ?? roleOwn.harness ?? file.defaultHarness ?? "claude"
  const byAgent = routed?.model !== undefined || (routed?.harness !== undefined && routed.harness !== roleHarness)
  const { command: _command, args: _args, model: _model, harness: _harness, ...kept } = roleOwn
  const own: RoleAgent = byAgent
    ? { ...kept, ...(routed!.harness === undefined ? {} : { harness: routed!.harness }), ...(routed!.model === undefined ? {} : { model: routed!.model }) }
    : roleOwn
  const modelName = own.model ?? (byAgent ? undefined : boardSettings[`${role}.model`])
  const named = modelName === undefined ? undefined : file.models?.[modelName]
  const harnessName = named?.harness ?? own.harness ?? file.defaultHarness ?? "claude"
  const harness = file.harnesses?.[harnessName]
  if (harness === undefined) {
    const via = named !== undefined
      ? `model ${modelName}`
      : routed?.harness !== undefined
      ? `agent ${agent}`
      : own.harness !== undefined
      ? `role ${role}`
      : "defaultHarness"
    const known = Object.keys(file.harnesses ?? {})
    return Result.fail(
      new AgentsError({
        reason: `${via} names harness ${harnessName}, which the agents file does not define (it has: ${known.join(", ") || "none"})`,
      }),
    )
  }
  // The role's or board's model, else the harness's own default.
  const id = (named === undefined ? modelName : named.id) ?? harness.model
  const flag = harness.modelFlag ?? "--model"
  const command = [
    ...(own.command ?? harness.command),
    ...(id === undefined || flag === "" ? [] : [flag, id]),
    // A role's own command is a different program line: the harness's args may not fit it.
    ...(own.command === undefined ? harness.args ?? [] : []),
    ...(own.args ?? []),
  ]
  const env = expand({ ...file.env, ...harness.env, ...own.env }, from, resolveRef)
  const prompt = config.prompts[role] ?? (own.prompt === undefined ? undefined : joinText(own.prompt))
  return Result.succeed({
    harness: harnessName,
    ...(id === undefined || flag === "" ? {} : { model: id }),
    command,
    ...(harness.printArgs === undefined ? {} : { printArgs: harness.printArgs }),
    ...(harness.promptArgs === undefined ? {} : { promptArgs: harness.promptArgs }),
    ...env,
    ...(prompt === undefined || prompt.trim() === "" ? {} : { prompt: prompt.trim() }),
    ...(config.template === undefined || config.template.trim() === "" ? {} : { template: config.template }),
    ...(own.phase === undefined ? {} : { phase: own.phase }),
  })
}

/**
 * Layer agents files: objects merge key by key, anything else (arrays included) is replaced, and
 * `null` removes a key (the config file is TOML, which has no null; only layers built in code use
 * it). Later layers win.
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
