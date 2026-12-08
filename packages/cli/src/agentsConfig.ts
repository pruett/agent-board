/**
 * The agent settings in this machine's config file, `~/.config/agent-board/config.toml`:
 * `harnesses`, `models`, `roles`, `env`, `templateFile`, `prompt`, `defaultHarness`, beside the board
 * settings. Every text a session's prompt is made of is in `prompt`; the built-in ones are there.
 * They layer over the built-in defaults (`packages/cli/config.defaults.toml`, compiled into the
 * binary): tables merge key by key, arrays and values are replaced. TOML has no null, so a machine
 * cannot remove a built-in key, only replace it. See `@agent-board/runner`'s agents.ts for what
 * each key means.
 *
 * The older `commands` (a command per role) still apply, under the file's own agent settings.
 * Read for every session, so an edit applies to the next one without restarting the runner.
 */
import { Effect, FileSystem, Option, Path, Result, Schema } from "effect"
import { type Role, roles } from "@agent-board/protocol"
import {
  type AgentsConfig,
  AgentsError,
  AgentsFile,
  mergeLayers,
  promptTexts,
  type PromptTexts,
  resolveAgent,
  type SessionAgent,
} from "@agent-board/runner"
import builtInFile from "../config.defaults.toml" with { type: "toml" }
import { Refused } from "./errors.ts"
import { BoardTable, expandHome, readRawConfig, readSettingsIfAny, Settings, settingsPath } from "./settings.ts"

type Env = Record<string, string | undefined>

/** The roles that run as agents. */
export const agentRoles = roles.filter((r): r is Exclude<Role, "owner"> => r !== "owner")

/** The folder that holds config.toml, its schema and any prompt files it names. */
export const configDir = (env: Env = process.env): Effect.Effect<string, never, Path.Path> =>
  Effect.gen(function*() {
    const path = yield* Path.Path
    return path.dirname(yield* settingsPath(env))
  })

/** Where config init writes the config file's JSON Schema, beside it. */
export const configSchemaPath = (env: Env = process.env): Effect.Effect<string, never, Path.Path> =>
  Effect.gen(function*() {
    const path = yield* Path.Path
    return path.join(yield* configDir(env), "config.schema.json")
  })

/** The built-in agent settings. */
export const builtInAgents: unknown = builtInFile

/** The config file's keys that are agent settings. */
export const agentKeys: ReadonlyArray<string> = Object.keys(AgentsFile.fields).filter((k) => k !== "$schema")

/** Only the agent settings of a config file. */
export const agentPart = (raw: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(raw).filter(([key]) => agentKeys.includes(key)))

/** The whole config file's JSON Schema (draft 2020-12), for editors. */
export const configJsonSchema = (): unknown => {
  const doc = Schema.toJsonSchemaDocument(Schema.Struct({ ...Settings.fields, board: Schema.optionalKey(BoardTable), ...AgentsFile.fields }))
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "agent-board config.toml",
    ...doc.schema,
    ...(Object.keys(doc.definitions).length === 0 ? {} : { $defs: doc.definitions }),
  }
}

/** The settings file's `commands`, as an agents layer. */
const legacyLayer = (settings: Settings | undefined): unknown =>
  settings?.commands === undefined
    ? {}
    : { roles: Object.fromEntries(Object.entries(settings.commands).map(([role, command]) => [role, { command }])) }

const readText = (path: string) =>
  FileSystem.FileSystem.use((fs) => fs.readFileString(path)).pipe(
    Effect.mapError((cause) => new AgentsError({ reason: `could not read ${path}: ${cause.message}` })),
  )

/** The built-in, legacy and machine layers, merged and decoded, with prompt and template files read. */
export const loadAgents = (
  options: { readonly env?: Env; readonly settings?: Settings | undefined } = {},
): Effect.Effect<AgentsConfig, AgentsError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const env = options.env ?? process.env
    const paths = yield* Path.Path
    const path = yield* settingsPath(env)
    const own = agentPart(yield* readRawConfig(path).pipe(Effect.mapError((e) => new AgentsError({ reason: e.message }))))
    const merged = mergeLayers(builtInAgents, legacyLayer(options.settings), own)
    const decoded = Schema.decodeUnknownResult(AgentsFile)(merged)
    if (Result.isFailure(decoded)) {
      return yield* new AgentsError({ reason: `${path}: ${decoded.failure.message.replace(/\n\s*/g, " ")}` })
    }
    const file = decoded.success
    const texts = promptTexts(file)
    if (Result.isFailure(texts)) return yield* new AgentsError({ reason: `${path}: ${texts.failure.reason}` })
    const where = (ref: string) => {
      const p = expandHome(ref)
      return paths.isAbsolute(p) ? p : paths.join(paths.dirname(path), p)
    }
    const prompts: Partial<Record<Role, string>> = {}
    for (const role of agentRoles) {
      const ref = file.roles?.[role]?.promptFile
      if (ref !== undefined) prompts[role] = yield* readText(where(ref))
    }
    const template = file.templateFile === undefined ? undefined : yield* readText(where(file.templateFile))
    return { file, prompts, ...(template === undefined ? {} : { template }) }
  })

/** The agents config with this machine's settings file, as a refusal on failure. */
export const loadMachineAgents = (env: Env = process.env): Effect.Effect<AgentsConfig, Refused, FileSystem.FileSystem | Path.Path> =>
  settingsPath(env).pipe(
    Effect.flatMap(readSettingsIfAny),
    Effect.flatMap((settings) => loadAgents({ env, settings })),
    Effect.mapError((e) => (e._tag === "Refused" ? e : new Refused({ message: e.reason }))),
  )

/** One role's session from the agents config and the board settings, as a refusal on failure. */
export const sessionAgent = (
  agents: AgentsConfig,
  role: Role,
  boardSettings: Readonly<Record<string, string | undefined>> = {},
): Effect.Effect<SessionAgent, Refused> =>
  Effect.fromResult(resolveAgent(agents, role, boardSettings, process.env)).pipe(
    Effect.mapError((e) => new Refused({ message: `agents file: ${e.reason}` })),
  )

/** The prompt's texts from the agents config, as a refusal when one is missing. */
export const agentTexts = (agents: AgentsConfig): Effect.Effect<PromptTexts, Refused> =>
  Effect.fromResult(promptTexts(agents.file)).pipe(Effect.mapError((e) => new Refused({ message: `agents file: ${e.reason}` })))

/**
 * The role prompt a session gets: the role's own in the agents file (`promptFile` or `prompt`),
 * else the board's, else the built-in from the agents file's `prompt.roles`.
 */
export const rolePrompt = (
  agent: SessionAgent,
  role: Role,
  texts: PromptTexts,
  board: Option.Option<string> = Option.none(),
): string => agent.prompt ?? Option.getOrElse(board, () => (role === "owner" ? "" : texts.roles[role]))
