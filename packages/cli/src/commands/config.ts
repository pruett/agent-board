/**
 * `config init` adds the agent settings (harnesses, models, roles, env, prompt) to this machine's
 * config file, laid out and commented for a person to edit, with the role prompts and the template
 * inline as multi-line strings, and writes its JSON Schema beside it; `config show` prints what each
 * role would run.
 */
import { Console, Effect, FileSystem, Option, Path, Result } from "effect"
import { Command, Flag } from "effect/cli"
import { type AgentsConfig, mergeLayers, resolveAgent } from "@agent-board/runner"
import { builtInTexts } from "../assets.ts"
import { agentPart, agentRoles, builtInAgents, configJsonSchema, configSchemaPath, loadMachineAgents } from "../agentsConfig.ts"
import { Refused } from "../errors.ts"
import { json, printJson } from "../io.ts"
import { readRawConfig, readSettingsIfAny, schemaLine, settingsPath, writeConfigText } from "../settings.ts"
import { encodeToml } from "../toml.ts"

/** Write a file unless it exists (or `force`); whether it wrote. */
const write = (path: string, text: string, force: boolean) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    if (!force && (yield* fs.exists(path))) return false
    yield* fs.makeDirectory(paths.dirname(path), { recursive: true })
    yield* fs.writeFileString(path, text)
    return true
  }).pipe(Effect.mapError((cause) => new Refused({ message: `could not write ${path}: ${cause.message}` })))

/** The comments config init writes above each part of the file, by dotted path. */
const comments: Record<string, string> = {
  "": [
    "This machine's agent-board config. `agent-board init` writes the board settings at the top;",
    "`agent-board config init` wrote the agent settings below them. `agent-board config show` prints",
    "what each role would run, `agent-board prompt show <role>` the prompt it would get.",
    "",
    "The agent settings layer over the built-in ones: tables merge key by key, arrays and values",
    "are replaced. A key left out takes the built-in value.",
  ].join("\n"),
  defaultHarness: "The harness a role uses when nothing else names one.",
  harnesses: [
    "The agent programs and how to invoke them: command, the flag that picks a model (modelFlag),",
    "args every session gets (claude: --settings with the hooks that deny AskUserQuestion and vb or HTTP to the board), what a",
    "headless run puts before the prompt (printArgs), and env for every session it runs.",
  ].join("\n"),
  models: "Short names for models, each tied to the harness that runs it; `id` is what modelFlag passes.",
  roles: [
    "Per role: model (a name from [models]) or harness, args, env, and its prompt. The prompt here",
    "wins over the board's role description; `promptFile = \"prompts/lead.md\"` reads it from a file",
    "beside this one instead.",
  ].join("\n"),
  env: [
    "Variables every session gets. A value \"$NAME\" is read from the runner's environment when a",
    "session starts, and \"op://vault/item/field\" from 1Password by the runner (once per process);",
    "either is hidden in the prompt: TYPESAFE_API_KEY = \"op://Personal/Agent Board/TYPESAFE_API_KEY\".",
  ].join("\n"),
  prompt: [
    "The texts a session's prompt is made of. The template's placeholders: {{role}}, {{env}},",
    "{{commands}}, {{role_prompt}}, {{notes}}, {{task}}, {{manual}}. `templateFile` (a top-level key)",
    "reads the template from a file instead. Any other built-in text can be replaced here too:",
    "idle, reading, finishing, standing, notes, [prompt.commands] (one line per verb),",
    "[prompt.task] and [prompt.roles] (the role prompts a role without its own gets).",
  ].join("\n"),
}

export const init = Command.make(
  "init",
  { force: Flag.Boolean("force").pipe(Flag.withDescription("Replace agent settings that exist"), Flag.withDefault(false)) },
  Effect.fn(function*({ force }) {
    const settings = yield* readSettingsIfAny()
    const path = yield* settingsPath()
    const raw = yield* readRawConfig(path)
    const willWrite = force || Object.keys(agentPart(raw)).length === 0
    // The older `commands` move into the agent settings: one shared command becomes the claude
    // harness's, different ones become each role's own.
    const commands = settings?.commands ?? {}
    const distinct = [...new Set(Object.values(commands).map((c) => JSON.stringify(c)))]
    const shared = distinct.length === 1 && Object.keys(commands).length === agentRoles.length
      ? (JSON.parse(distinct[0]!) as ReadonlyArray<string>)
      : undefined
    const migrated = {
      ...(shared === undefined ? {} : { harnesses: { claude: { command: shared } } }),
      roles: Object.fromEntries(agentRoles.map((role) => {
        const own = shared === undefined ? commands[role] : undefined
        return [role, { ...(own === undefined ? {} : { command: own }), prompt: builtInTexts.roles[role].trim() + "\n" }]
      })),
      prompt: { template: builtInTexts.template },
    }
    if (willWrite) {
      const { commands: _moved, $schema: _old, host: _retired, ...board } = Object.fromEntries(
        Object.entries(raw).filter(([key]) => !(key in agentPart(raw))),
      ) as Record<string, unknown>
      // The other built-in texts stay under the machine's file (it overrides them in `prompt`); the
      // template and role prompts are written out to edit in place.
      const { prompt: _texts, ...defaults } = builtInAgents as Record<string, unknown>
      const agents = mergeLayers(defaults, migrated) as Record<string, unknown>
      const { defaultHarness, ...tables } = agents
      const text = encodeToml({ ...board, defaultHarness, ...tables }, { first: schemaLine, comments })
      yield* writeConfigText(text, path)
      yield* Console.log(`wrote agent settings into ${path}${settings?.commands === undefined ? "" : " (commands moved in)"}`)
    } else {
      yield* Console.log(`kept  agent settings in ${path}`)
    }
    const schema = yield* configSchemaPath()
    yield* write(schema, JSON.stringify(configJsonSchema(), null, 2) + "\n", true)
    yield* Console.log(`wrote ${schema}`)
  }),
).pipe(Command.withDescription(
  "Add the agent settings (harnesses, models, roles, env, prompts) to this machine's config.toml, commented, with its schema; keeps what exists unless --force",
))

