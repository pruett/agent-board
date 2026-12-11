/**
 * This machine's config folder, `~/.config/agent-board/` (`$XDG_CONFIG_HOME/agent-board/`):
 * config.toml, its JSON Schema, and the phase files under `phases/`. agent-board reads only this
 * folder. `config init` writes it from the template (packages/cli/template/); `config init --update`
 * adds the keys and files an existing folder lacks, never changing what it has; `config show`
 * prints the folder and what each role would run.
 */
import { Console, Effect, FileSystem, Option, Path, Result } from "effect"
import { Command, Flag } from "effect/cli"
import { type AgentsConfig, resolveAgent } from "@agent-board/runner"
import { agentRoles, configJsonSchema, configSchemaPath, loadMachineAgents } from "../agentsConfig.ts"
import { Refused } from "../errors.ts"
import { json, printJson } from "../io.ts"
import { readConfigText, settingsPath, writeConfigText } from "../settings.ts"
import { templateConfig, templateConfigText, templateFiles, updateHint } from "../template.ts"
import { addMissing, missingPaths, parseToml } from "../toml.ts"

/** What writing the config folder did: each key and file it added, and what it could not place. */
export interface FolderWritten {
  readonly dir: string
  /** config.toml written whole: there was none. */
  readonly created: boolean
  readonly keys: ReadonlyArray<string>
  readonly files: ReadonlyArray<string>
  /** Keys the template has that could not be added without changing the file; add them by hand. */
  readonly left: ReadonlyArray<string>
}

/**
 * Write the config folder from the template: the whole folder when it has no config.toml; with
 * `update`, the keys config.toml lacks and the phase files the folder lacks, never anything it has.
 * Without `update`, an existing config.toml is refused. Always rewrites config.schema.json.
 */
export const writeConfigFolder = (
  options: { readonly update: boolean; readonly env?: Record<string, string | undefined> },
): Effect.Effect<FolderWritten, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const configPath = yield* settingsPath(options.env ?? process.env)
    const dir = paths.dirname(configPath)
    const text = yield* readConfigText(configPath)
    let keys: ReadonlyArray<string> = []
    let left: ReadonlyArray<string> = []
    if (text === undefined) {
      yield* writeConfigText(templateConfigText, configPath)
    } else {
      if (!options.update) {
        return yield* new Refused({ message: `${configPath} exists; ${updateHint} to add what it lacks` })
      }
      const done = addMissing(text, templateConfigText)
      if (done === undefined) {
        return yield* new Refused({
          message: `could not add the missing keys to ${configPath} without changing it (is it TOML?); add them by hand from packages/cli/template/config.toml`,
        })
      }
      if (done.added.length > 0) yield* writeConfigText(done.text, configPath)
      keys = done.added
      left = done.left
    }
    const files: Array<string> = []
    for (const [file, body] of Object.entries(templateFiles)) {
      const target = paths.join(dir, file)
      if (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false))) continue
      yield* Effect.gen(function*() {
        yield* fs.makeDirectory(paths.dirname(target), { recursive: true })
        yield* fs.writeFileString(target, body)
      }).pipe(Effect.mapError((cause) => new Refused({ message: `could not write ${target}: ${cause.message}` })))
      files.push(file)
    }
    const schema = yield* configSchemaPath(options.env ?? process.env)
    yield* fs.writeFileString(schema, JSON.stringify(configJsonSchema(), null, 2) + "\n").pipe(
      Effect.mapError((cause) => new Refused({ message: `could not write ${schema}: ${cause.message}` })),
    )
    return { dir, created: text === undefined, keys, files, left }
  })

/** The lines `config init` prints for what it wrote. */
export const writtenLines = (w: FolderWritten): ReadonlyArray<string> => [
  ...(w.created ? [`wrote ${w.dir}/config.toml`] : w.keys.map((k) => `added ${k}`)),
  ...w.files.map((f) => `wrote ${w.dir}/${f}`),
  `wrote ${w.dir}/config.schema.json`,
  ...w.left.map((k) => `could not add ${k}: add it by hand from packages/cli/template/config.toml`),
  ...(!w.created && w.keys.length === 0 && w.files.length === 0 ? [`${w.dir} has every key and file; nothing added`] : []),
]

export const init = Command.make(
  "init",
  {
    update: Flag.Boolean("update").pipe(
      Flag.withDescription("Add the keys config.toml lacks and the phase files the folder lacks; never changes what is there"),
      Flag.withDefault(false),
    ),
    json,
  },
  Effect.fn(function*({ update, json }) {
    const written = yield* writeConfigFolder({ update })
    if (json) return yield* printJson(written)
    for (const line of writtenLines(written)) yield* Console.log(line)
  }),
).pipe(Command.withDescription(
  "Write this machine's config folder (~/.config/agent-board/: config.toml, phases/, config.schema.json) from the template; --update adds what an existing one lacks",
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
    const path = yield* settingsPath()
    const paths = yield* Path.Path
    const dir = paths.dirname(path)
    const text = yield* readConfigText(path)
    if (text === undefined) return yield* new Refused({ message: `no config file at ${path}; ${updateHint}` })
    const parsed = parseToml(text)
    const missing = Result.isSuccess(parsed) ? missingPaths(parsed.success, templateConfig as Record<string, unknown>) : []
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
            (agents.file.roles?.[role]?.prompt === undefined ? "board, else prompt.roles." + role : "inline (roles." + role + ".prompt)"),
          ...Option.match(Option.fromNullishOr(droppedArgsWarning(agents, role, resolved.success.harness)), {
            onNone: () => ({}),
            onSome: (warning) => ({ warning }),
          }),
        }
    })
    const set = agents.phases
    const phases = set === undefined ? [] : [...new Set([...set.order, ...Object.keys(set.phases), ...Object.keys(set.broken ?? {})])].map((name) => {
      const phase = set.phases[name]
      return phase === undefined
        ? { name, error: set.broken?.[name] ?? "not loaded" }
        : { name, timeBox: phase.config.time_box, files: ["prompt", ...Object.keys(phase.files)].map((f) => `phases/${name}/${f}.md`), skills: (phase.skills ?? []).map((s) => s.name) }
    })
    if (o.json) {
      return yield* printJson({
        dir,
        path,
        roles: rows,
        ...(set === undefined ? { phasesError: agents.phasesError } : { order: set.order, phases }),
        missing,
      })
    }
    yield* Console.log(`# folder ${dir}`)
    yield* Console.log(`# config ${path}`)
    if (missing.length > 0) yield* Console.log(`# missing ${missing.join(", ")}: ${updateHint}`)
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
    if (set === undefined) return yield* Console.log(`\nphases: error: ${agents.phasesError}`)
    yield* Console.log(`\nphases ${set.order.join(" → ")}`)
    for (const p of phases) {
      yield* Console.log(
        "error" in p
          ? `${p.name}: error: ${p.error}`
          : `${p.name.padEnd(8)} ${p.timeBox.padEnd(4)} ${p.files.join(" ")}${p.skills.length === 0 ? "" : ` · skills ${p.skills.join(", ")}`}`,
      )
    }
  }),
).pipe(Command.withDescription("Print the config folder, each role's harness, model, command, env and prompt, and the phases, from config.toml"))

export const config = Command.make("config").pipe(
  Command.withDescription(
    "This machine's config folder, ~/.config/agent-board/: config.toml (board settings, harnesses, models, roles, env, prompts, pipeline, phases, intents) and phases/",
  ),
  Command.withSubcommands([init, show]),
)

export const configCommands = [config] as const
