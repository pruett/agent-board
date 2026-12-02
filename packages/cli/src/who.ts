/**
 * Who is calling. Inside a session the environment says who (AGENT_BOARD_ROLE, AGENT_BOARD_MACHINE,
 * and AGENT_BOARD_PROJECT and AGENT_BOARD_TASK when there are any), and the settings file says how to
 * reach the board: its URL and that role's token. Outside a session the caller is the owner, with the
 * board, machine and owner token from the settings file.
 *
 * The token never travels in the environment: a shell profile that sets Board's own BOARD_URL and
 * BOARD_TOKEN (for `vb`) would replace it inside an agent's shell, and a session's command line,
 * which hosts and `ps` print, would carry it.
 */
import { Effect, Layer, Option, Result, Schema } from "effect"
import {
  type BoardConfig,
  type Caller,
  type Claims,
  type Entries,
  protocolLayer,
  type Read,
  Role,
  type Talk,
  TaskId,
} from "@agent-board/protocol"
import { Refused } from "./errors.ts"
import { describeIssue, MachineName, readSettings, type Settings, settingsPath } from "./settings.ts"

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
}

/**
 * Whether this process runs inside a session: any of AGENT_BOARD_ROLE, AGENT_BOARD_TASK or
 * AGENT_BOARD_PROJECT is set, even empty. A session then needs a valid AGENT_BOARD_ROLE; it never
 * falls back to the owner.
 */
export const inSession = (env: Record<string, string | undefined> = process.env): boolean =>
  env.AGENT_BOARD_ROLE !== undefined || env.AGENT_BOARD_TASK !== undefined || env.AGENT_BOARD_PROJECT !== undefined

/** Read who is calling from the environment, else the settings file. */
export const whoIsCalling = (env: Record<string, string | undefined> = process.env): Effect.Effect<Who, Refused> =>
  Effect.gen(function*() {
    if (inSession(env)) {
      // Empty counts as missing, except that an empty AGENT_BOARD_PROJECT or AGENT_BOARD_TASK means none.
      const picked = Object.fromEntries(
        ["AGENT_BOARD_ROLE", "AGENT_BOARD_MACHINE", "AGENT_BOARD_PROJECT", "AGENT_BOARD_TASK"].flatMap((k) =>
          env[k] === undefined || env[k] === "" ? [] : [[k, env[k]]]
        ),
      )
      if (picked.AGENT_BOARD_ROLE === undefined) {
        return yield* new Refused({
          message:
            "session environment: AGENT_BOARD_ROLE is missing or empty, but AGENT_BOARD_TASK or AGENT_BOARD_PROJECT is set; a session must say its role",
        })
      }
      const decoded = Schema.decodeUnknownResult(SessionEnv)(picked)
      if (Result.isFailure(decoded)) {
        return yield* new Refused({ message: `session environment: ${describeIssue(decoded.failure, [])}` })
      }
      const s = decoded.success
      const path = settingsPath(env)
      const settings = yield* readSettings(path)
      const token = settings.tokens[s.AGENT_BOARD_ROLE]
      if (token === undefined) {
        return yield* new Refused({
          message: `settings file ${path} has no ${s.AGENT_BOARD_ROLE} token; run agent-board tokens mint`,
        })
      }
      return {
        board: { url: settings.url, token },
        caller: {
          role: s.AGENT_BOARD_ROLE,
          machine: s.AGENT_BOARD_MACHINE,
          project: Option.fromNullishOr(s.AGENT_BOARD_PROJECT),
          task: Option.fromNullishOr(s.AGENT_BOARD_TASK),
        },
        settings: Option.none(),
      }
    }
    const path = settingsPath(env)
    const settings = yield* readSettings(path)
    const token = settings.tokens.owner
    if (token === undefined) {
      return yield* new Refused({ message: `settings file ${path} has no owner token; run agent-board tokens mint` })
    }
    return {
      board: { url: settings.url, token },
      caller: { role: "owner", machine: settings.machine, project: Option.none(), task: Option.none() },
      settings: Option.some(settings),
    }
  })

/** Every protocol service, as the caller. */
export type Protocol = Talk | Read | Entries | Claims | Caller

/** Run an effect with the protocol services for whoever is calling. */
export const asCaller = <A, E, R>(
  f: (who: Who) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | Refused, Exclude<R, Protocol>> =>
  Effect.gen(function*() {
    const who = yield* whoIsCalling()
    const layer: Layer.Layer<Protocol> = protocolLayer(who.board, who.caller)
    return yield* f(who).pipe(Effect.provide(layer))
  }) as Effect.Effect<A, E | Refused, Exclude<R, Protocol>>
