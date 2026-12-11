/**
 * Fakes for the runner's tests: an in-memory board behind Claims, Read and Entries, a host that
 * records what it was asked, and a logger that keeps every line. Plain mutable state, so a test can
 * change the world (complete a task, end a session) and look at what the runner did.
 */
import { DateTime, Effect, Layer, Logger, Option, Redacted, References, Schema } from "effect"
import {
  BoardError,
  Claim,
  Claims,
  ClaimState,
  type DocVersion,
  Entries,
  MessageId,
  type Note,
  type Orphan,
  Read,
  type Resolved,
  type Role,
  Task,
  TaskId,
  type TaskState,
  ProjectReport,
  Thread,
  ThreadMessage,
} from "@agent-board/protocol"
import { templateConfig as defaults } from "../config-folder.ts"
import {
  type AgentsConfig,
  AgentsFile,
  Host,
  HostError,
  mergeLayers,
  Runner,
  type RunnerConfig,
  SessionHandle,
  type SessionSpec,
  type SessionStatus,
} from "@agent-board/runner"

export const t0 = DateTime.makeUnsafe(0)

/** A task for a role, ready to claim. */
export const makeTask = (id: string, role: Role, project: string | undefined, brief = `brief ${id}`): Task =>
  new Task({
    id: TaskId.make(id),
    channel: project === undefined ? "main" : `p/${project}/work`,
    for: role,
    from: role === "orchestrator" ? "owner" : "lead",
    kind: "assign",
    project: Option.fromNullishOr(project),
    parent: Option.none(),
    state: "ready",
    brief,
    result: Option.none(),
  })

interface Held {
  task: Task
  state: TaskState
  lease: string | undefined
  messages: Array<ThreadMessage>
}

/** The in-memory board. */
export class FakeBoard {
  readonly tasks = new Map<string, Held>()
  /** The org's open projects. */
  projects: Array<string> = []
  /** Projects closed with `project close`. */
  closedProjects: Array<string> = []
  readonly calls = {
    next: 0,
    nextProjects: [] as Array<ReadonlyArray<string> | undefined>,
    nextAgents: [] as Array<ReadonlyArray<string> | undefined>,
    renew: [] as Array<string>,
    release: [] as Array<string>,
    fail: [] as Array<{ task: string; reason: string; timedOut?: string }>,
    restart: [] as Array<{ task: string; line: string }>,
    resetRestarts: [] as Array<string>,
    started: [] as Array<{ task: string; where: string; workspace?: { path: string; branch: string } }>,
  }
  /** Per project: the PRD `Entries.doc` answers (none: version 0, no text). */
  readonly prds = new Map<string, { text: string; version: number }>()
  /** The org rules doc's text, when there is one. */
  rules: string | undefined = undefined
  /** Per task: how many sessions in a row were restarted after the session limit. */
  readonly restarts = new Map<string, number>()
  /** What `orphans` answers: sessions an earlier runner left. */
  orphanList: Array<Orphan> = []
  /** Per task: how many upcoming `state` calls fail with a BoardError. */
  readonly stateFailures = new Map<string, number>()
  /** What `resolve` returns for a session: settings, working directory, role description, notes. */
  resolved: (project: Option.Option<string>, role: Role) => Resolved = () => ({
    settings: {},
    workingDirectory: Option.none(),
    roleDescription: Option.none(),
    notes: [],
  })
  private leases = 0

  add(task: Task, messages: ReadonlyArray<{ from: string; text: string }> = []): void {
    this.tasks.set(task.id, {
      task,
      state: "ready",
      lease: undefined,
      messages: messages.map((m, i) => new ThreadMessage({ id: MessageId.make(`${task.id}.${i}`), from: m.from, at: t0, text: m.text })),
    })
  }

  /** Close or park a task as an agent would: it is no longer held by anyone. */
  set(id: string, state: TaskState): void {
    const held = this.tasks.get(id)!
    held.state = state
    held.lease = undefined
  }

  /** Tasks whose claim ran out while still shown as claimed: renewing says `claim_lost`. */
  readonly expired = new Set<string>()

