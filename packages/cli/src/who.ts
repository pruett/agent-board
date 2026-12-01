/**
 * Who is calling. Inside a session the environment says (BOARD_URL, BOARD_TOKEN, BOARD_ROLE,
 * BOARD_MACHINE, and BOARD_PROJECT and BOARD_TASK when there are any); otherwise the caller is the
 * owner, with the board, machine and owner token from the settings file.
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
import { BoardUrl, describeIssue, MachineName, readSettings, type Settings, settingsPath, Token } from "./settings.ts"

/** The session's environment, as the runner sets it. */
const SessionEnv = Schema.Struct({
  BOARD_URL: BoardUrl,
  BOARD_TOKEN: Token,
  BOARD_ROLE: Role,
  BOARD_MACHINE: MachineName,
  BOARD_PROJECT: Schema.optionalKey(Schema.NonEmptyString),
  BOARD_TASK: Schema.optionalKey(TaskId),
})

/** The caller and how to reach the board as them. */
export interface Who {
  readonly board: BoardConfig
  readonly caller: Caller["Service"]
  /** The settings file, when the caller is the owner outside a session. */
  readonly settings: Option.Option<Settings>
}

/**
 * Whether this process runs inside a session: any of BOARD_ROLE, BOARD_TASK or BOARD_PROJECT is
 * set, even empty. A session then needs a valid BOARD_ROLE; it never falls back to the owner.
 */
export const inSession = (env: Record<string, string | undefined> = process.env): boolean =>
  env.BOARD_ROLE !== undefined || env.BOARD_TASK !== undefined || env.BOARD_PROJECT !== undefined

/** Read who is calling from the environment, else the settings file. */
export const whoIsCalling = (env: Record<string, string | undefined> = process.env): Effect.Effect<Who, Refused> =>
  Effect.gen(function*() {
    if (inSession(env)) {
      // Empty counts as missing, except that an empty BOARD_PROJECT or BOARD_TASK means none.
      const picked = Object.fromEntries(
        ["BOARD_URL", "BOARD_TOKEN", "BOARD_ROLE", "BOARD_MACHINE", "BOARD_PROJECT", "BOARD_TASK"].flatMap((k) =>
          env[k] === undefined || env[k] === "" ? [] : [[k, env[k]]]
        ),
      )
      if (picked.BOARD_ROLE === undefined) {
        return yield* new Refused({
          message: "session environment: BOARD_ROLE is missing or empty, but BOARD_TASK or BOARD_PROJECT is set; a session must say its role",
        })
      }
      const decoded = Schema.decodeUnknownResult(SessionEnv)(picked)
      if (Result.isFailure(decoded)) {
        return yield* new Refused({
          message: `session environment: ${describeIssue(decoded.failure, [env.BOARD_TOKEN ?? ""])}`,
        })
      }
      const s = decoded.success
      return {
        board: { url: s.BOARD_URL, token: s.BOARD_TOKEN },
        caller: {
          role: s.BOARD_ROLE,
          machine: s.BOARD_MACHINE,
          project: Option.fromNullishOr(s.BOARD_PROJECT),
          task: Option.fromNullishOr(s.BOARD_TASK),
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
