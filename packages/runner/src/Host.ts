/**
 * Contract 3: a host is an app that sessions run inside (headless, Herdr, Rex, cloud). Six calls,
 * and an optional seventh (repair), plain data in and out, so a host can become a separate program later.
 */
import { Context, type Effect, Schema } from "effect"

/** What to run: a name for the session, where, the agent command, the prompt, and the environment. */
export class SessionSpec extends Schema.Class<SessionSpec>("@agent-board/runner/SessionSpec")({
  /** e.g. "suppco-412-implementer" */
  name: Schema.String,
  /** The working directory on this machine. */
  cwd: Schema.String,
  /** The agent program and its flags, without the prompt, e.g. ["claude", "--model", "opus"]. */
  command: Schema.Array(Schema.String),
  /** The prompt; each host decides how to pass it (a print flag, the first message). */
  prompt: Schema.String,
  /** What a headless run puts before the prompt, from the harness (claude: ["-p"]); the host's default when absent. */
  printArgs: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What an interactive run puts right before the prompt, from the harness (devin: ["--"]); nothing when absent. */
  promptArgs: Schema.optionalKey(Schema.Array(Schema.String)),
  /** AGENT_BOARD_ROLE, AGENT_BOARD_PROJECT, AGENT_BOARD_TASK, AGENT_BOARD_MACHINE. Never a token. */
  env: Schema.Record(Schema.String, Schema.String),
  /** The role the session works as; a host may lay sessions out by it (Herdr nests contributors). */
  role: Schema.String,
  /** The project, when the task has one; a host may group a project's sessions (Herdr: one space each). */
  project: Schema.optionalKey(Schema.String),
  /**
   * The task alone, without the manual and role: what a host that keeps one standing session per
   * orchestrator and lead (Herdr) sends into that session when it is already running. The full
   * `prompt` starts it.
   */
  followUp: Schema.optionalKey(Schema.String),
}) {}

/** A running session as the host names it: which host, its own id, and where to look for it. */
export class SessionHandle extends Schema.Class<SessionHandle>("@agent-board/runner/SessionHandle")({
  /** e.g. "herdr" */
  host: Schema.String,
  /** The host's own id for the session. */
  id: Schema.String,
  /** Shown in the task's start line, e.g. `Herdr tab "suppco-412-implementer"`. */
  where: Schema.String,
}) {}

/** Whether a session is still running, or how it ended. */
export const SessionStatus = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Running") }),
  Schema.Struct({ _tag: Schema.Literal("Exited"), code: Schema.Int }),
])
export type SessionStatus = typeof SessionStatus.Type

/** A host call failed; `host` and `operation` say which, `reason` says why. */
export class HostError extends Schema.TaggedError<HostError>()("HostError", {
  host: Schema.String,
  operation: Schema.String,
  reason: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/** The host contract: start, status, stop, show, repair; and the projects it keeps sessions open for. */
export class Host extends Context.Service<Host, {
  /** Open a session for the spec; returns where it is running. */
  start(spec: SessionSpec): Effect.Effect<SessionHandle, HostError>
  /**
   * After `start(spec)` failed with `failure`: put right what the host can, so the next start of the
   * same spec can work (Rex: drop an empty project session, close a stale block of the same name).
   * The runner calls it between start attempts; a host without one is simply started again.
   */
  repair?(spec: SessionSpec, failure: HostError): Effect.Effect<void, HostError>
  /** Whether the session still runs, or its exit code. */
  status(handle: SessionHandle): Effect.Effect<SessionStatus, HostError>
  /** End the session. */
  stop(handle: SessionHandle): Effect.Effect<void, HostError>
  /** Bring the session in front of you; may do nothing. */
  show(handle: SessionHandle): Effect.Effect<void, HostError>
  /** The projects this host keeps something open for between tasks (Herdr: a standing lead); none for most hosts. */
  projects(): Effect.Effect<ReadonlyArray<string>, HostError>
  /** Close what this host keeps open for a closed project (Herdr: its standing lead and space); may do nothing. */
  closeProject(project: string): Effect.Effect<void, HostError>
}>()("@agent-board/runner/Host") {}