  /** Let a claim's lease run out: ready again, still labelled with the claim. */
  lapse(id: string): void {
    this.tasks.get(id)!.state = "ready"
  }

  /** Hold a task under a given lease, as an earlier runner's claim. */
  hold(id: string, lease: string): Claim {
    const held = this.tasks.get(id)!
    held.state = "claimed"
    held.lease = lease
    return new Claim({ task: held.task, lease })
  }

  state(id: string): TaskState {
    return this.tasks.get(id)!.state
  }

  private holder(claim: Claim): Held | undefined {
    const held = this.tasks.get(claim.task.id)
    return held !== undefined && held.lease === claim.lease ? held : undefined
  }

  readonly claims = Layer.succeed(Claims, Claims.of({
    next: (roles, options) =>
      Effect.sync(() => {
        this.calls.next++
        this.calls.nextProjects.push(options?.projects)
        this.calls.nextAgents.push(options?.agents)
        for (const held of this.tasks.values()) {
          const project = Option.getOrUndefined(held.task.project)
          const served = options?.projects === undefined || project === undefined || options.projects.includes(project)
          const agent = labelsOf(held.task)["ab.agent"]
          const ours = options?.agents === undefined || agent === undefined || options.agents.includes(agent)
          if (held.state === "ready" && roles.includes(held.task.for) && served && ours && !options?.exclude?.includes(held.task.id)) {
            held.state = "claimed"
            held.lease = `lease-${++this.leases}`
            return Option.some(new Claim({ task: held.task, lease: held.lease }))
          }
        }
        return Option.none()
      }),
    renew: (claim) =>
      this.expired.has(claim.task.id)
        ? Effect.fail(new BoardError({ operation: "renew", reason: "this claim is over", code: "claim_lost" }))
        : Effect.sync(() => void this.calls.renew.push(claim.task.id)),
    release: (claim) =>
      Effect.sync(() => {
        this.calls.release.push(claim.task.id)
        const held = this.holder(claim)
        if (held) {
          held.state = "ready"
          held.lease = undefined
        }
      }),
    state: (claim) =>
      Effect.suspend(() => {
        const failures = this.stateFailures.get(claim.task.id) ?? 0
        if (failures > 0) {
          this.stateFailures.set(claim.task.id, failures - 1)
          return Effect.fail(new BoardError({ operation: "state", reason: "board unreachable" }))
        }
        const held = this.tasks.get(claim.task.id)!
        const ours = held.lease === claim.lease
        return Effect.succeed(
          new ClaimState({
            state: held.state,
            held: held.state === "claimed" && ours,
            lapsed: held.state === "ready" && ours,
            restarts: this.restarts.get(claim.task.id) ?? 0,
          }),
        )
      }),
    fail: (claim, reason, options) =>
      Effect.sync(() => {
        this.calls.fail.push({ task: claim.task.id, reason, ...(options?.timedOut === undefined ? {} : { timedOut: options.timedOut }) })
        this.set(claim.task.id, "failed")
      }),
    restart: (claim, line) =>
      Effect.suspend(() => {
        const held = this.holder(claim)
        if (held === undefined) {
          return Effect.fail(new BoardError({ operation: "release", reason: "not held", code: "claim_not_held" }))
        }
        this.calls.restart.push({ task: claim.task.id, line })
        this.restarts.set(claim.task.id, (this.restarts.get(claim.task.id) ?? 0) + 1)
        held.messages.push(new ThreadMessage({ id: MessageId.make(`${claim.task.id}.${held.messages.length}`), from: "runner", at: t0, text: line }))
        held.state = "ready"
        held.lease = undefined
        return Effect.void
      }),
    resetRestarts: (task) =>
      Effect.sync(() => {
        this.calls.resetRestarts.push(task.id)
        this.restarts.delete(task.id)
      }),
    started: (claim, where, _session, workspace) =>
      Effect.sync(() => {
        this.calls.started.push({ task: claim.task.id, where, ...(workspace === undefined ? {} : { workspace: { ...workspace } }) })
        // As the board does: the task is labelled with its worktree.
        if (workspace !== undefined) {
          const held = this.tasks.get(claim.task.id)!
          held.task = withLabels(held.task, { "ab.branch": workspace.branch, "ab.workspace": workspace.path })
        }
      }),
    orphans: () => Effect.sync(() => this.orphanList),
    reclaim: (task) =>
      Effect.suspend(() => {
        const held = this.tasks.get(task.id)!
        if (held.state !== "ready" && !this.expired.has(task.id)) {
          return Effect.fail(new BoardError({ operation: "claim", reason: "not ready", code: "task_claimed" }))
        }
        this.expired.delete(task.id)
        held.state = "claimed"
        held.lease = `lease-${++this.leases}`
        return Effect.succeed(new Claim({ task: held.task, lease: held.lease }))
      }),
  }))

