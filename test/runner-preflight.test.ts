/**
 * Preflight: a session whose `agent-board` is missing or cannot read its config never starts, and
 * its task fails on the board with the real error. Also the session's PATH (the runner's own
 * agent-board first) and the config schema version check.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Fiber, Layer, Result } from "effect"
import { TestClock } from "effect/testing"
import { preflight, run, SessionSpec, sessionPath } from "@agent-board/runner"
import { captureLogs, FakeBoard, FakeHost, layers, makeTask } from "./support/runner/fakes.ts"
import { MAIN, tempDir, until } from "./support/cli-board.ts"
import { BUN, type TaskJson, World } from "./support/cli-world.ts"
import { sessionBinDir } from "../packages/cli/src/sessionBin.ts"

const dir = realpathSync(tempDir("ab-preflight"))
const spec = (env: Record<string, string>) =>
  new SessionSpec({ name: "p-1-implementer", cwd: dir, command: ["claude"], prompt: "x", env, role: "implementer" })

/** A fake `agent-board` in its own directory: an sh script with this body. */
const fakeBin = (name: string, body: string) => {
  const bin = join(dir, name)
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, "agent-board"), `#!/bin/sh\n${body}\n`)
  chmodSync(join(bin, "agent-board"), 0o755)
  return bin
}

const check = (env: Record<string, string>, timeout = "20 seconds" as const) =>
  Effect.runPromise(Effect.result(preflight(spec(env), { baseEnv: {}, timeout })))

describe("preflight: agent-board context show in the session's environment", () => {
  test("passes when the session's agent-board works", async () => {
    const bin = fakeBin("ok", `[ "$1 $2" = "context show" ] && [ "$AGENT_BOARD_ROLE" = implementer ] && [ "$PWD" = "${dir}" ]`)
    expect(Result.isSuccess(await check({ PATH: `${bin}:/usr/bin:/bin`, AGENT_BOARD_ROLE: "implementer" }))).toBe(true)
  })

  test("fails when agent-board is not on the session's PATH, naming the PATH", async () => {
    const r = await check({ PATH: "/nowhere:/usr/bin:/bin" })
    expect(Result.isFailure(r) && r.failure.reason).toBe(
      "agent-board is not on the session's PATH (/nowhere:/usr/bin:/bin); the agent could not reach the board",
    )
  })

  test("fails with the command's own stderr when it exits non-zero", async () => {
    const bin = fakeBin("stale", `echo 'agent-board: settings file /x/config.toml: Missing key at ["machine"]' >&2; exit 1`)
    const r = await check({ PATH: `${bin}:/usr/bin:/bin` })
    expect(Result.isFailure(r) && r.failure.reason).toBe(
      `agent-board context show failed in the session's environment (exit 1): agent-board: settings file /x/config.toml: Missing key at ["machine"]`,
    )
  })

  test("fails when it does not finish in time", async () => {
    const bin = fakeBin("slow", "sleep 30")
    const t0 = Date.now()
    const r = await Effect.runPromise(Effect.result(preflight(spec({ PATH: `${bin}:/usr/bin:/bin` }), { baseEnv: {}, timeout: "300 millis" })))
    expect(Date.now() - t0).toBeLessThan(5_000)
    expect(Result.isFailure(r) && r.failure.reason).toMatch(/^agent-board context show did not finish within 0 seconds \(SIGKILL\)/)
  })
})

