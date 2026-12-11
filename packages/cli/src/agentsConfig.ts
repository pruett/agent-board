/**
 * The agent settings in this machine's config file, `~/.config/agent-board/config.toml`:
 * `harnesses`, `models`, `roles`, `env`, `templateFile`, `prompt`, `defaultHarness`, `agents` and
 * `routes`, beside the board settings. Every text a session's prompt is made of is in `prompt`. The
 * file is the whole config: nothing is built in. `agent-board config init` writes it from the
 * template (packages/cli/template/), and a key it lacks is an error naming it, with the fix
 * (`agent-board config init --update`). See `@agent-board/runner`'s agents.ts for what each key means.
 *
 * The phases beside them (`[pipeline]`, `[phases.<name>]`, `[intents.<intent>]` and the `phases/`
 * folder; see phases.ts) are read with them.
 *
 * The older `commands` (a command per role) still apply, under the file's own agent settings.
 * Read for every session, so an edit applies to the next one without restarting the runner.
 */
import { Effect, FileSystem, Option, Path, Redacted, Result, Schema } from "effect"
import { IntentsFile, type Role, roles } from "@agent-board/protocol"
import {
  type AgentsConfig,
  AgentsError,
  AgentsFile,
  mergeLayers,
  promptTexts,
  PipelineFile,
  type PromptTexts,
  resolveAgent,
  type SessionAgent,
} from "@agent-board/runner"
import { Refused } from "./errors.ts"
import { loadPhases, PhasesTable } from "./phases.ts"
import { repoSkills } from "./skills.ts"
import { isOpReference, readOpRef, tokenEnvName } from "./opRef.ts"
import { primeOpRef } from "./opShare.ts"
import {
  BoardTable,
  expandHome,
  GatewayTable,
  OwnerTable,
  readConfigText,
  readRawConfig,
  readSettingsIfAny,
  RemoteTable,
  Settings,
  settingsPath,
  tokenOpReference,
} from "./settings.ts"
import { updateHint } from "./template.ts"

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

/** The config file's keys that are agent settings. */
export const agentKeys: ReadonlyArray<string> = Object.keys(AgentsFile.fields).filter((k) => k !== "$schema")

/** Only the agent settings of a config file. */
export const agentPart = (raw: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(raw).filter(([key]) => agentKeys.includes(key)))

/** The whole config file's JSON Schema (draft 2020-12), for editors. */
export const configJsonSchema = (): unknown => {
  const doc = Schema.toJsonSchemaDocument(Schema.Struct({
    ...Settings.fields,
    board: Schema.optionalKey(BoardTable),
    gateway: Schema.optionalKey(GatewayTable),
    remote: Schema.optionalKey(RemoteTable),
    owner: Schema.optionalKey(OwnerTable),
    ...AgentsFile.fields,
    pipeline: Schema.optionalKey(PipelineFile.annotate({ description: "The phases' default order." })),
    phases: Schema.optionalKey(PhasesTable.annotate({ description: "One table per phase; its prompt is phases/<name>/prompt.md beside this file." })),
    intents: Schema.optionalKey(IntentsFile.annotate({ description: "The six intents: meaning, goes_to, do." })),
  }))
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

/** The agent keys a session needs; a file without one is refused, naming it. */
const requiredKeys: ReadonlyArray<string> = ["harnesses", "prompt"]

/** The config file's agent settings (over the legacy `commands`), decoded, with prompt and template files read. */
export const loadAgents = (
  options: { readonly env?: Env; readonly settings?: Settings | undefined } = {},
): Effect.Effect<AgentsConfig, AgentsError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const env = options.env ?? process.env
    const paths = yield* Path.Path
    const path = yield* settingsPath(env)
    const asAgentsError = (e: Refused) => new AgentsError({ reason: e.message })
    if ((yield* readConfigText(path).pipe(Effect.mapError(asAgentsError))) === undefined) {
      return yield* new AgentsError({ reason: `no config file at ${path}; ${updateHint}` })
    }
    const raw = yield* readRawConfig(path).pipe(Effect.mapError(asAgentsError))
    const lacking = requiredKeys.filter((key) => raw[key] === undefined)
    if (lacking.length > 0) {
      return yield* new AgentsError({ reason: `${path} has no ${lacking.map((k) => `[${k}]`).join(", ")}; ${updateHint}` })
    }
    const merged = mergeLayers(legacyLayer(options.settings), agentPart(raw))
    const decoded = Schema.decodeUnknownResult(AgentsFile)(merged)
    if (Result.isFailure(decoded)) {
      return yield* new AgentsError({ reason: `${path}: ${decoded.failure.message.replace(/\n\s*/g, " ")}; ${updateHint}` })
    }
    const file = decoded.success
    const texts = promptTexts(file)
    if (Result.isFailure(texts)) return yield* new AgentsError({ reason: `${path}: ${texts.failure.reason}; ${updateHint}` })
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
    // The phases fail only what uses them: a role with a phase, or prompt show <phase>.
    const phases = yield* Effect.result(loadPhases(raw, path))
    return {
      file,
      prompts,
      ...(Result.isSuccess(phases) ? { phases: phases.success } : { phasesError: phases.failure.reason }),
      ...(template === undefined ? {} : { template }),
      // {{skills}} lists the task repo's skills too, from the session's workspace.
      repoSkills: (workspace: string) => repoSkills(expandHome(workspace)),
    }
  })