  readonly read = Layer.succeed(Read, Read.of({
    inbox: () => Effect.succeed([]),
    tree: () => Effect.succeed([]),
    thread: (id) =>
      Effect.sync(() => {
        const held = this.tasks.get(id)!
        const labels = labelsOf(held.task)
        const extra = (["phase", "branch", "workspace", "ticket", "row", "base", "pr", "head", "agent"] as const).flatMap((k) => labels[`ab.${k}`] === undefined ? [] : [[k, labels[`ab.${k}`]!]])
        return new Thread({ task: held.task, messages: held.messages, ...Object.fromEntries(extra) })
      }),
    report: (project) => Effect.succeed(new ProjectReport({ project, rows: [], closing: [], misses: [] })),
  }))

  readonly entries = Layer.succeed(Entries, Entries.of({
    show: () => Effect.succeed([]),
    set: () => Effect.void,
    remember: () => Effect.void,
    remove: () => Effect.void,
    history: () => Effect.succeed([]),
    roleShow: () => Effect.succeed(Option.none()),
    roleEdit: () => Effect.void,
    roleHistory: () => Effect.succeed([]),
    roleReset: () => Effect.void,
    resolve: (session) => Effect.sync(() => this.resolved(session.project, session.role)),
    projects: () => Effect.sync(() => [...this.projects]),
    doc: (scope) =>
      Effect.sync(() => {
        const found = scope === "org"
          ? (this.rules === undefined ? undefined : { text: this.rules, version: 1 })
          : this.prds.get(scope.project)
        const doc: DocVersion = {
          key: scope === "org" ? "rules" : "prd",
          version: found?.version ?? 0,
          text: found?.text ?? "",
          at: Option.none(),
          by: Option.none(),
        }
        return doc
      }),
    closedProjects: () => Effect.sync(() => [...this.closedProjects]),
    makeProject: (name) => Effect.sync(() => !this.projects.includes(name) && this.projects.push(name) > 0),
    closeProject: (name) => Effect.sync(() => {
      this.projects = this.projects.filter((p) => p !== name)
      return []
    }),
  }))
}

/**
 * The board labels a fake task carries (`ab.phase`, `ab.agent`, `ab.branch`, …): the real Task has
 * none, so tests attach them as a `labels` field; the fake Read and Claims read them as the board's.
 */
export const labelsOf = (task: Task): Readonly<Record<string, string>> =>
  (task as unknown as { readonly labels?: Record<string, string> }).labels ?? {}

/** A copy of a task with these labels added. */
export const withLabels = (task: Task, labels: Readonly<Record<string, string>>): Task =>
  Object.assign(new Task({ ...task }), { labels: { ...labelsOf(task), ...labels } })

/** A note, optionally aimed at a role. */
export const note = (id: string, text: string, role?: Role): Note =>
  role === undefined ? { kind: "note", id, text } : { kind: "note", id, text, role }

/** The fake host: sessions by id, each running until the test ends it. */
export class FakeHost {
  readonly starts: Array<SessionSpec> = []
  /** Projects the host keeps something open for, and those it was told to close. */
  open: Array<string> = []
  readonly closed: Array<string> = []
  readonly stops: Array<string> = []
  readonly status = new Map<string, SessionStatus>()
  /** How many upcoming `start` calls fail. */
  startFailures = 0
  /** The specs `repair` was called for, after a failed start, with the failure's reason. */
  readonly repairs: Array<{ readonly name: string; readonly reason: string }> = []

