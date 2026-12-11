/** The names agent-board gives Rex sessions and blocks: the only identity Rex keeps for us. */

/** HQ's Rex session. */
export const hqLabel = "🧭 agent-board"
/** A project's Rex sessions start with this. */
export const projectPrefix = "📁 "
export const projectLabel = (project: string) => `${projectPrefix}${project}`

/** The block label of a role's standing session: `ab-orchestrator`, or `ab-lead-<project>`. */
export const standingName = (role: "orchestrator" | "lead", project?: string): string =>
  role === "orchestrator" ? "ab-orchestrator" : `ab-lead-${project ?? ""}`

/** The fixed block labels of HQ's other panes, opened by `up`. */
export const mapName = "ab-map"
export const runnerName = "ab-runner"
/** The local board server's pane (`agent-board board serve`), at the top of HQ's logs tab; `up` opens it when config.toml has `[board]`. */
export const boardName = "ab-board"
/** The gateway's pane (`agent-board gateway serve`), under `ab-board` in the logs tab; `up` opens it when config.toml has `[gateway]`. */
export const gatewayName = "ab-gateway"
/** The pane tailing the brew Postgres log, under the board's and the gateway's panes in the logs tab; `up` opens it with the board. */
export const postgresName = "ab-postgres"

/** HQ's logs tab: its title, and its panes top to bottom. */
export const logsTitle = "logs"
export const logsOrder: ReadonlyArray<string> = [boardName, gatewayName, postgresName, runnerName]

/** The blocks that mark a session as HQ, whatever it is called now. */
export const hqMarkers: ReadonlySet<string> = new Set([standingName("orchestrator"), mapName, runnerName])

/**
 * The label a session should have, from the blocks in it: HQ's, or a project's when it holds that
 * project's lead. An agent in the session may rename it (Rex's start-up hook asks Claude to); this
 * is how the name comes back.
 */
export const expectedLabel = (blockLabels: ReadonlyArray<string>): string | undefined => {
  if (blockLabels.some((l) => hqMarkers.has(l))) return hqLabel
  const lead = blockLabels.find((l) => l.startsWith("ab-lead-"))
  return lead === undefined ? undefined : projectLabel(lead.slice("ab-lead-".length))
}
