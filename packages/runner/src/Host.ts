/**
 * Contract 3: a host is an app that sessions run inside (headless, Herdr, Rex, cloud). Four calls,
 * plain data in and out, so a host can become a separate program later.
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
  /** AGENT_BOARD_ROLE, AGENT_BOARD_PROJECT, AGENT_BOARD_TASK, AGENT_BOARD_MACHINE. Never a token. */
  env: Schema.Record(Schema.String, Schema.String),
  /**
   * Where to open it: a place an earlier session's handle named (in Herdr, a tab), so a lead's
   * sessions and its contributors' share one. Absent: a new place.
   */
  place: Schema.optionalKey(Schema.String),
}) {}

/** A running session as the host names it: which host, its own id, and where to look for it. */
export class SessionHandle extends Schema.Class<SessionHandle>("@agent-board/runner/SessionHandle")({
  /** e.g. "herdr" */
  host: Schema.String,
  /** The host's own id for the session. */
  id: Schema.String,
  /** Shown in the task's start line, e.g. `Herdr tab "suppco-412-implementer"`. */
  where: Schema.String,
  /** The place it opened in (a Herdr tab), for later sessions to open beside it; absent when the host has none. */
  place: Schema.optionalKey(Schema.String),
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

/** The host contract: start, status, stop, show. */
export class Host extends Context.Service<Host, {
  /** Open a session for the spec; returns where it is running. */
  start(spec: SessionSpec): Effect.Effect<SessionHandle, HostError>
  /** Whether the session still runs, or its exit code. */
  status(handle: SessionHandle): Effect.Effect<SessionStatus, HostError>
  /** End the session. */
  stop(handle: SessionHandle): Effect.Effect<void, HostError>
  /** Bring the session in front of you; may do nothing. */
  show(handle: SessionHandle): Effect.Effect<void, HostError>
}>()("@agent-board/runner/Host") {}
