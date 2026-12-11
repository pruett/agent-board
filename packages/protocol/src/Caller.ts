/**
 * Who is calling: the role, the machine, and the project and task the session is on. Every verb
 * reads it from here, so an agent never types a channel, label or recipient. Filled from
 * AGENT_BOARD_ROLE, AGENT_BOARD_PROJECT and AGENT_BOARD_TASK in a session, or from ~/.config for you; that reading
 * belongs to the CLI, not here.
 */
import { Context, Layer, type Option } from "effect"
import type { TaskId } from "./Board.ts"
import type { Role } from "./chain.ts"

/** The caller's identity and position: role, machine, project if any, current task if any, and whether checks are strict. */
export class Caller extends Context.Service<Caller, {
  readonly role: Role
  readonly machine: string
  readonly project: Option.Option<string>
  readonly task: Option.Option<TaskId>
  /**
   * Whether the per-role action checks apply (chain.ts `refusal`); true when absent. The CLI sets it
   * from the config file's `strict` (false by default while exploring). Owner-only actions (approve,
   * rules update) stay owner-only either way.
   */
  readonly strict?: boolean
}>()("@agent-board/protocol/Caller") {
  /** A Caller from plain values; the CLI builds one from the environment. */
  static readonly layer = (caller: Caller["Service"]): Layer.Layer<Caller> => Layer.succeed(Caller, caller)
}
