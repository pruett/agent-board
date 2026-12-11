/**
 * Who is calling. Inside a session the environment says who (AGENT_BOARD_ROLE, AGENT_BOARD_MACHINE,
 * and AGENT_BOARD_PROJECT and AGENT_BOARD_TASK when there are any), and the settings file says how to
 * reach the board: its URL and token. Outside a session the caller is the owner, with the board,
 * machine and token from the settings file. Every role shares the one token.
 *
 * The session's variables are read through a ConfigProvider over the environment, which counts an
 * empty variable as missing.
 *
 * The token comes from the settings file, not Board's own BOARD_URL and BOARD_TOKEN: a shell
 * profile that sets those (for `vb`) would replace it inside an agent's shell. The one exception is a
 * token the file gives as `op://…`: the runner reads it and hands the session the value as
 * AGENT_BOARD_TOKEN, so a session never runs `op` (see opRef.ts).
 */
import { Config, ConfigProvider, Effect, FileSystem, Layer, Option, Path, Redacted, Schema } from "effect"
import {
  type Approval,
  type BoardConfig,
  type Caller,
  type Claims,
  type Entries,
  protocolLayer,
  type Read,
  Role,
  type Talk,
  TaskId,
  Workday,
  type WorkdayHours,
} from "@agent-board/protocol"
import { Refused } from "./errors.ts"
import { inSession } from "./opRef.ts"
import { describeIssue, MachineName, readSettings, type Settings, settingsPath, readWorkday } from "./settings.ts"


/** The session's environment, as the runner sets it. */
const SessionEnv = Schema.Struct({
  AGENT_BOARD_ROLE: Role,
  AGENT_BOARD_MACHINE: MachineName,
  AGENT_BOARD_PROJECT: Schema.optionalKey(Schema.NonEmptyString),
  AGENT_BOARD_TASK: Schema.optionalKey(TaskId),
})

/** The caller and how to reach the board as them. */
export interface Who {
  readonly board: BoardConfig
  readonly caller: Caller["Service"]
  /** The settings file, when the caller is the owner outside a session. */
  readonly settings: Option.Option<Settings>
  /** The owner's working day (`[owner] workday`), for a question's default. */
  readonly workday: WorkdayHours
}

/** Read who is calling from the environment, else the settings file. */
export const whoIsCalling = (
  env: Record<string, string | undefined> = process.env,
): Effect.Effect<Who, Refused, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    if (inSession(env)) {
      // Empty counts as missing, except that an empty AGENT_BOARD_PROJECT or AGENT_BOARD_TASK means none.
      if (env.AGENT_BOARD_ROLE === undefined || env.AGENT_BOARD_ROLE === "") {
        return yield* new Refused({
          message:
            "session environment: AGENT_BOARD_ROLE is missing or empty, but AGENT_BOARD_TASK or AGENT_BOARD_PROJECT is set; a session must say its role",
        })
      }
      const s = yield* Config.schema(SessionEnv).parse(ConfigProvider.fromEnvRecord(env)).pipe(
        Effect.mapError((e) =>
          new Refused({
            message: `session environment: ${Schema.isSchemaError(e.cause) ? describeIssue(e.cause) : e.cause.message}`,
          })
        ),
      )
      // A session (see inSession) needs a valid AGENT_BOARD_ROLE; it never falls back to the owner.
      const settings = yield* readSettings(yield* settingsPath(env))
      return {
        board: { url: settings.url, token: Redacted.value(settings.token) },
        caller: {
          role: s.AGENT_BOARD_ROLE,
          machine: s.AGENT_BOARD_MACHINE,
          project: Option.fromNullishOr(s.AGENT_BOARD_PROJECT),
          task: Option.fromNullishOr(s.AGENT_BOARD_TASK),
          strict: settings.strict ?? false,
        },
        settings: Option.none(),
        workday: yield* readWorkday(yield* settingsPath(env)),
      }
    }
    const settings = yield* readSettings(yield* settingsPath(env))
    return {
      board: { url: settings.url, token: Redacted.value(settings.token) },
      caller: { role: "owner", machine: settings.machine, project: Option.none(), task: Option.none(), strict: settings.strict ?? false },
      settings: Option.some(settings),
      workday: yield* readWorkday(yield* settingsPath(env)),
    }
  })

/** Every protocol service, as the caller. */
export type Protocol = Talk | Read | Entries | Claims | Approval | Caller

/**
 * Run an effect with the protocol services for whoever is calling. `task` names the task the verb
 * acts on, over AGENT_BOARD_TASK: a standing session (one per orchestrator and lead) works on many
 * tasks and has none in its environment.
 */
export const asCaller = <A, E, R>(
  f: (who: Who) => Effect.Effect<A, E, R>,
  options: { readonly task?: Option.Option<TaskId> } = {},
): Effect.Effect<A, E | Refused, Exclude<R, Protocol> | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const found = yield* whoIsCalling()
    const task = options.task ?? Option.none()
    const who: Who = Option.isSome(task) ? { ...found, caller: { ...found.caller, task } } : found
    const layer: Layer.Layer<Protocol> = protocolLayer(who.board, who.caller)
    return yield* f(who).pipe(Effect.provide(layer), Effect.provideService(Workday, who.workday))
  }) as Effect.Effect<A, E | Refused, Exclude<R, Protocol> | FileSystem.FileSystem | Path.Path>
