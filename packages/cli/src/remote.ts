/**
 * Remote mode: on a cloud bot's machine, agent-board talks to the public gateway
 * (`POST <url>/v1/<verb>`, docs/gateway.md) with the bot's token instead of to the board. It is on
 * when `AGENT_BOARD_URL` (with `AGENT_BOARD_TOKEN`) is set, or the config file has a `[remote]`
 * table (settings.ts `readRemoteConfig`).
 *
 * The bot's role, project and machine come from its token, on the gateway: never from flags or the
 * environment here. Each call's input and output are the gateway's verb table's own schemas
 * (`@agent-board/gateway/verbs`), so the commands print the same as in direct mode.
 *
 * Only the verbs a bot needs work remotely (`remoteCommands`); every other command (runner, up, map,
 * board serve, token, …) is refused before it runs, saying why.
 */
import { Effect, Option, Redacted, Schema } from "effect"
import type { Task, TaskId, TaskTree } from "@agent-board/protocol"
import { type VerbName, verbs, type Verbs } from "@agent-board/gateway/verbs"
import { Refused } from "./errors.ts"
import { readRemoteConfig, type RemoteConfig, remoteUrlEnvName } from "./settings.ts"

export type { RemoteConfig }

/** The commands that work in remote mode, by their path (`context show`). */
export const remoteCommands: ReadonlyArray<string> = [
  "inbox",
  "thread",
  "tree",
  "claim",
  "renew",
  "assign",
  "ask",
  "answer",
  "done",
  "fail",
  "wait",
  "cancel",
  "remember",
  "context show",
  "prd show",
  "prd update",
  "prd append",
  "rules show",
  "rules update",
  "skill show",
  "plan list",
  "plan show",
  "plan approve",
  "plan start",
  "approve",
]

/** Remote mode's settings, when it is on. */
export const remoteMode = (
  env: Readonly<Record<string, string | undefined>> = process.env,
) => readRemoteConfig(env)

/** Where remote mode was turned on, for messages. */
const whereOn = (remote: RemoteConfig) =>
  remote.from === "env" ? remoteUrlEnvName : "[remote] in config.toml"

/**
 * The command path these arguments run (`board serve`, `context show`, `inbox`): the words before
 * the first flag, up to two. Undefined when they only ask for help or the version.
 */
export const commandPath = (args: ReadonlyArray<string>): string | undefined => {
  const end = args.indexOf("--")
  const before = end === -1 ? args : args.slice(0, end)
  if (before.some((a) => a === "--help" || a === "-h" || a === "--version" || a === "--skill" || a === "help")) return undefined
  const words: Array<string> = []
  for (const a of before) {
    if (a.startsWith("-")) break
    words.push(a)
    if (words.length === 2) break
  }
  return words.length === 0 ? undefined : words.join(" ")
}

/** Whether a command path works in remote mode: one of `remoteCommands`, or the group above one (`context`, which prints help). */
export const worksRemotely = (path: string): boolean => {
  const first = path.split(" ")[0]!
  return remoteCommands.some((c) => c === path || c === first || (c.startsWith(`${first} `) && path === first))
}

/** The refusal for a command that only works with the board on its own machine. */
export const localOnly = (path: string, remote: RemoteConfig): Refused =>
  new Refused({
    reason: "LocalOnly",
    message:
      `${path} works only with the board on its own machine; this agent-board is in remote mode (${whereOn(remote)}) and talks to the gateway at ${remote.url}, ` +
      `where the commands are: ${remoteCommands.join(", ")}`,
  })

/**
 * In remote mode, refuse a command that only works locally, before it runs; otherwise nothing. A
 * remote-mode setting that is wrong is refused for every command but help.
 */
export const guardRemote = (args: ReadonlyArray<string>, env: Readonly<Record<string, string | undefined>> = process.env) =>
  Effect.gen(function*() {
    const path = commandPath(args)
    if (path === undefined) return
    const remote = yield* remoteMode(env)
    if (Option.isSome(remote) && !worksRemotely(path)) return yield* localOnly(path, remote.value)
  })

