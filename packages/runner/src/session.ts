/**
 * Pure pieces of a session's spec: its name, working directory, command and environment.
 */
import { Option } from "effect"
import { mainChannel, type Resolved, type Role, type Task } from "@agent-board/protocol"

/** `<project>-<task id>-<role>`; a task with no project (the orchestrator's) uses `main`. */
export const sessionName = (task: Task): string =>
  `${Option.getOrElse(task.project, () => mainChannel)}-${task.id}-${task.for}`

/** Where a session runs, and whether that is the default directory rather than the machine's setting. */
export interface WorkingDirectory {
  readonly path: string
  readonly isDefault: boolean
}

/** The machine's `working_directory.<machine>`, else `<default root>/<project>` (or `main` with no project). */
export const workingDirectory = (task: Task, resolved: Resolved, defaultRoot: string): WorkingDirectory =>
  Option.match(resolved.workingDirectory, {
    onSome: (path) => ({ path, isDefault: false }),
    onNone: () => ({
      path: `${defaultRoot.replace(/\/+$/, "")}/${Option.getOrElse(task.project, () => mainChannel)}`,
      isDefault: true,
    }),
  })

/** The role's agent command (default `claude`), plus `--model <value>` when `<role>.model` is set. */
export const agentCommand = (
  role: Role,
  resolved: Resolved,
  commands: Partial<Record<Role, ReadonlyArray<string>>> = {},
): ReadonlyArray<string> => {
  const base = commands[role] ?? ["claude"]
  const model = resolved.settings[`${role}.model`]
  return model === undefined ? base : [...base, "--model", model]
}

/**
 * The session's environment: who it runs as and where. No URL and no token: the session's CLI
 * reads both from this machine's settings file, so a shell profile cannot replace them and no
 * command line carries the token.
 */
export const sessionEnv = (options: {
  readonly task: Task
  readonly machine: string
}): Record<string, string> => ({
  AGENT_BOARD_ROLE: options.task.for,
  ...Option.match(options.task.project, { onNone: () => ({}), onSome: (project) => ({ AGENT_BOARD_PROJECT: project }) }),
  AGENT_BOARD_TASK: options.task.id,
  AGENT_BOARD_MACHINE: options.machine,
})