/** The agents config with this machine's settings file, as a refusal on failure. */
export const loadMachineAgents = (env: Env = process.env): Effect.Effect<AgentsConfig, Refused, FileSystem.FileSystem | Path.Path> =>
  settingsPath(env).pipe(
    Effect.flatMap(readSettingsIfAny),
    Effect.flatMap((settings) => loadAgents({ env, settings })),
    Effect.mapError((e) => (e._tag === "Refused" ? e : new Refused({ message: e.reason }))),
  )

/**
 * One role's session from the agents config and the board settings, as a refusal on failure. With
 * `resolveRefs`, `op://` values are read with `op` from its account (once per process; see
 * opRef.ts) and any that cannot be are in `unresolved`; without, they are left out.
 */
export const sessionAgent = (
  agents: AgentsConfig,
  role: Role,
  boardSettings: Readonly<Record<string, string | undefined>> = {},
  options: { readonly resolveRefs?: { readonly account?: string | undefined } } = {},
): Effect.Effect<SessionAgent, Refused> => {
  const resolveRefs = options.resolveRefs
  const resolve = () =>
    Effect.fromResult(
      resolveAgent(
        agents,
        role,
        boardSettings,
        process.env,
        resolveRefs === undefined ? undefined : (ref) => readOpRef(ref, process.env, resolveRefs.account),
      ),
    ).pipe(Effect.mapError((e) => new Refused({ message: `agents file: ${e.reason}` })))
  if (resolveRefs === undefined) return resolve()
  // The runner's values first (opShare.ts), so `op` runs only for what it could not give.
  return Effect.promise(() => Promise.all(opReferences(agents).map((ref) => primeOpRef(ref, process.env)))).pipe(
    Effect.flatMap(resolve),
  )
}

/** Every `op://` value in the agents config's env tables (the file's, each harness's, each role's). */
export const opReferences = (agents: AgentsConfig): ReadonlyArray<string> => {
  const file = agents.file
  const tables = [
    file.env,
    ...Object.values(file.harnesses ?? {}).map((h) => h.env),
    ...Object.values(file.roles ?? {}).map((r) => r?.env),
  ]
  return [...new Set(tables.flatMap((t) => Object.values(t ?? {})).filter(isOpReference))]
}

/**
 * The secrets a session gets in its environment from whoever starts it, so its agent-board never
 * runs `op`: the token as AGENT_BOARD_TOKEN when the config file's is an `op://` reference.
 */
export const sessionSecretEnv = (settings: Settings): Record<string, string> =>
  tokenOpReference(settings) === undefined ? {} : { [tokenEnvName]: Redacted.value(settings.token) }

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
