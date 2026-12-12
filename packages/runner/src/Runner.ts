/**
 * The runner: the one long-running process per machine. It claims a ready task for one of its
 * roles, builds the prompt, asks a host to start a session, supervises it until the board says the
 * task is no longer held, and closes it out. It keeps no state of its own: each session is recorded
 * on its task, so a runner started later picks up the sessions an earlier one left running.
 */
import {
  Cause,
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  FiberSet,
  Layer,
  Option,
  Redacted,
  Ref,
  Result,
  Schedule,
  Semaphore,
} from "effect"
import {
  type BoardError,
  type Claim,
  Claims,
  Entries,
  TakeIn,
  type Orphan,
  phaseDocs,
  Read,
  RecordedSession,
  type Role,
  type TaskId,
  Thread,
} from "@agent-board/protocol"
import { statSync } from "node:fs"
import { type AgentsConfig, type AgentsError, resolveAgent, type ResolveRef } from "./agents.ts"
import { Host, HostError, SessionHandle, SessionSpec } from "./Host.ts"
import { agentPhasePrompt, buildPrompt, isStanding, promptTexts, standingPhasePrompt, taskMessage } from "./prompt.ts"
import { sessionEnv, sessionName, sessionPath, workingDirectory } from "./session.ts"
import { prepareWorkspace, taskExtra, type Workspace } from "./worktree.ts"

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
  /**
   * The session slots, when several runners on one machine share the limit (one runner per role,
   * each claiming with its role's token). Made from `maxSessions` when absent.
   */
  readonly slots?: Semaphore.Semaphore
  /** How often to check a running session. Default 15 seconds. */
  readonly checkEvery?: Duration.Input
  /**
   * How long a session may run before it is stopped and its task given back, ready for the next
   * session. Default 120 minutes.
   */
  readonly sessionLimit?: Duration.Input
  /**
   * How many sessions in a row may be restarted on one task after running past the limit; the next
   * one to run past it fails the task. Default 3.
   */
  readonly limitRestarts?: number
  /**
   * How long to wait after the first failed session start before the next attempt; doubled after
   * each further one. A start is tried 3 times, with the host's repair between attempts. Default 2 seconds.
   */
  readonly startRetryDelay?: Duration.Input
  /** Where a project with no `working_directory.<machine>` runs: `<defaultRoot>/<project>`. */
  readonly defaultRoot: string
  /** The CLI's manual for agents; in the prompt only where the template asks for `{{manual}}`. */
  readonly manual: string
  /**
   * The agents config (harnesses, models, roles, env, the prompt's texts), read fresh for every
   * session so an edit applies to the next one.
   */
  readonly agents: () => Effect.Effect<AgentsConfig, AgentsError>
  /** Where `$NAME` values in the agents config are read from; default this process's environment. */
  readonly hostEnv?: Readonly<Record<string, string | undefined>>
  /**
   * Reads an `op://` value in the agents config (the CLI's: `op read`, once per process). Without
   * one, such values are left out. A value it cannot read fails the task with the reason.
   */
  readonly resolveRef?: ResolveRef
  /**
   * Variables every session gets that are secrets the runner resolved for it (the token as
   * AGENT_BOARD_TOKEN when the config file's is an `op://` reference), so the session's
   * agent-board never runs `op`. Hidden in the prompt and cut out of logs.
   */
  readonly secretEnv?: Readonly<Record<string, string>>
  /**
   * The directory of the runner's own `agent-board`, put first on every session's PATH so the
   * session runs the runner's build. PATH is left alone when absent.
   */
  readonly binDir?: string
  /** The board's URL; kept out of what the runner logs and posts. */
  readonly boardUrl: string
  /** The token a session of this role uses (its CLI reads it from the settings file); kept out of what the runner logs and posts. */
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

/** The default session time limit. */
const defaultLimit = Duration.minutes(120)

/** How many times a session start is tried before its task is failed. */
const startAttempts = 3

/** The default wait before the second start attempt; doubled before each later one. */
const defaultStartRetryDelay = Duration.seconds(2)

/** The default number of limit restarts in a row before a task is failed. */
const defaultLimitRestarts = 3

