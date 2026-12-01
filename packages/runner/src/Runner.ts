/**
 * The runner: the one long-running process per machine. It claims a ready task for one of its
 * roles, builds the prompt, asks a host to start a session, supervises it until the board says the
 * task is no longer held, and closes it out. It keeps no state of its own; the board holds it all.
 */
import { Cause, Context, Data, Duration, Effect, FiberSet, Layer, Option, Redacted, Result, Schedule, Semaphore } from "effect"
import {
  type BoardError,
  type Claim,
  Claims,
  Entries,
  Read,
  type Role,
} from "@agent-board/protocol"
import { Host, type HostError, type SessionHandle, SessionSpec } from "./Host.ts"
import { buildPrompt } from "./prompt.ts"
import { agentCommand, sessionEnv, sessionName, workingDirectory } from "./session.ts"

/** What the runner needs to know, as plain data. The CLI fills it in. */
export interface RunnerConfig {
  /** This machine's name, e.g. "mac-1". */
  readonly machine: string
  /** The roles this runner serves. */
  readonly roles: ReadonlyArray<Role>
  /** The projects it serves; all when absent. A task with no project (the orchestrator's) is always served. */
  readonly projects?: ReadonlyArray<string>
  /** How many sessions may run at once. Default 4. */
  readonly maxSessions?: number
  /** How often to check a running session. Default 15 seconds. */
  readonly checkEvery?: Duration.Input
  /** Where a project with no `working_directory.<machine>` runs: `<defaultRoot>/<project>`. */
  readonly defaultRoot: string
  /** The agent command per role, without the prompt. Default `["claude"]`. */
  readonly commands?: Partial<Record<Role, ReadonlyArray<string>>>
  /** The CLI's manual for agents; the top of every prompt. */
  readonly manual: string
  /** The built-in role descriptions, used when the org has none for a role. */
  readonly defaultRoles: Partial<Record<Role, string>>
  /** The board's URL, passed to sessions as BOARD_URL. */
  readonly boardUrl: string
  /** The token a session of this role uses, passed as BOARD_TOKEN. Never logged. */
  readonly token: (role: Role) => Redacted.Redacted<string>
}

/** The runner's configuration as a service, so `run` can be provided with it. */
export class Runner extends Context.Service<Runner, RunnerConfig>()("@agent-board/runner/Runner") {
  /** A Runner from plain values. */
  static readonly layer = (config: RunnerConfig): Layer.Layer<Runner> => Layer.succeed(Runner, config)
}

/** A claimed task in a project this runner does not serve; it is released for another machine. */
export class NotServed extends Data.TaggedError("NotServed")<{ readonly project: string }> {}

/** Something between the claim and supervision failed; the claim was released. */
export class StartFailed extends Data.TaggedError("StartFailed")<{ readonly reason: string }> {}

/** Retry a board or host call: 1 s, doubling, at most a minute apart, forever. */
const backoff = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")]).pipe(Schedule.jittered)

/** How long to wait before asking again when no task was ready. */
const idle = Duration.seconds(1)

/** Replaces each secret in a text, so nothing the runner logs or posts can carry it. */
type Redact = (text: string) => string

const reasonOf = (error: BoardError | HostError | NotServed): string =>
  error._tag === "NotServed" ? `project ${error.project} is not served here` : `${error._tag}: ${error.reason}`

const taskLog = (claim: Claim) => ({
  task: claim.task.id,
  role: claim.task.for,
  project: Option.getOrElse(claim.task.project, () => "-"),
})

/**
 * `Claims.next` with the served projects. The protocol is gaining this optional argument; until
 * this branch has it, the call goes through this wider signature.
 */
type NextWithProjects = (
  roles: ReadonlyArray<Role>,
  options?: { readonly projects?: ReadonlyArray<string> },
) => Effect.Effect<Option.Option<Claim>, BoardError>

/** Wait for a ready task for these roles (and projects, when limited). None means try again after a pause. */
const claimNext = (config: RunnerConfig) =>
  Claims.use((claims) =>
    (claims.next as NextWithProjects)(config.roles, config.projects === undefined ? undefined : { projects: config.projects })
  ).pipe(
    Effect.tapError((e) => Effect.logWarning("claim failed", { reason: e.reason })),
    Effect.flatMap(Effect.fromOption),
    Effect.retry({ while: (e) => e._tag === "NoSuchElementError", schedule: Schedule.spaced(idle) }),
    Effect.catchTag("NoSuchElementError", Effect.die),
  )

/**
 * Watch one session until its task is no longer held by this claim, renewing the lease meanwhile.
 * Each check reads the host first and the board second, so a task that closes while the host is
 * being asked is seen as closed: never failed, never renewed.
 */
const supervise = (claim: Claim, handle: SessionHandle, checkEvery: Duration.Input, redact: Redact) =>
  Effect.gen(function*() {
    const claims = yield* Claims
    const host = yield* Host

    /** One check: true when the task is closed out and supervision ends. */
    const check = Effect.gen(function*() {
      const status = yield* Effect.result(host.status(handle))
      const now = yield* claims.state(claim)
      if (!now.held) {
        yield* host.stop(handle).pipe(
          Effect.catchTag("HostError", (e) => Effect.logWarning("stop failed", { reason: redact(e.reason) })),
        )
        yield* Effect.logInfo("stopped").pipe(Effect.annotateLogs({ state: now.state }))
        return true
      }
      if (Result.isFailure(status)) return yield* status.failure
      if (status.success._tag === "Exited") {
        const reason = `session exited with code ${status.success.code} while still holding the task`
        yield* claims.fail(claim, reason)
        yield* Effect.logWarning("failed").pipe(Effect.annotateLogs({ reason }))
        return true
      }
      yield* claims.renew(claim)
      return false
    })

    yield* check.pipe(
      Effect.tapError((e) => Effect.logWarning("check failed", { reason: redact(reasonOf(e)) })),
      Effect.retry(backoff),
      Effect.orDie, // the backoff never ends
      Effect.repeat({ schedule: Schedule.spaced(checkEvery), until: (closed) => closed }),
    )
  }).pipe(
    Effect.catchCause((cause) => Effect.logError("supervision ended unexpectedly", redact(Cause.pretty(cause)))),
    Effect.annotateLogs({ ...taskLog(claim), host: handle.host, where: redact(handle.where) }),
  )