/** The task a remote verb acts on: `--task`, else AGENT_BOARD_TASK; a bot has no runner to say it. */
export const remoteTask = (
  verb: string,
  given: Option.Option<TaskId>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Effect.Effect<TaskId, Refused> => {
  if (Option.isSome(given)) return Effect.succeed(given.value)
  const fromEnv = env.AGENT_BOARD_TASK
  if (fromEnv !== undefined && fromEnv !== "") return Effect.succeed(fromEnv as TaskId)
  return Effect.fail(
    new Refused({
      reason: "NoCurrentTask",
      message: `${verb} refused: name the task with --task <id> (the one agent-board claim gave you), or set AGENT_BOARD_TASK`,
    }),
  )
}

/** A gateway error body: `_tag`, `message`, and for a refusal its `reason`. */
const ErrorBody = Schema.Struct({
  _tag: Schema.String,
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  retryAfterSeconds: Schema.optionalKey(Schema.Number),
})

/** What the gateway said no with, as the sentence the CLI prints. Never quotes the token. */
const refusalOf = (verb: string, remote: RemoteConfig, status: number, body: unknown): Refused => {
  const decoded = Schema.decodeUnknownOption(ErrorBody)(body)
  const said = Option.map(decoded, (b) => b.message ?? b._tag)
  const tag = Option.match(decoded, { onNone: () => undefined, onSome: (b) => b._tag })
  if (status === 401 || tag === "Unauthorized") {
    return new Refused({
      reason: "Unauthorized",
      message: `the gateway at ${remote.url} refused this bot token (${whereOn(remote) === remoteUrlEnvName ? "AGENT_BOARD_TOKEN" : "[remote] token"}): ${Option.getOrElse(said, () => "unknown or revoked")}`,
    })
  }
  if (status === 429 || tag === "RateLimited") {
    const wait = Option.flatMap(decoded, (b) => Option.fromNullishOr(b.retryAfterSeconds))
    return new Refused({
      reason: "RateLimited",
      message: `${verb} refused by the gateway: too many calls; try again in ${Option.getOrElse(wait, () => 60)}s`,
    })
  }
  if (tag === "Refused") {
    const reason = Option.flatMap(decoded, (b) => Option.fromNullishOr(b.reason))
    return new Refused({
      reason: Option.getOrElse(reason, () => "Refused"),
      message: `${verb} refused: ${Option.getOrElse(said, () => "not allowed")}`,
    })
  }
  // A stale document write: re-read and retry, as direct mode says it.
  if (tag === "Conflict" && Option.exists(decoded, (b) => b.code === "stale_version")) {
    return new Refused({ reason: "StaleVersion", message: `${verb} refused: ${Option.getOrElse(said, () => "stale version")}` })
  }
  if (status === 400) {
    return new Refused({ reason: "BadInput", message: `${verb} refused by the gateway: the input does not fit (${Option.getOrElse(said, () => "bad request")})` })
  }
  return new Refused({
    reason: tag ?? `HTTP${status}`,
    message: `${verb} failed at the gateway (${status}): ${Option.getOrElse(said, () => "no reason given")}`,
  })
}

/**
 * Call one verb on the gateway as the bot: its input encoded and its output decoded with the verb
 * table's schemas. Every failure is a refusal with one sentence.
 */
export const callGateway = <N extends VerbName>(
  remote: RemoteConfig,
  name: N,
  input: Verbs[N]["payload"]["Type"],
): Effect.Effect<Verbs[N]["success"]["Type"], Refused> =>
  Effect.gen(function*() {
    const spec = verbs[name] as unknown as { payload: Schema.Top; success: Schema.Top }
    const body = yield* Schema.encodeUnknownEffect(Schema.toCodecJson(spec.payload as Schema.Codec<unknown, unknown>))(input).pipe(
      Effect.mapError((e) => new Refused({ reason: "BadInput", message: `${name} refused: ${e.message}` })),
    )
    const url = `${remote.url}/v1/${name}`
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${Redacted.value(remote.token)}` },
          body: JSON.stringify(body),
          signal,
        }),
      catch: (cause) =>
        new Refused({
          reason: "Unavailable",
          message: `could not reach the gateway at ${remote.url}: ${cause instanceof Error ? cause.message : "fetch failed"}`,
        }),
    })
    const text = yield* Effect.promise(() => response.text())
    let json: unknown = undefined
    try {
      json = text === "" ? undefined : JSON.parse(text)
    } catch {
      json = undefined
    }
    if (!response.ok) return yield* refusalOf(name, remote, response.status, json)
    return yield* Schema.decodeUnknownEffect(Schema.toCodecJson(spec.success as Schema.Codec<unknown, unknown>))(json).pipe(
      Effect.mapError(() =>
        new Refused({
          reason: "Unavailable",
          message: `the gateway at ${remote.url} answered ${name} with something this agent-board can't read: update agent-board`,
        })
      ),
    ) as Effect.Effect<Verbs[N]["success"]["Type"]>
  })

/**
 * Run `remote` with the gateway when remote mode is on, else `local`: how each bot verb chooses.
 */
export const remoteOr = <A, E, R, A2, E2, R2>(
  remote: (config: RemoteConfig) => Effect.Effect<A, E, R>,
  local: Effect.Effect<A2, E2, R2>,
) =>
  Effect.gen(function*() {
    const config = yield* remoteMode()
    return Option.isSome(config) ? yield* remote(config.value) : yield* local
  })

/**
 * A project's tasks as the tree `Read.tree` builds, from the flat list the gateway's `tree` answers
 * with (each task names its parent): by id, roots first, each task's children under it.
 */
export const treesOf = (flat: ReadonlyArray<Task>): ReadonlyArray<TaskTree> => {
  const tasks = [...flat].sort((a, b) => Number(a.id) - Number(b.id) || 0)
  const ids = new Set(tasks.map((t) => t.id))
  const node = (task: Task): TaskTree => ({ task, children: tasks.filter((t) => Option.contains(t.parent, task.id)).map(node) })
  return tasks.filter((t) => Option.match(t.parent, { onNone: () => true, onSome: (p) => !ids.has(p) })).map(node)
}
