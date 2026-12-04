/**
 * `config init` writes this machine's agents file (harnesses, models, roles, env), its JSON Schema
 * and the prompt files it points at; `config show` prints what each role would run.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Console, Effect, Option, Result } from "effect"
import { Command, Flag } from "effect/cli"
import { defaultTemplate, mergeLayers, resolveAgent } from "@agent-board/runner"
import { builtInRole } from "../assets.ts"
import {
  agentRoles,
  agentsJsonSchema,
  agentsPath,
  agentsSchemaPath,
  builtInAgents,
  configDir,
  loadMachineAgents,
} from "../agentsConfig.ts"
import { Refused } from "../errors.ts"
import { json, printJson } from "../io.ts"
import { readSettingsIfAny, settingsPath, writeSettings } from "../settings.ts"

const write = (path: string, text: string, force: boolean) =>
  Effect.try({
    try: () => {
      if (existsSync(path) && !force) return false
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, text)
      return true
    },
    catch: (cause) => new Refused({ message: `could not write ${path}: ${String(cause)}` }),
  })

export const init = Command.make(
  "init",
  { force: Flag.Boolean("force").pipe(Flag.withDescription("Replace files that exist"), Flag.withDefault(false)) },
  Effect.fn(function*({ force }) {
    const settings = yield* readSettingsIfAny()
    const path = agentsPath()
    const willWrite = force || !existsSync(path)
    // The settings file's `commands` move into the agents file: one shared command becomes the
    // claude harness's, different ones become each role's own.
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
    const file = mergeLayers(
      { $schema: "./agents.schema.json", templateFile: "prompts/template.md" },
      builtInAgents,
      migrated,
    )
    const files: Array<[string, string, boolean]> = [
      [path, JSON.stringify(file, null, 2) + "\n", force],
      [agentsSchemaPath(), JSON.stringify(agentsJsonSchema(), null, 2) + "\n", true],
      [join(configDir(), "prompts", "template.md"), defaultTemplate, force],
      ...agentRoles.map((r): [string, string, boolean] => [
        join(configDir(), "prompts", `${r}.md`),
        (builtInRole(r) ?? "").trim() + "\n",
        force,
      ]),
    ]
    for (const [p, text, replace] of files) {
      const wrote = yield* write(p, text, replace)
      yield* Console.log(`${wrote ? "wrote" : "kept "} ${p}`)
    }
    if (willWrite && settings?.commands !== undefined) {
      const { commands: _moved, ...rest } = settings
      yield* writeSettings(rest, settingsPath())
      yield* Console.log(`moved commands from ${settingsPath()} into ${path}`)
    }
  }),
).pipe(Command.withDescription(
  "Write this machine's agents.json (harnesses, models, roles, env), its schema and prompt files to edit; keeps any that exist unless --force",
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
          prompt: agents.file.roles?.[role]?.promptFile ?? "board or built-in",
        }
    })
    const path = agentsPath()
    if (o.json) return yield* printJson({ path, exists: existsSync(path), roles: rows })
    yield* Console.log(`# ${path}${existsSync(path) ? "" : " (absent: built-in defaults; run agent-board config init)"}`)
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
  Command.withDescription("This machine's agents file, ~/.config/agent-board/agents.json: harnesses, models, roles, env, prompts"),
  Command.withSubcommands([init, show]),
)

export const configCommands = [config] as const
