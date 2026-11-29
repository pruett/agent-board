/** The worker roles, which coding agent runs a task (from its resolved role settings), and the argv that starts it. */
import type { ResolvedRole } from "./org.ts"

export const roles = ["researcher", "implementer", "reviewer"] as const
export type Role = (typeof roles)[number]

export const isRole = (value: string): value is Role => (roles as ReadonlyArray<string>).includes(value)

export interface AgentChoice {
  readonly kind: "claude" | "codex"
  readonly model: string
}

/** The agent for a task: the role's model, or the one its settings name for the task's type. */
export const agentFor = (
  role: Pick<ResolvedRole, "agent" | "model" | "models_by_type">,
  labels: Readonly<Record<string, string>>,
): AgentChoice => ({
  kind: role.agent,
  model: (labels.type === undefined ? undefined : role.models_by_type[labels.type]) ?? role.model,
})

export interface Executables {
  readonly claude: string
  readonly codex: string
  /**
   * A Claude config folder just for agents (AGENT_CLAUDE_CONFIG_DIR, logged in once). With it,
   * agents see none of the person's own CLAUDE.md, skills or connectors; without it, the person's
   * CLAUDE.md still reaches them.
   */
  readonly claudeConfigDir?: string
}

/** Claude-only launch settings from the role; codex ignores them. */
export interface ClaudeExtras {
  /** A plugin folder holding only the role's skills; with it, the user's own settings, skills and MCP servers stay out. */
  readonly pluginDir?: string
  readonly toolsDenied?: ReadonlyArray<string>
  readonly effort?: string
}

/** The argv that runs one agent on one prompt; the prompt is a single item, never shell text. */
export const launchArgv = (agent: AgentChoice, prompt: string, exe: Executables, extras: ClaudeExtras = {}): Array<string> =>
  agent.kind === "claude"
    ? [
      exe.claude,
      "--model",
      agent.model,
      "--permission-mode",
      "auto",
      "--output-format",
      "stream-json",
      "--verbose",
      ...(extras.pluginDir === undefined
        ? []
        : ["--setting-sources", "project,local", "--strict-mcp-config", "--plugin-dir", extras.pluginDir]),
      ...(extras.toolsDenied === undefined || extras.toolsDenied.length === 0 ? [] : ["--disallowedTools", ...extras.toolsDenied]),
      ...(extras.effort === undefined ? [] : ["--effort", extras.effort]),
      "-p",
      prompt,
    ]
    : [exe.codex, "exec", "-m", agent.model, "-s", "workspace-write", "-c", "sandbox_workspace_write.network_access=true", prompt]