describe("preflight in the runner", () => {
  test("a session with a broken PATH never starts; its task fails on the board with the real error", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("412", "implementer", "suppco", "Add retry."))
    const logs = captureLogs()
    await Effect.gen(function*() {
      const runner = yield* Effect.forkChild(run)
      yield* TestClock.adjust("10 millis")
      yield* TestClock.adjust("30 seconds").pipe(Effect.ensuring(Fiber.interrupt(runner)))
    }).pipe(
      Effect.provide(Layer.mergeAll(
        layers(board, host, { binDir: "/nowhere/ab-bin", hostEnv: { PATH: "/usr/bin:/bin" } }, {
          host: (h) => ({ ...h, start: (s) => preflight(s, { baseEnv: {} }).pipe(Effect.andThen(h.start(s))) }),
        }),
        logs.layer,
        TestClock.layer(),
      )),
      Effect.runPromise,
    )
    expect(host.starts).toEqual([])
    expect(board.calls.fail).toEqual([{
      task: "412",
      reason: "could not start a session: agent-board is not on the session's PATH (/nowhere/ab-bin:/usr/bin:/bin); the agent could not reach the board",
    }])
  })

  test("the session's PATH puts the runner's agent-board directory first, once", () => {
    expect(sessionPath("/ab/bin", "/usr/bin:/ab/bin:/bin")).toBe("/ab/bin:/usr/bin:/bin")
    expect(sessionPath("/ab/bin", undefined)).toBe("/ab/bin")
  })

  test("from source, the runner's agent-board is a shim that runs this checkout's main.ts without .env", async () => {
    const state = join(dir, "state")
    const bin = sessionBinDir({ XDG_STATE_HOME: state })
    expect(bin.startsWith(join(state, "agent-board", "bin"))).toBe(true)
    expect(readFileSync(join(bin, "agent-board"), "utf8")).toBe(`#!/bin/sh\nexec '${BUN}' '--no-env-file' '${MAIN}' "$@"\n`)
    expect(sessionBinDir({ XDG_STATE_HOME: state })).toBe(bin)
    const proc = Bun.spawnSync([join(bin, "agent-board"), "--version"], { env: { PATH: "/usr/bin:/bin" } })
    expect(proc.exitCode).toBe(0)
  })
})

describe("config schema version", () => {
  test("every command fails with a clear message when the config file is newer than agent-board", async () => {
    const cfg = join(dir, "newer")
    mkdirSync(join(cfg, "agent-board"), { recursive: true })
    const path = join(cfg, "agent-board", "config.toml")
    writeFileSync(path, `configVersion = 99\nurl = "http://127.0.0.1:1/api/board"\nroles = { implementer = 3 }\n`, { mode: 0o600 })
    const message = `agent-board: agent-board is older than ${path} (schema 99 > 1): rebuild agent-board (bun run build:cli)`
    for (const args of [["context", "show"], ["inbox"], ["config", "show"]]) {
      const proc = Bun.spawnSync([BUN, "--no-env-file", MAIN, ...args], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, XDG_CONFIG_HOME: cfg, AGENT_BOARD_ROLE: "implementer", AGENT_BOARD_MACHINE: "m1" },
      })
      expect(proc.exitCode).not.toBe(0)
      expect(proc.stderr.toString().trim()).toBe(message)
    }
  })
})

describe("preflight end to end", () => {
  const w = new World("preflight", { projects: ["pv"] })
  beforeAll(async () => {
    await w.setup()
    // The implementer's sessions read a config file newer than this agent-board.
    const cfg = join(w.dir, "cfg", "agent-board", "config.toml")
    const stale = join(w.dir, "stale")
    mkdirSync(join(stale, "agent-board"), { recursive: true })
    writeFileSync(join(stale, "agent-board", "config.toml"), `configVersion = 99\n${readFileSync(cfg, "utf8")}`, { mode: 0o600 })
    writeFileSync(cfg, `${readFileSync(cfg, "utf8")}\n[roles.implementer.env]\nXDG_CONFIG_HOME = "${stale}"\n`)
  })
  afterAll(() => w.close())

  test("a session whose agent-board cannot read its config never starts; the task fails with the real error within a minute", async () => {
    const id = await w.request("add retry [hang] [projects:pv]")
    const r = w.startRunner()
    let impl: TaskJson | undefined
    const t0 = Date.now()
    try {
      await until(async () => {
        impl = (await w.flat("pv")).find((t) => t.for === "implementer" && t.state === "failed")
        return impl !== undefined
      }, 60_000, "the implementer's task to fail")
    } finally {
      await w.stopRunner(r)
    }
    expect(Date.now() - t0).toBeLessThan(60_000)
    expect(w.starts(impl!.id)).toEqual([])
    const text = (await w.thread(impl!.id)).messages.map((m) => m.text).join("\n")
    expect(text).toContain(
      `could not start a session: agent-board context show failed in the session's environment (exit 1): ` +
        `agent-board: agent-board is older than ${join(w.dir, "stale", "agent-board", "config.toml")} (schema 99 > 1): ` +
        `rebuild agent-board (bun run build:cli)`,
    )
    // The lead and orchestrator sessions (default config) passed the same check and ran.
    expect(w.starts().some((e) => e.role === "lead")).toBe(true)
    void id
  }, 120_000)
})