  /** Sessions the host still considers running. */
  running(): Array<string> {
    return [...this.status].filter(([, s]) => s._tag === "Running").map(([id]) => id)
  }

  exit(name: string, code: number): void {
    this.status.set(name, { _tag: "Exited", code })
  }

  readonly layer = Layer.succeed(Host, Host.of({
    start: (spec) =>
      Effect.suspend(() => {
        if (this.startFailures > 0) {
          this.startFailures--
          return Effect.fail(new HostError({ host: "fake", operation: "start", reason: "no such directory" }))
        }
        this.starts.push(spec)
        this.status.set(spec.name, { _tag: "Running" })
        return Effect.succeed(new SessionHandle({ host: "fake", id: spec.name, where: `fake tab "${spec.name}"` }))
      }),
    repair: (spec, failure) => Effect.sync(() => void this.repairs.push({ name: spec.name, reason: failure.reason })),
    status: (handle) => Effect.sync(() => this.status.get(handle.id)!),
    stop: (handle) =>
      Effect.sync(() => {
        this.stops.push(handle.id)
        this.status.set(handle.id, { _tag: "Exited", code: 143 })
      }),
    show: () => Effect.void,
    projects: () => Effect.sync(() => [...this.open]),
    closeProject: (project) =>
      Effect.sync(() => {
        this.closed.push(project)
        this.open = this.open.filter((p) => p !== project)
      }),
  }))
}

/** One logged line: its message and annotations. */
export interface LogLine {
  readonly message: string
  readonly annotations: Readonly<Record<string, unknown>>
}

/** A logger that keeps every line in `lines`. */
export const captureLogs = () => {
  const lines: Array<LogLine> = []
  const logger = Logger.make((options) => {
    const message = Array.isArray(options.message) ? options.message : [options.message]
    lines.push({
      message: String(message[0]),
      annotations: { ...options.fiber.getRef(References.CurrentLogAnnotations), ...(message[1] ?? {}) },
    })
  })
  return { lines, layer: Logger.layer([logger]) }
}

/** The template agents config without its model names, with stand-in role prompts for the implementer and the reviewer. */
export const defaultAgents: AgentsConfig = {
  file: Schema.decodeUnknownSync(AgentsFile)(mergeLayers(defaults, {
    models: null,
    prompt: { roles: { implementer: "DEFAULT implementer description.", reviewer: "DEFAULT reviewer description." } },
  })),
  prompts: {},
}

export const baseConfig: RunnerConfig = {
  machine: "mac-1",
  roles: ["implementer", "reviewer"],
  defaultRoot: "/home/me/work",
  manual: "MANUAL: use the verbs.",
  agents: () => Effect.succeed(defaultAgents),
  boardUrl: "https://board.example",
  token: (role) => Redacted.make(`token-for-${role}`),
}

/** Wrap a fake service to change one call, e.g. to fail once or to race. */
export interface Overrides {
  readonly claims?: (service: Claims["Service"]) => Claims["Service"]
  readonly entries?: (service: Entries["Service"]) => Entries["Service"]
  readonly read?: (service: Read["Service"]) => Read["Service"]
  readonly host?: (service: Host["Service"]) => Host["Service"]
}

/** Everything `run` needs, from the fakes, with any calls overridden. */
export const layers = (
  board: FakeBoard,
  host: FakeHost,
  config: Partial<RunnerConfig> = {},
  overrides: Overrides = {},
) =>
  Layer.mergeAll(
    Layer.effect(Claims, Effect.map(Claims, (s) => overrides.claims?.(s) ?? s)).pipe(Layer.provide(board.claims)),
    Layer.effect(Entries, Effect.map(Entries, (s) => overrides.entries?.(s) ?? s)).pipe(Layer.provide(board.entries)),
    Layer.effect(Read, Effect.map(Read, (s) => overrides.read?.(s) ?? s)).pipe(Layer.provide(board.read)),
    Layer.effect(Host, Effect.map(Host, (s) => overrides.host?.(s) ?? s)).pipe(Layer.provide(host.layer)),
    Runner.layer({ ...baseConfig, ...config }),
  )