/** The secret values of a session's environment: its token and the board URL. */
const secretsOf = (config: RunnerConfig, role: Role): ReadonlyArray<string> => {
  try {
    return [Redacted.value(config.token(role)), config.boardUrl].filter((s) => s.length > 0)
  } catch {
    return [config.boardUrl].filter((s) => s.length > 0)
  }
}

const redactor = (secrets: ReadonlyArray<string>): Redact => (text) =>
  secrets.reduce((out, secret) => out.split(secret).join("[redacted]"), text)

/** Build the spec, start the session and post the start line; returns the supervision. */
const prepare = (config: RunnerConfig, claim: Claim, redact: Redact) =>
  Effect.gen(function*() {
    const task = claim.task
    if (Option.isSome(task.project) && config.projects !== undefined && !config.projects.includes(task.project.value)) {
      return yield* new NotServed({ project: task.project.value })
    }
    const resolved = yield* Entries.use((e) => e.resolve({ project: task.project, role: task.for, machine: config.machine }))
    const thread = yield* Read.use((r) => r.thread(task.id))
    const dir = workingDirectory(task, resolved, config.defaultRoot)
    const prompt = buildPrompt({
      manual: config.manual,
      role: task.for,
      roleDescription: Option.getOrElse(resolved.roleDescription, () => config.defaultRoles[task.for] ?? ""),
      notes: resolved.notes,
      thread,
    })
    const spec = new SessionSpec({
      name: sessionName(task),
      cwd: dir.path,
      command: agentCommand(task.for, resolved, config.commands),
      prompt,
      env: sessionEnv({
        task,
        machine: config.machine,
        boardUrl: config.boardUrl,
        token: Redacted.value(config.token(task.for)),
      }),
    })
    const handle = yield* Host.use((h) => h.start(spec))

    const where = redact(
      [config.machine, handle.host, handle.where, ...(dir.isDefault ? [`default directory ${dir.path}`] : [])].join(" · "),
    )
    // One attempt only: a start line that committed but lost its reply must not be posted twice.
    yield* Claims.use((claims) => claims.started(claim, where)).pipe(
      Effect.catchTag("BoardError", (e) => Effect.logWarning("start line not posted", { reason: redact(e.reason) })),
    )
    yield* Effect.logInfo("started").pipe(Effect.annotateLogs({ where }))
    return supervise(claim, handle, config.checkEvery ?? Duration.seconds(15), redact)
  })

/**
 * Claim one task and start its session. Returns the effect that supervises it. Any failure or
 * defect after the claim and before supervision releases the claim, so another machine can take
 * it, and ends in `StartFailed` so the runner backs off and carries on. Interruption (shutdown)
 * releases nothing; the lease lapses.
 */
const launch = (config: RunnerConfig) =>
  Effect.gen(function*() {
    const claim = yield* claimNext(config)
    const log = Effect.annotateLogs(taskLog(claim))
    const redact = redactor(secretsOf(config, claim.task.for))
    yield* Effect.logInfo("claimed").pipe(log)

    return yield* prepare(config, claim, redact).pipe(
      Effect.catchCause((cause): Effect.Effect<never, StartFailed, Claims> => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
        const failure = Cause.findErrorOption(cause)
        const reason = redact(Option.isSome(failure) ? reasonOf(failure.value) : Cause.pretty(cause))
        return Claims.use((claims) => claims.release(claim)).pipe(
          Effect.andThen(Effect.logWarning("released", { reason })),
          Effect.catchTag("BoardError", (r) =>
            Effect.logWarning("release failed; the lease will lapse", { reason, release: redact(r.reason) })),
          Effect.andThen(Effect.fail(new StartFailed({ reason }))),
        )
      }),
      log,
    )
  })

/**
 * Run until interrupted: claim ready tasks for the configured roles, up to `maxSessions` at once,
 * and supervise each session independently; one failing never stops the others. A failure to
 * claim or to start a session backs off before claiming again.
 *
 * Shutdown: interrupting `run` stops claiming and stops supervising, nothing more. Sessions keep
 * running and no task is failed or released; each lease simply lapses, and the board makes the
 * task ready again for any runner. That keeps restarts safe: nothing local is lost.
 */
export const run: Effect.Effect<never, never, Runner | Claims | Read | Entries | Host> = Effect.gen(function*() {
  const config = yield* Runner
  const slots = yield* Semaphore.make(config.maxSessions ?? 4)
  const sessions = yield* FiberSet.make<void, never>()
  yield* Effect.logInfo("runner started").pipe(
    Effect.annotateLogs({ machine: config.machine, roles: config.roles.join(",") }),
  )

  const next = Effect.gen(function*() {
    yield* slots.take(1)
    const supervision = yield* launch(config).pipe(
      Effect.retry(backoff),
      Effect.orDie, // the backoff never ends
      Effect.onError(() => slots.release(1)),
    )
    yield* FiberSet.run(sessions, supervision.pipe(Effect.ensuring(slots.release(1))))
  })

  return yield* Effect.forever(next).pipe(Effect.annotateLogs({ machine: config.machine }))
}).pipe(Effect.scoped)
