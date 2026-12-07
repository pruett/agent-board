/**
 * `config init` adds the agent settings (harnesses, models, roles, env) to this machine's config
 * file, and writes its JSON Schema and the prompt files it points at; `config show` prints what
 * each role would run.
 */
import { Console, Effect, FileSystem, Option, Path, Result } from "effect"
import { Command, Flag } from "effect/cli"
import { mergeLayers, resolveAgent } from "@agent-board/runner"
import { builtInTexts } from "../assets.ts"
import { agentPart, agentRoles, builtInAgents, configDir, configJsonSchema, configSchemaPath, loadMachineAgents } from "../agentsConfig.ts"
import { Refused } from "../errors.ts"
import { json, printJson } from "../io.ts"
import { readRawConfig, readSettingsIfAny, settingsPath, writeRawConfig } from "../settings.ts"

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

export const init = Command.make(
  "init",
  { force: Flag.Boolean("force").pipe(Flag.withDescription("Replace files that exist"), Flag.withDefault(false)) },
  Effect.fn(function*({ force }) {
    const settings = yield* readSettingsIfAny()
    const path = yield* settingsPath()
    const paths = yield* Path.Path
    const dir = yield* configDir()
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
        return [role, { ...(own === undefined ? {} : { command: own }), promptFile: `prompts/${role}.md` }]
      })),
    }
    if (willWrite) {
      const { commands: _moved, $schema: _old, host: _retired, ...board } = Object.fromEntries(
        Object.entries(raw).filter(([key]) => !(key in agentPart(raw))),
      ) as Record<string, unknown>
      // The built-in texts stay under the machine's file (it overrides them in `prompt`); the
      // template and role prompts are written as files to edit instead.
      const { prompt: _texts, ...defaults } = builtInAgents as Record<string, unknown>
      const agents = mergeLayers({ templateFile: "prompts/template.md" }, defaults, migrated) as Record<string, unknown>
      yield* writeRawConfig({ $schema: "./config.schema.json", ...board, ...agents }, path)
      yield* Console.log(`wrote agent settings into ${path}${settings?.commands === undefined ? "" : " (commands moved in)"}`)
    } else {
      yield* Console.log(`kept  agent settings in ${path}`)
    }
    const files: Array<[string, string, boolean]> = [
      [yield* configSchemaPath(), JSON.stringify(configJsonSchema(), null, 2) + "\n", true],
      [paths.join(dir, "prompts", "template.md"), builtInTexts.template, force],
      ...agentRoles.map((r): [string, string, boolean] => [
        paths.join(dir, "prompts", `${r}.md`),
        builtInTexts.roles[r].trim() + "\n",
        force,
      ]),
    ]
    for (const [p, text, replace] of files) {
      const wrote = yield* write(p, text, replace)
      yield* Console.log(`${wrote ? "wrote" : "kept "} ${p}`)
    }
  }),
).pipe(Command.withDescription(
  "Add the agent settings (harnesses, models, roles, env) to this machine's config.json, with its schema and prompt files to edit; keeps what exists unless --force",
))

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
        ].join("\n"),
      )
    }
  }),
).pipe(Command.withDescription("Print each role's harness, model, command, env and prompt from the agents file"))

export const config = Command.make("config").pipe(
  Command.withDescription("This machine's config file, ~/.config/agent-board/config.json: board settings, harnesses, models, roles, env, prompts"),
  Command.withSubcommands([init, show]),
)

export const configCommands = [config] as const