/** Replaces each secret in a text, so nothing the runner logs or posts can carry it. */
type Redact = (text: string) => string

const reasonOf = (error: BoardError | HostError | NotServed | AgentsError): string =>
  error._tag === "NotServed" ? `project ${error.project} is not served here` : `${error._tag}: ${error.reason}`

const taskLog = (claim: Claim) => ({
  task: claim.task.id,
  role: claim.task.for,
  project: Option.getOrElse(claim.task.project, () => "-"),
})

/** "45 seconds", "3 minutes", "2.5 hours". */
const spoken = (ms: number): string =>
  ms < 120_000
    ? `${Math.round(ms / 1000)} seconds`
    : ms < 2 * 3_600_000
    ? `${Math.round(ms / 60_000)} minutes`
    : `${Math.round(ms / 360_000) / 10} hours`

/** The phase whose session builds in its own worktree. */
const buildPhase = "build"

/**
 * A session's phase: the one the board records on its task (`ab.phase`, as its thread reads it, or a
 * `phase` field), else its role's `phase` setting. None: no label and no setting, and the session
 * runs as before (the role's prompt, no worktree, no time box).
 */
const phaseOf = (task: Claim["task"], agents: AgentsConfig, labelled?: string): string | undefined =>
  labelled ?? taskExtra(task, "phase") ?? (task.for === "owner" ? undefined : agents.file.roles?.[task.for]?.phase)

/**
 * The agents a runner here starts: those `[agents]` gives `reach = "local"`. A task routed to any
 * other (`ab.agent`, a cloud agent's) is left for its cloud host or a pull bot.
 */
export const localAgents = (agents: AgentsConfig): ReadonlyArray<string> =>
  Object.entries(agents.file.agents ?? {}).flatMap(([name, entry]) => (entry.reach === "local" ? [name] : []))

/** Whether a folder is there, to start a session in it. */
const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** A phase's time box: its `time_box` as written (`45m`) and in milliseconds. */
interface TimeBox {
  readonly phase: string
  readonly text: string
  readonly ms: number
}

const unitMs = { s: 1_000, m: 60_000, h: 3_600_000 } as const

/**
 * The phase's `time_box` from its `[phases.<name>]` table; none for a phase that is not loaded, and none for a
 * role that stands (orchestrator, lead): one session takes its tasks one after another, so a clock
 * from its start would fail tasks it has not reached yet, and stopping it stops them all.
 */
const timeBoxOf = (agents: AgentsConfig, phase: string | undefined, role: Role): TimeBox | undefined => {
  if (phase === undefined || isStanding(role)) return undefined
  const text = agents.phases?.phases[phase]?.config.time_box
  const m = text === undefined ? null : /^([0-9]+)(s|m|h)$/.exec(text)
  return m === null ? undefined : { phase, text: text!, ms: Number(m[1]) * unitMs[m[2] as keyof typeof unitMs] }
}

/** The tasks this runner supervises now; the claim loop leaves them alone. */
type Supervising = Set<TaskId>

/**
 * Wait for a ready task for these roles (and projects, when limited), other than those this runner
 * already supervises. None means try again after a pause.
 */
const claimNext = (config: RunnerConfig, supervising: Supervising) =>
  Effect.gen(function*() {
    // Only tasks for an agent this machine runs, or for none; an unreadable config claims only the latter.
    const agents = yield* config.agents().pipe(Effect.map(localAgents), Effect.orElseSucceed((): ReadonlyArray<string> => []))
    return yield* Claims.use((claims) =>
      claims.next(config.roles, {
        ...(config.projects === undefined ? {} : { projects: config.projects }),
        exclude: [...supervising],
        agents,
      })
    )
  }).pipe(
    Effect.tapError((e) => Effect.logWarning("claim failed", { reason: e.reason })),
    Effect.flatMap(Effect.fromOption),
    Effect.retry({ while: (e) => e._tag === "NoSuchElementError", schedule: Schedule.spaced(idle) }),
    Effect.catchTag("NoSuchElementError", Effect.die),
  )

