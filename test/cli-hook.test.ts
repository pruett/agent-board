/**
 * The Claude Code PreToolUse hook the claude harness gives every session (config.defaults.toml): it
 * denies AskUserQuestion with "escalate with agent-board ask". The hook is plain sh, run as Claude
 * Code runs it, so it denies with no agent-board on the PATH and with an old one that has no `hook`.
 * Also `agent-board hook pre-tool-use`, kept for sessions started with the earlier settings.
 */
import { describe, expect, test } from "bun:test"
import { chmodSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Result } from "effect"
import { resolveAgent, sessionPath } from "@agent-board/runner"
import { cleanEnv, runCli, tempDir } from "./support/cli-board.ts"
import { preToolUse } from "../packages/cli/src/commands/hook.ts"
import { loadAgents } from "../packages/cli/src/agentsConfig.ts"
import { platformLayer } from "../packages/cli/src/settings.ts"
import { orchestratorEnv } from "../packages/cli/src/commands/up.ts"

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

describe("the claude harness's hook, as Claude Code runs it", () => {
  /** The built-in hooks every claude session gets, from config.defaults.toml through the agents file. */
  const builtInHooks = async () => {
    const loaded = await Effect.runPromise(
      loadAgents({ env: { XDG_CONFIG_HOME: join(tempDir("cli-hook"), "cfg") } }).pipe(Effect.provide(platformLayer)),
    )
    const command = Result.getOrThrow(resolveAgent(loaded, "orchestrator")).command
    const settings = JSON.parse(command[command.indexOf("--settings") + 1]!) as {
      hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }> }
    }
    return settings.hooks.PreToolUse
  }

  /** Run a hook command as Claude Code does: through the shell, the tool call's JSON on stdin. */
  const runHook = async (command: string, path: string, stdin = input("AskUserQuestion")) => {
    const p = Bun.spawn(["/bin/sh", "-c", command], {
      env: { PATH: path, HOME: tempDir("cli-hook") },
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return { code, stdout, stderr }
  }

  test("two hooks, AskUserQuestion and Bash, neither of which runs agent-board", async () => {
    const hooks = await builtInHooks()
    expect(hooks.map((h) => h.matcher)).toEqual(["AskUserQuestion", "Bash"])
    for (const h of hooks) {
      expect(h.hooks).toHaveLength(1)
      expect(h.hooks[0]!.command).not.toContain("agent-board hook")
    }
  })

  test("denies (exit 2, the reason on stderr) with no agent-board on the PATH", async () => {
    const [hook] = (await builtInHooks())[0]!.hooks
    expect(Bun.which("agent-board", { PATH: "/usr/bin:/bin" })).toBeNull()
    expect(await runHook(hook!.command, "/usr/bin:/bin")).toEqual({ code: 2, stdout: "", stderr: "escalate with agent-board ask\n" })
  })

  test("denies with a stale agent-board first on the PATH (no hook command: usage, exit 1)", async () => {
    const [hook] = (await builtInHooks())[0]!.hooks
    const bin = tempDir("cli-hook-stale")
    const stale = join(bin, "agent-board")
    writeFileSync(stale, "#!/bin/sh\necho 'usage: agent-board <command>'\nexit 1\n")
    chmodSync(stale, 0o755)
    expect(await runHook(hook!.command, `${bin}:/usr/bin:/bin`)).toEqual({ code: 2, stdout: "", stderr: "escalate with agent-board ask\n" })
  })
})

describe("the claude harness's Bash hook: board traffic only through agent-board", () => {
  const bashHook = async () => {
    const loaded = await Effect.runPromise(
      loadAgents({ env: { XDG_CONFIG_HOME: join(tempDir("cli-hook"), "cfg") } }).pipe(Effect.provide(platformLayer)),
    )
    const command = Result.getOrThrow(resolveAgent(loaded, "implementer")).command
    const settings = JSON.parse(command[command.indexOf("--settings") + 1]!) as {
      hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> }
    }
    return settings.hooks.PreToolUse.find((h) => h.matcher === "Bash")!.hooks[0]!.command
  }
  const bash = (command: string) =>
    JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, description: "x" } })
  const run = async (hook: string, command: string, path = "/usr/bin:/bin") => {
    const p = Bun.spawn(["/bin/sh", "-c", hook], {
      env: { PATH: path, HOME: tempDir("cli-hook") },
      stdin: new TextEncoder().encode(bash(command)),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stderr, code] = await Promise.all([new Response(p.stderr).text(), p.exited])
    return { code, stderr }
  }
  const reason = "talk to the board only with agent-board (ask, done, thread, ...), not vb or HTTP to the board\n"

  test("denies vb, however it is run, and curl/wget/fetch at the board", async () => {
    const hook = await bashHook()
    const checks: Array<Promise<void>> = []
    for (
      const c of [
        "vb tasks list",
        "bunx vb whoami",
        "npx vb post main hi",
        "bun x vb whoami",
        "cd /tmp && vb whoami",
        "echo hi\nvb post main x",
        "node_modules/.bin/vb whoami",
        "curl -s http://localhost:8788/api/board/tasks",
        "x=1; curl -H \"Authorization: Bearer $AGENT_BOARD_TOKEN\" http://127.0.0.1:8788/q",
        "wget -qO- \"$BOARD_URL/tasks\"",
        "bun -e \"await fetch(process.env.BOARD_URL + '/tasks')\"",
      ]
    ) checks.push(run(hook, c).then((r) => expect({ c, ...r }).toEqual({ c, code: 2, stderr: reason })))
    await Promise.all(checks)
  }, 30_000)

  test("allows normal Bash, agent-board itself, and searches that only mention vb or the board's path", async () => {
    const hook = await bashHook()
    const checks: Array<Promise<void>> = []
    for (
      const c of [
        "bun test",
        "agent-board thread 12548",
        "agent-board ask \"vb or curl?\"",
        "git fetch origin && git rebase origin/main",
        "grep -rn \"vb \" packages",
        "rg \"http://localhost:8788/api/board\" docs",
        "cat vb.md; echo vbx",
        "curl -s https://example.com",
      ]
    ) checks.push(run(hook, c).then((r) => expect({ c, ...r }).toEqual({ c, code: 0, stderr: "" })))
    await Promise.all(checks)
  }, 30_000)

  test("fails closed: with no grep on the PATH it denies", async () => {
    expect(await run(await bashHook(), "ls", "/nonexistent")).toMatchObject({ code: 2 })
  })
})

describe("up's standing orchestrator", () => {
  test("its PATH has this agent-board's directory first, as a runner session's does, then the agent env's PATH or the host's", () => {
    const base = { AGENT_BOARD_ROLE: "orchestrator", AGENT_BOARD_MACHINE: "m1" }
    const env = orchestratorEnv(base, { TYPESAFE_API_KEY: "k" }, "/runner/bin", "/usr/bin:/runner/bin:/Users/me/.local/bin")
    expect(env).toEqual({ ...base, TYPESAFE_API_KEY: "k", PATH: "/runner/bin:/usr/bin:/Users/me/.local/bin" })
    expect(env.PATH).toBe(sessionPath("/runner/bin", "/usr/bin:/runner/bin:/Users/me/.local/bin"))
    expect(orchestratorEnv(base, { PATH: "/agent/path" }, "/runner/bin", "/usr/bin").PATH).toBe("/runner/bin:/agent/path")
    expect(orchestratorEnv(base, {}, "/runner/bin", undefined).PATH).toBe("/runner/bin")
  })
})
