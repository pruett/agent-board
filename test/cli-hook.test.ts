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
import { awkPath, hookSettings } from "../packages/cli/scripts/bash-hook.ts"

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
  const bash = (command: string, description = "x") =>
    JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, description } })
  const run = async (hook: string, command: string, path = "/usr/bin:/bin", description = "x") => {
    const p = Bun.spawn(["/bin/sh", "-c", hook], {
      env: { PATH: path, HOME: tempDir("cli-hook") },
      stdin: new TextEncoder().encode(bash(command, description)),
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

  test("denies vb and curl however a command starts: NAME=value words, env/command/time/exec/nohup/sudo, sh -c, braces, a tab (#12574 finding 1)", async () => {
    const hook = await bashHook()
    const checks: Array<Promise<void>> = []
    for (
      const c of [
        "BOARD_URL=http://localhost:8788/api/board BOARD_TOKEN=$T vb threads list",
        "BOARD_TOKEN=$T curl -H \"authorization: Bearer $BOARD_TOKEN\" http://localhost:8788/api/board/threads",
        "env vb threads list",
        "env -i BOARD_TOKEN=$T vb whoami",
        "time vb whoami",
        "command curl -s http://localhost:8788/api/board/threads",
        "exec vb whoami",
        "nohup vb whoami",
        "sudo -u me vb whoami",
        "bash -c 'vb whoami'",
        "sh -c \"curl -s http://localhost:8788/api/board/threads\"",
        "bash -lc 'cd /tmp && BOARD_TOKEN=x vb whoami'",
        "{ vb whoami; }",
        "\tvb whoami",
        "ls 2>&1 | vb post main x",
        "echo \"$(vb whoami)\"",
        "echo `vb whoami`",
        "eval \"vb whoami\"",
        "\"vb\" whoami",
        "if true; then vb whoami; fi",
        "bash <<EOF\nvb whoami\nEOF",
        "pnpm dlx vb whoami",
      ]
    ) checks.push(run(hook, c).then((r) => expect({ c, ...r }).toEqual({ c, code: 2, stderr: reason })))
    await Promise.all(checks)
  }, 30_000)

  test("allows quoted text, heredoc bodies, search patterns and descriptions that mention vb or the board (#12574 finding 4)", async () => {
    const hook = await bashHook()
    const checks: Array<Promise<void>> = []
    for (
      const c of [
        "git commit -m \"Bash hook: denies fetch( with /api/board\"",
        "git commit -m 'docs (vb is Vercel Board)'",
        "git commit -F - <<'EOF'\nBash hook\n\ncurl -s http://localhost:8788/api/board/threads\nvb whoami\nEOF",
        "git commit -m \"$(cat <<'EOF'\nIt's the hook: curl … /api/board (vb)\nEOF\n)\"",
        "rg 'fetch(' packages/api/board.ts",
        "grep -n 'BOARD_TOKEN=$T vb' test/cli-hook.test.ts",
        "echo 'bash -c vb'",
      ]
    ) checks.push(run(hook, c).then((r) => expect({ c, ...r }).toEqual({ c, code: 0, stderr: "" })))
    // The description is not the command: only tool_input.command is read.
    checks.push(run(hook, "ls", "/usr/bin:/bin", "List files (vb notes, curl /api/board)").then((r) => expect(r).toEqual({ code: 0, stderr: "" })))
    await Promise.all(checks)
  }, 30_000)

  test("config.defaults.toml carries packages/cli/hooks/bash-board.awk as it is (bun packages/cli/scripts/bash-hook.ts writes it)", async () => {
    const loaded = await Effect.runPromise(
      loadAgents({ env: { XDG_CONFIG_HOME: join(tempDir("cli-hook"), "cfg") } }).pipe(Effect.provide(platformLayer)),
    )
    const command = Result.getOrThrow(resolveAgent(loaded, "implementer")).command
    expect(command[command.indexOf("--settings") + 1]).toBe(hookSettings(await Bun.file(awkPath).text()))
  })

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

  test("fails closed: with no awk on the PATH it denies; so does input with no tool_input.command", async () => {
    const hook = await bashHook()
    expect(await run(hook, "ls", "/nonexistent")).toEqual({ code: 2, stderr: expect.stringContaining(reason) })
    const p = Bun.spawn(["/bin/sh", "-c", hook], {
      env: { PATH: "/usr/bin:/bin" },
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Bash", tool_input: {} })),
      stderr: "pipe",
    })
    expect(await p.exited).toBe(2)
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