/**
 * Watch one session until its task is no longer held, renewing the lease meanwhile. Each check
 * reads the host first and the board second, so a task that closes while the host is being asked
 * is seen as closed: never failed, never renewed.
 *
 * - The task closed or was handed on (done, ask, wait, fail): stop the session.
 * - The session exited still holding the task: fail it, so the parent hears.
 * - The session ran past the time limit: stop it and give the task back, ready for the next session,
 *   with a line in its thread saying so. An ask it was answering goes back to the answerers; a task
 *   waiting on an ask is not held, so it stays waiting. After `limitRestarts` restarts in a row,
 *   the next session past the limit fails the task instead. A session that parks the task (ask,
 *   wait) starts the count again.
 * - The lease lapsed while the session still runs: claim the task again and carry on, so it never
 *   runs twice. (The claim loop leaves a supervised task alone, so only this can win it back here.)
 */
const supervise = (
  supervising: Supervising,
  first: Claim,
  handle: SessionHandle,
  startedAt: number,
  config: RunnerConfig,
  redact: Redact,
  timeBox?: TimeBox,
) =>
  Effect.gen(function*() {
    const claims = yield* Claims
    const host = yield* Host
    const current = yield* Ref.make(first)
    const limit = Duration.toMillis(Duration.fromInputUnsafe(config.sessionLimit ?? defaultLimit))
    const maxRestarts = config.limitRestarts ?? defaultLimitRestarts
    supervising.add(first.task.id)

    const stop = (state: string) =>
      host.stop(handle).pipe(
        Effect.catchTag("HostError", (e) => Effect.logWarning("stop failed", { reason: redact(e.reason) })),
        Effect.andThen(Effect.logInfo("stopped").pipe(Effect.annotateLogs({ state }))),
      )

    /** One check: true when the task is closed out and supervision ends. */
    const check = Effect.gen(function*() {
      const claim = yield* Ref.get(current)
      const status = yield* Effect.result(host.status(handle))
      const now = yield* claims.state(claim)
      const running = Result.isSuccess(status) && status.success._tag === "Running"
      /** Claim the task again for this session; false when someone else got it first. */
      const reclaim = Effect.gen(function*() {
        const won = yield* Effect.result(claims.reclaim(claim.task))
        if (Result.isFailure(won)) return false
        yield* Ref.set(current, won.success)
        yield* Effect.logInfo("reclaimed")
        return true
      })
      if (!now.held) {
        if (now.lapsed && running && (yield* reclaim)) return false
        yield* stop(now.state)
        // The session parked the task (ask, wait): its next session starts the count of restarts again.
        if (now.restarts > 0 && !now.lapsed && (now.state === "waiting" || now.state === "blocked" || now.state === "ready")) {
          yield* claims.resetRestarts(claim.task).pipe(
            Effect.catchTag("BoardError", (e) => Effect.logWarning("restarts not reset", { reason: redact(e.reason) })),
          )
        }
        return true
      }
      if (Result.isFailure(status)) return yield* status.failure
      /**
       * Act on the task under this claim. A claim that lapsed meanwhile is claimed again first;
       * when someone else holds the task by then, it is theirs and nothing is done (false).
       */
      const holding = (act: (held: Claim) => Effect.Effect<void, BoardError>) =>
        Effect.gen(function*() {
          const acted = yield* Effect.result(act(claim))
          if (Result.isFailure(acted)) {
            if (acted.failure.code !== "claim_not_held" && acted.failure.code !== "claim_lost") return yield* acted.failure
            if (!(yield* reclaim)) return false
            yield* act(yield* Ref.get(current))
          }
          return true
        })
      /** Fail the task so its parent hears. */
      const failTask = (reason: string) =>
        holding((held) => claims.fail(held, reason)).pipe(
          Effect.tap((failed) => failed ? Effect.logWarning("failed").pipe(Effect.annotateLogs({ reason })) : Effect.void),
        )
      if (status.success._tag === "Exited") {
        yield* failTask(`session exited with code ${status.success.code} while still holding the task`)
        return true
      }
      const ran = (yield* Clock.currentTimeMillis) - startedAt
      if (ran > limit) {
        const reason = `session stopped after running ${spoken(ran)}, past the limit of ${spoken(limit)}`
        yield* host.stop(handle).pipe(
          Effect.catchTag("HostError", (e) => Effect.logWarning("stop failed", { reason: redact(e.reason) })),
        )
        if (now.restarts >= maxRestarts) {
          yield* failTask(`${reason}, after ${now.restarts} restarts in a row past the limit`)
          return true
        }
        const line = `restarted · ${reason}; the task is ready again for the next session ` +
          `(restart ${now.restarts + 1} of ${maxRestarts})`
        const restarted = yield* holding((held) => claims.restart(held, line))
        if (restarted) yield* Effect.logWarning("restarted").pipe(Effect.annotateLogs({ reason, restarts: now.restarts + 1 }))
        return true
      }
      // The board keeps a lapsed claim as claimed until someone acts; renewing it says so.
      const renewed = yield* Effect.result(claims.renew(claim))
      if (Result.isFailure(renewed)) {
        if (renewed.failure.code !== "claim_lost") return yield* renewed.failure
        if (yield* reclaim) return false
        yield* stop("claimed elsewhere")
        return true
      }
      return false
    })

    const watch = check.pipe(
      Effect.tapError((e) => Effect.logWarning("check failed", { reason: redact(reasonOf(e)) })),
      Effect.retry(backoff),
      Effect.orDie, // the backoff never ends
      Effect.repeat({ schedule: Schedule.spaced(config.checkEvery ?? Duration.seconds(15)), until: (closed) => closed }),
    )
    if (timeBox === undefined) return yield* watch

    // The phase's time box: a clock from the session's start. A session that closes its task in
    // time ends the watch first and the clock with it; otherwise the clock stops the session and
    // fails the task with "time box" and the label ab.timed-out.
    const left = Math.max(0, timeBox.ms - ((yield* Clock.currentTimeMillis) - startedAt))
    const inTime = yield* Effect.timeoutOption(watch, Duration.millis(left))
    if (Option.isSome(inTime)) return
    yield* host.stop(handle).pipe(
      Effect.catchTag("HostError", (e) => Effect.logWarning("stop failed", { reason: redact(e.reason) })),
    )
    const reason = `time box: the ${timeBox.phase} phase's time box of ${timeBox.text} ran out; the session was stopped`
    const timeOut = Effect.gen(function*() {
      const claim = yield* Ref.get(current)
      const now = yield* claims.state(claim)
      // The task closed or was parked as the clock ran out: it is no longer this session's to fail.
      if (!now.held && !now.lapsed) return false
      const held = now.held ? claim : yield* claims.reclaim(claim.task)
      yield* claims.fail(held, reason, { timedOut: timeBox.text })
      return true
    })
    const failed = yield* timeOut.pipe(
      Effect.tapError((e) => Effect.logWarning("time box: fail retried", { reason: redact(e.reason) })),
      Effect.retry({ schedule: backoff, times: 5 }),
      Effect.catchTag("BoardError", (e) =>
        Effect.logWarning("time box: task not failed", { reason: redact(e.reason) }).pipe(Effect.as(false))),
    )
    if (failed) yield* Effect.logWarning("timed out").pipe(Effect.annotateLogs({ reason, timeBox: timeBox.text }))
  }).pipe(
    Effect.ensuring(Effect.sync(() => supervising.delete(first.task.id))),
    Effect.catchCause((cause) => Effect.logError("supervision ended unexpectedly", redact(Cause.pretty(cause)))),
    Effect.annotateLogs({ ...taskLog(first), host: handle.host, where: redact(handle.where) }),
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

/** "attempts 1-2: X; attempt 3: Y": each attempt's reason, the same one in a row said once. */
const attemptsSaid = (reasons: ReadonlyArray<string>): string => {
  const runs: Array<{ from: number; to: number; reason: string }> = []
  reasons.forEach((reason, i) => {
    const last = runs.at(-1)
    if (last !== undefined && last.reason === reason) last.to = i + 1
    else runs.push({ from: i + 1, to: i + 1, reason })
  })
  return runs.map((r) => `${r.from === r.to ? `attempt ${r.from}` : `attempts ${r.from}-${r.to}`}: ${r.reason}`).join("; ")
}

/**
 * Start the session, up to 3 attempts: after a failed one the host repairs what it can (Rex: an empty
 * project session, a stale block), the runner waits (2 s, then 4 s by default), and starts again.
 * A start that never works fails with every attempt's reason, and a repair's when it failed too.
 */
const startWithRepair = (spec: SessionSpec, config: RunnerConfig, redact: Redact) =>
  Effect.gen(function*() {
    const host = yield* Host
    // Each attempt's reason; the same reason in a row is said once ("attempts 1-3: …").
    const reasons: Array<string> = []
    let delay = Duration.fromInputUnsafe(config.startRetryDelay ?? defaultStartRetryDelay)
    for (let attempt = 1;; attempt++) {
      const started = yield* Effect.result(host.start(spec))
      if (Result.isSuccess(started)) {
        if (attempt > 1) yield* Effect.logInfo("started after a failed start").pipe(Effect.annotateLogs({ attempt }))
        return started
      }
      const failure = started.failure
      reasons.push(failure.reason)
      if (attempt >= startAttempts) {
        return Result.fail(new HostError({ host: failure.host, operation: "start", reason: attemptsSaid(reasons) }))
      }
      yield* Effect.logWarning("start failed; repairing and trying again").pipe(
        Effect.annotateLogs({ attempt, reason: redact(failure.reason) }),
      )
      if (host.repair !== undefined) {
        yield* host.repair(spec, failure).pipe(
          Effect.catchTag("HostError", (e) =>
            Effect.sync(() => {
              reasons[reasons.length - 1] += ` (repair: ${e.reason})`
            }).pipe(Effect.andThen(Effect.logWarning("repair failed", { reason: redact(e.reason) })))),
        )
      }
      yield* Effect.sleep(delay)
      delay = Duration.times(delay, 2)
    }
  })

/**
 * Build the spec, start the session, record it and post the start line; returns the supervision.
 * A host that cannot start the session (a missing working directory, say) is repaired and tried
 * again (startWithRepair); after the last attempt the task fails with every attempt's reason, so
 * its parent hears and the runner goes on to other tasks.
 */
const prepare = (config: RunnerConfig, supervising: Supervising, claim: Claim, redact: Redact) =>
  Effect.gen(function*() {
    const task = claim.task
    if (Option.isSome(task.project) && config.projects !== undefined && !config.projects.includes(task.project.value)) {
      return yield* new NotServed({ project: task.project.value })
    }
    const resolved = yield* Entries.use((e) => e.resolve({ project: task.project, role: task.for, machine: config.machine }))
    const thread = yield* Read.use((r) => r.thread(task.id))
    const dir = workingDirectory(task, resolved, config.defaultRoot)
    const agents = yield* config.agents()
    const agent = yield* Effect.fromResult(
      // The task's routed agent (ab.agent) may name its own harness and model: review routed to codex runs codex.
      resolveAgent(agents, task.for, resolved.settings, config.hostEnv ?? process.env, config.resolveRef, thread.agent),
    )
    const texts = yield* Effect.fromResult(promptTexts(agents.file))
    const secretValues = [...agent.secrets, ...Object.values(config.secretEnv ?? {})].filter((s) => s.length > 0)
    const redactAll = secretValues.length === 0 ? redact : (text: string) => redactor(secretValues)(redact(text))
    if (agent.unset.length > 0) yield* Effect.logWarning("agents file names unset variables", { unset: agent.unset.join(",") })
    const phase = phaseOf(task, agents, thread.phase)
    /** Fail the task with why it could not start, so its parent hears; the runner goes on. */
    const cannotStart = (why: string) =>
      Effect.gen(function*() {
        const reason = redactAll(`could not start a session: ${why}`).slice(0, 3000)
        yield* Claims.use((claims) => claims.fail(claim, reason))
        yield* Effect.logWarning("failed").pipe(Effect.annotateLogs({ reason }))
        return Effect.void
      })
    // A build session gets its own worktree and branch, from the project's checkout (cloned when
    // missing), and its task is labelled with both (ab.branch, ab.workspace). A later phase's task
    // inherits those labels: its session runs in that worktree when it is on this machine. Every
    // other session runs in the checkout as before. A build task verify or review sent back carries
    // the row's worktree and branch, and its session goes on there. A new branch is cut from the
    // row's base (ab.base), else the remote's default branch, which is then recorded as ab.base.
    let workspace: Pick<Workspace, "path" | "branch" | "base"> | undefined
    const inherited = thread.workspace !== undefined && thread.branch !== undefined && isDirectory(thread.workspace)
    if (phase === buildPhase && !inherited) {
      const made = yield* Effect.result(
        prepareWorkspace({ checkout: dir.path, repo: resolved.settings.repo, task, ticket: thread.ticket, base: thread.base }),
      )
      if (Result.isFailure(made)) return yield* cannotStart(made.failure.reason)
      workspace = made.success
    } else if (phase !== undefined && inherited) {
      workspace = { path: thread.workspace!, branch: thread.branch! }
    }
    const cwd = workspace?.path ?? dir.path
    const base = sessionEnv({ task, machine: config.machine, ...(workspace === undefined ? {} : { workspace }) })
    const hostEnv = config.hostEnv ?? process.env
    const env = {
      ...base,
      ...config.secretEnv,
      ...agent.env,
      ...(config.binDir === undefined ? {} : { PATH: sessionPath(config.binDir, agent.env.PATH ?? hostEnv.PATH) }),
    }
    // A task with a phase (its ab.phase, else its role's setting) gets the phase's prompt as its whole
    // head (docs/design/phases.md, "Prompts"), with the board's documents: the project's PRD and its
    // version, the org rules doc and the open projects. {{workspace}} and {{branch}} are filled here:
    // the worktree and its branch. A role that stands is also told how a standing session takes its
    // tasks and this task's id. That text is also the follow-up a running standing session (Herdr's)
    // is sent, so it gets the phase's prompt too, not the bare task.
    // A project-level phase (the project's review, learn) reads the project whole: {{prs}}, {{misses}};
    // a request's closing review and learn read only that request's tasks.
    const report = phase !== undefined && thread.row === undefined && Option.isSome(task.project) &&
        (phase === "learn" || phase === "review")
      ? yield* Read.use((r) => r.report(task.project.pipe(Option.getOrThrow), thread.request)).pipe(Effect.option, Effect.map(Option.getOrUndefined))
      : undefined
    const phasePrompt = phase === undefined ? undefined : standingPhasePrompt(
      (yield* Effect.fromResult(agentPhasePrompt(agents, {
        ...(yield* phaseDocs(task.project, thread.request)),
        phase,
        role: task.for,
        notes: resolved.notes,
        // A worktree cut now names its base before the board has it.
        thread: workspace?.base !== undefined && thread.base === undefined ? new Thread({ ...thread, base: workspace.base }) : thread,
        workspace: cwd,
        ...(report === undefined ? {} : { report }),
      }))).replace(/\{\{\s*branch\s*\}\}/g, (whole) => workspace?.branch ?? whole),
      task.for,
      task.id,
      texts,
    )
    const prompt = phasePrompt ??
      buildPrompt({
        texts,
        ...(agent.template === undefined ? {} : { template: agent.template }),
        manual: config.manual,
        role: task.for,
        roleDescription: agent.prompt ??
          Option.getOrElse(resolved.roleDescription, () => (task.for === "owner" ? "" : texts.roles[task.for])),
        notes: resolved.notes,
        thread,
        env: { ...base, ...agent.promptEnv },
      })
    const spec = new SessionSpec({
      role: task.for,
      ...(Option.isSome(task.project) ? { project: task.project.value } : {}),
      name: sessionName(task),
      cwd,
      command: agent.command,
      ...(agent.printArgs === undefined ? {} : { printArgs: agent.printArgs }),
      ...(agent.promptArgs === undefined ? {} : { promptArgs: agent.promptArgs }),
      prompt,
      followUp: phasePrompt ?? taskMessage(thread, texts),
      env,
    })
    // An op:// value the runner could not read fails the task with why, like a host that cannot start.
    const started = agent.unresolved.length > 0
      ? Result.fail(new HostError({ host: "runner", operation: "start", reason: agent.unresolved.join("; ") }))
      : yield* startWithRepair(spec, config, redactAll)
    if (Result.isFailure(started)) return yield* cannotStart(started.failure.reason)
    const handle = started.success
    const startedAt = yield* Clock.currentTimeMillis

    const where = redactAll(
      [
        handle.host,
        handle.where,
        ...(workspace !== undefined ? [`worktree ${workspace.path} on ${workspace.branch}`] : dir.isDefault ? [`default directory ${dir.path}`] : []),
      ].join(" · "),
    )
    const record = new RecordedSession({
      machine: config.machine,
      host: handle.host,
      id: handle.id,
      where: redactAll(handle.where),
      startedAt,
    })
    // One attempt only: a start line that committed but lost its reply must not be posted twice.
    // A worktree made here is written on the task, for the phases after it.
    const made = phase === buildPhase && workspace !== undefined
      ? { path: workspace.path, branch: workspace.branch, ...(workspace.base === undefined ? {} : { base: workspace.base }) }
      : undefined
    yield* Claims.use((claims) => claims.started(claim, where, record, made)).pipe(
      Effect.catchTag("BoardError", (e) => Effect.logWarning("start line not posted", { reason: redactAll(e.reason) })),
    )
    yield* Effect.logInfo("started").pipe(Effect.annotateLogs({ where }))
    return supervise(supervising, claim, handle, startedAt, config, redactAll, timeBoxOf(agents, phase, task.for))
  })

/**
 * Claim one task and start its session. Returns the effect that supervises it. Any failure or defect after the claim and before supervision releases the claim, so another machine
 * can take it, and ends in `StartFailed` so the runner backs off and carries on. Interruption
 * (shutdown) releases nothing; the lease lapses.
 */
const launch = (config: RunnerConfig, supervising: Supervising, slots: Semaphore.Semaphore) =>
  Effect.gen(function*() {
    const claim = yield* claimNext(config, supervising)
    const log = Effect.annotateLogs(taskLog(claim))
    const redact = redactor(secretsOf(config, claim.task.for))
    // The slot is taken only now, so a runner waiting for work never holds one. Another runner on
    // this machine may have taken the last one meanwhile: give the task back for later.
    if (!(yield* slots.takeIfAvailable(1))) {
      yield* Claims.use((claims) => claims.release(claim)).pipe(Effect.ignore)
      yield* Effect.logInfo("released: no session slot free").pipe(log)
      return Option.none()
    }
    yield* Effect.logInfo("claimed").pipe(log)

    const supervision = yield* prepare(config, supervising, claim, redact).pipe(
      Effect.onError(() => slots.release(1)),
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
    return Option.some(supervision)
  })

/**
 * Pick up the sessions an earlier runner on this machine left: each task still claimed under the
 * claim its session started with is supervised again (renewed, stopped when it closes, failed if
 * the session died); a task whose lease lapsed while its session still runs is claimed again for
 * it. A session the host cannot read, or one that ended on a task already free again, is left alone.
 */
const adoptOrphans = (config: RunnerConfig, supervising: Supervising, slots: Semaphore.Semaphore, sessions: FiberSet.FiberSet<void, never>) =>
  Effect.gen(function*() {
    const claims = yield* Claims
    const host = yield* Host
    const orphans = yield* claims.orphans(config.roles, config.projects === undefined ? {} : { projects: config.projects }).pipe(
      Effect.tapError((e) => Effect.logWarning("could not look for running sessions", { reason: e.reason })),
      Effect.orElseSucceed((): ReadonlyArray<Orphan> => []),
    )
    for (const orphan of orphans) {
      const redact = redactor(secretsOf(config, orphan.task.for))
      const handle = new SessionHandle({ host: orphan.session.host, id: orphan.session.id, where: orphan.session.where })
      const log = Effect.annotateLogs({
        task: orphan.task.id,
        role: orphan.task.for,
        project: Option.getOrElse(orphan.task.project, () => "-"),
      })
      const status = yield* Effect.result(host.status(handle))
      if (Result.isFailure(status)) {
        yield* Effect.logWarning("not adopted", { reason: redact(status.failure.reason) }).pipe(log)
        continue
      }
      let claim: Claim
      if (Option.isSome(orphan.claim)) {
        claim = orphan.claim.value
      } else {
        if (status.success._tag !== "Running") continue
        const won = yield* Effect.result(claims.reclaim(orphan.task))
        if (Result.isFailure(won)) continue
        claim = won.success
      }
      // The time box runs from the session's own start, so an adopted session keeps what it had left.
      const agents = yield* config.agents().pipe(Effect.option)
      const labelled = yield* Read.use((r) => r.thread(orphan.task.id)).pipe(
        Effect.map((t) => t.phase),
        Effect.orElseSucceed(() => undefined),
      )
      const timeBox = Option.isSome(agents) ? timeBoxOf(agents.value, phaseOf(orphan.task, agents.value, labelled), orphan.task.for) : undefined
      yield* slots.take(1)
      yield* Effect.logInfo("adopted").pipe(log)
      yield* FiberSet.run(
        sessions,
        supervise(supervising, claim, handle, orphan.session.startedAt, config, redact, timeBox).pipe(Effect.ensuring(slots.release(1))),
      )
    }
  })

/** How often the runner looks for projects that closed. */
const closeEvery = Duration.minutes(1)

/**
 * Every minute: each project the host keeps something open for (Herdr: a standing lead) that was
 * closed on the board (`project close`), the host closes. A project the board never listed is left alone. Only the lead's runner does this, so one runner per
 * machine closes each project once; a failed look is logged and tried again next time.
 */
const closeProjects = (config: RunnerConfig) =>
  Effect.gen(function*() {
    const host = yield* Host
    const entries = yield* Entries
    const open = yield* host.projects()
    if (open.length === 0) return
    const closed = yield* entries.closedProjects()
    for (const project of open.filter((p) => closed.includes(p))) {
      yield* host.closeProject(project)
      yield* Effect.logInfo("project closed").pipe(Effect.annotateLogs({ project }))
    }
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("could not close projects", Cause.pretty(cause))),
    Effect.repeat(Schedule.spaced(closeEvery)),
    Effect.when(Effect.succeed(config.roles.includes("lead"))),
  )

/**
 * Run until interrupted: pick up this machine's sessions left by an earlier runner, then claim
 * ready tasks for the configured roles, up to `maxSessions` at once, and supervise each session
 * independently; one failing never stops the others. A failure to claim or to start a session
 * backs off before claiming again.
 *
 * Shutdown: interrupting `run` stops claiming and stops supervising, nothing more. Sessions keep
 * running and no task is failed or released; the next runner on this machine adopts them, and a
 * lease that lapses meanwhile is claimed again for the same session.
 */
export const run: Effect.Effect<never, never, Runner | Claims | Read | Entries | Host> = Effect.gen(function*() {
  const config = yield* Runner
  const slots = config.slots ?? (yield* Semaphore.make(config.maxSessions ?? 4))
  const sessions = yield* FiberSet.make<void, never>()
  const supervising: Supervising = new Set()
  yield* Effect.logInfo("runner started").pipe(
    Effect.annotateLogs({ machine: config.machine, roles: config.roles.join(",") }),
  )
  yield* adoptOrphans(config, supervising, slots, sessions)
  // The orchestrator's runner also watches main: 👀, a task per thread of the owner's, replies passed on.
  if (config.roles.includes("orchestrator")) {
    const takeIn = yield* Effect.serviceOption(TakeIn)
    if (Option.isSome(takeIn)) yield* Effect.forkScoped(takeIn.value.run)
  }

  // Close what the host keeps open for a project the board no longer has (`project close`).
  yield* Effect.forkScoped(closeProjects(config))

  const next = Effect.gen(function*() {
    // Wait until a session slot is free, without holding it while no task is ready.
    yield* slots.take(1).pipe(Effect.andThen(slots.release(1)))
    const supervision = yield* launch(config, supervising, slots).pipe(
      Effect.retry(backoff),
      Effect.orDie, // the backoff never ends
    )
    if (Option.isNone(supervision)) return yield* Effect.sleep(idle)
    yield* FiberSet.run(sessions, supervision.value.pipe(Effect.ensuring(slots.release(1))))
  })

  return yield* Effect.forever(next).pipe(Effect.annotateLogs({ machine: config.machine }))
}).pipe(Effect.scoped)