/**
 * A role whose own `command` replaces its harness's command drops the harness's `args` too
 * (resolveAgent): for claude that is the --settings with the hooks that deny AskUserQuestion and vb or HTTP to the board.
 * The warning `config show` prints for it, or none.
 */
export const droppedArgsWarning = (
  agents: AgentsConfig,
  role: keyof NonNullable<AgentsConfig["file"]["roles"]>,
  harness: string,
): string | undefined => {
  const args = agents.file.harnesses?.[harness]?.args ?? []
  if (agents.file.roles?.[role]?.command === undefined || args.length === 0) return undefined
  const what = args.includes("--settings") && harness === "claude" ? " (--settings with the hooks that deny AskUserQuestion and vb or HTTP to the board)" : ""
  return `roles.${role}.command replaces the ${harness} harness's command and drops its args${what}, so this role's sessions run without them; put them in roles.${role}.command or roles.${role}.args`
}

export const show = Command.make(
  "show",
  { json },
  Effect.fn(function*(o) {
    const agents = yield* loadMachineAgents()
    const rows = agentRoles.map((role) => {
      const resolved = resolveAgent(agents, role, {}, process.env)
      return Result.isFailure(resolved)
        ? { role, error: resolved.failure.reason }
        : {
          role,
          harness: resolved.success.harness,
          ...(resolved.success.model === undefined ? {} : { model: resolved.success.model }),
          command: resolved.success.command,
          env: resolved.success.promptEnv,
          ...(resolved.success.unset.length === 0 ? {} : { unset: resolved.success.unset }),
          prompt: agents.file.roles?.[role]?.promptFile ??
            (agents.file.roles?.[role]?.prompt === undefined ? "board or built-in" : "inline (roles." + role + ".prompt)"),
          ...Option.match(Option.fromNullishOr(droppedArgsWarning(agents, role, resolved.success.harness)), {
            onNone: () => ({}),
            onSome: (warning) => ({ warning }),
          }),
        }
    })
    const path = yield* settingsPath()
    const own = Object.keys(agentPart(yield* readRawConfig(path))).length > 0
    if (o.json) return yield* printJson({ path, customized: own, roles: rows })
    yield* Console.log(`# ${path}${own ? "" : " (no agent settings: built-in defaults; run agent-board config init)"}`)
    yield* Console.log("# a role with no model here uses the board's <role>.model, else its harness's default\n")
    for (const row of rows) {
      if ("error" in row) {
        yield* Console.log(`${row.role}: error: ${row.error}`)
        continue
      }
      const env = Object.entries(row.env).map(([k, v]) => `${k}=${v}`).join(" ")
      yield* Console.log(
        [
          `${row.role}`,
          `  harness  ${row.harness}${Option.match(Option.fromNullishOr(row.model), { onNone: () => "", onSome: (m) => ` · ${m}` })}`,
          `  command  ${row.command.join(" ")}`,
          ...(env === "" ? [] : [`  env      ${env}`]),
          ...(row.unset === undefined ? [] : [`  unset    ${row.unset.join(", ")}`]),
          `  prompt   ${row.prompt}`,
          ...(row.warning === undefined ? [] : [`  warning  ${row.warning}`]),
        ].join("\n"),
      )
    }
  }),
).pipe(Command.withDescription("Print each role's harness, model, command, env and prompt from the agents file"))

export const config = Command.make("config").pipe(
  Command.withDescription("This machine's config file, ~/.config/agent-board/config.toml: board settings, harnesses, models, roles, env, prompts"),
  Command.withSubcommands([init, show]),
)

export const configCommands = [config] as const
