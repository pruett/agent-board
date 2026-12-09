/**
 * `hook pre-tool-use`: a Claude Code PreToolUse hook that denies AskUserQuestion: a session's
 * questions go up the board with `agent-board ask`, where the owner's inbox has them, never to a
 * prompt in a pane nobody watches. Every other tool passes. Unlisted: plumbing.
 *
 * The claude harness no longer runs it (config.defaults.toml): its hook is plain sh, so it denies
 * with no agent-board, or an old one, on the session's PATH. Kept for sessions started with the
 * earlier settings, which still name this command.
 */
import { Console, Effect } from "effect"
import { Command } from "effect/cli"

/** The tool the hook denies, and why. */
export const deniedTool = "AskUserQuestion"
export const denyReason = "escalate with agent-board ask"

/**
 * The hook's answer to Claude Code's PreToolUse input (JSON on stdin): a deny for AskUserQuestion,
 * nothing (go on as usual) for any other tool or input it cannot read.
 */
export const preToolUse = (input: string): string | undefined => {
  let tool: unknown
  try {
    tool = (JSON.parse(input) as { tool_name?: unknown }).tool_name
  } catch {
    return undefined
  }
  if (tool !== deniedTool) return undefined
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: denyReason },
  })
}

const preToolUseCommand = Command.make(
  "pre-tool-use",
  {},
  Effect.fn(function*() {
    // Unreadable stdin: no answer, so the tool goes on as usual.
    const input = yield* Effect.tryPromise(() => Bun.stdin.text()).pipe(Effect.orElseSucceed(() => ""))
    const out = preToolUse(input)
    if (out !== undefined) yield* Console.log(out)
  }),
).pipe(Command.withDescription("Claude Code PreToolUse hook: deny AskUserQuestion (escalate with agent-board ask); allow every other tool"))

export const hook = Command.make("hook").pipe(
  Command.withDescription("Hooks the runner gives agent sessions"),
  Command.withSubcommands([preToolUseCommand]),
)
