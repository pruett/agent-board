/**
 * Pure pieces of a session's spec: its name, working directory, command and environment.
 */
import { Option } from "effect"
import type { Resolved, Task } from "@agent-board/protocol"

/** `<project>-<task id>-<role>`; a task with no project (the orchestrator's) uses `orchestrator`. */
export const sessionName = (task: Task): string =>
  `${Option.getOrElse(task.project, () => "orchestrator")}-${task.id}-${task.for}`

/** Where a session runs, and whether that is the default directory rather than the machine's setting. */
export interface WorkingDirectory {
  readonly path: string
  readonly isDefault: boolean
}

/** The machine's `working_directory.<machine>`, else `<default root>/<project>` (or `orchestrator` with no project). */
export const workingDirectory = (task: Task, resolved: Resolved, defaultRoot: string): WorkingDirectory =>
  Option.match(resolved.workingDirectory, {
    onSome: (path) => ({ path, isDefault: false }),
    onNone: () => ({
      path: `${defaultRoot.replace(/\/+$/, "")}/${Option.getOrElse(task.project, () => "orchestrator")}`,
      isDefault: true,
    }),
  })

/**
 * The session's environment: who it runs as and where. No URL and no token: the session's CLI
 * reads both from this machine's settings file, so a shell profile cannot replace them and no
 * command line carries the token. A build session also gets its worktree and branch as
 * AGENT_BOARD_WORKSPACE and AGENT_BOARD_BRANCH (the values its prompt's {{workspace}} and
 * {{branch}} are filled with).
 */
export const sessionEnv = (options: {
  readonly task: Task
  readonly machine: string
  readonly workspace?: { readonly path: string; readonly branch: string }
}): Record<string, string> => ({
  AGENT_BOARD_ROLE: options.task.for,
  ...Option.match(options.task.project, { onNone: () => ({}), onSome: (project) => ({ AGENT_BOARD_PROJECT: project }) }),
  AGENT_BOARD_TASK: options.task.id,
  AGENT_BOARD_MACHINE: options.machine,
  ...(options.workspace === undefined
    ? {}
    : { AGENT_BOARD_WORKSPACE: options.workspace.path, AGENT_BOARD_BRANCH: options.workspace.branch }),
})

/**
 * A session's PATH: the runner's own `agent-board` directory first, then the given PATH (the agents
 * config's, else the runner's) without that directory again. Set explicitly because Rex and Herdr
 * start sessions with their own environment, which may lack it (no ~/.local/bin, say).
 */
export const sessionPath = (binDir: string, path: string | undefined): string =>
  [binDir, ...(path ?? "").split(":").filter((d) => d !== "" && d !== binDir)].join(":")
