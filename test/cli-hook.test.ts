/**
 * `agent-board hook pre-tool-use`, the Claude Code PreToolUse hook the claude harness gives every
 * session (config.defaults.toml): it denies AskUserQuestion with "escalate with agent-board ask" and
 * lets every other tool through. Run as a session runs it: a session's environment, no settings
 * file, no board.
 */
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { cleanEnv, runCli, tempDir } from "./support/cli-board.ts"
import { preToolUse } from "../packages/cli/src/commands/hook.ts"

const deny = {
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "escalate with agent-board ask" },
}

const input = (tool: string) =>
  JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", tool_name: tool, tool_input: {} })

describe("preToolUse", () => {
  test("denies AskUserQuestion with the reason", () => {
    expect(JSON.parse(preToolUse(input("AskUserQuestion"))!)).toEqual(deny)
  })
  test("allows every other tool, and input it cannot read", () => {
    for (const tool of ["Bash", "Edit", "Read", "askuserquestion"]) expect(preToolUse(input(tool))).toBeUndefined()
    expect(preToolUse("not json")).toBeUndefined()
    expect(preToolUse("")).toBeUndefined()
  })
})

describe("agent-board hook pre-tool-use", () => {
  const env = () => ({
    ...cleanEnv(),
    XDG_CONFIG_HOME: join(tempDir("cli-hook"), "cfg"),
    AGENT_BOARD_ROLE: "implementer",
    AGENT_BOARD_MACHINE: "m1",
    AGENT_BOARD_TASK: "1",
  })

  test("AskUserQuestion: prints the deny, exits 0", async () => {
    const r = await runCli(["hook", "pre-tool-use"], { env: env(), cwd: tempDir("cli-hook"), stdin: input("AskUserQuestion") })
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual(deny)
  })

  test("any other tool: prints nothing, exits 0", async () => {
    const r = await runCli(["hook", "pre-tool-use"], { env: env(), cwd: tempDir("cli-hook"), stdin: input("Bash") })
    expect(r).toMatchObject({ code: 0, stdout: "" })
  })
})
