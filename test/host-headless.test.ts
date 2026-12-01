/** The headless host against real processes. No test prints an env value. */
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { Host, HostError, SessionHandle, SessionSpec } from "@agent-board/runner"
import { layer, unknownExitCode } from "@agent-board/host-headless"
import { alive, groupAlive, pollUntil, tempDir } from "./support/hosts/util.ts"

const logDir = tempDir("ab-headless-logs")
const cwd = tempDir("ab-headless-cwd")
const started: Array<SessionHandle> = []

const run = <A, E>(effect: Effect.Effect<A, E, Host>, config: Parameters<typeof layer>[0] = { logDir, printFlag: "--prompt", stopGrace: "2 seconds" }) =>
  Effect.runPromise(effect.pipe(Effect.provide(layer(config))))

const spec = (name: string, script: string, env: Record<string, string> = {}) =>
  new SessionSpec({ name, cwd, command: ["sh", "-c", script, "agent"], prompt: "do the task", env })

const start = (s: SessionSpec) =>
  run(Host.use((h) => h.start(s))).then((handle) => {
    started.push(handle)
    return handle
  })

const logOf = (handle: SessionHandle) => readFileSync(handle.where.replace(/^process \d+, log /, ""), "utf8")

afterAll(async () => {
  // Whatever a failed test left running.
  for (const handle of started) await run(Host.use((h) => h.stop(handle))).catch(() => undefined)
})

describe("headless host", () => {
  test("runs the command with the env and the prompt, then stop ends the group and its grandchild", async () => {
    const handle = await start(spec(
      "suppco-412/implementer",
      `echo "task=$BOARD_TASK"; echo "flag=$1 prompt=$2"; sleep 30 & echo "grandchild=$!"; wait`,
      { BOARD_TASK: "task-412" },
    ))
    expect(handle.host).toBe("headless")
    expect(handle.where).toBe(`process ${handle.id}, log ${join(logDir, "suppco-412-implementer.log")}`)
    expect(await run(Host.use((h) => h.status(handle)))).toEqual({ _tag: "Running" })

    await run(pollUntil(Effect.sync(() => logOf(handle)), (log) => log.includes("grandchild=")))
    const log = logOf(handle)
    expect(log).toContain("task=task-412")
    expect(log).toContain("flag=--prompt prompt=do the task")
    const grandchild = Number(/grandchild=(\d+)/.exec(log)?.[1])
    expect(alive(grandchild)).toBe(true)

    const t0 = Date.now()
    await run(Host.use((h) => h.stop(handle)))
    expect(Date.now() - t0).toBeLessThan(2_000)
    expect(groupAlive(Number(handle.id))).toBe(false)
    expect(alive(grandchild)).toBe(false)
    const after = await run(Host.use((h) => h.status(handle)))
    expect(after._tag).toBe("Exited")
  })

  test("a group that ignores SIGTERM is killed after the grace period", async () => {
    const handle = await start(spec("stubborn", `trap '' TERM; sleep 30 & echo "grandchild=$!"; wait`))
    await run(pollUntil(Effect.sync(() => logOf(handle)), (log) => log.includes("grandchild=")))
    const grandchild = Number(/grandchild=(\d+)/.exec(logOf(handle))?.[1])
    const t0 = Date.now()
    await run(Host.use((h) => h.stop(handle)), { logDir, stopGrace: "500 millis" })
    const took = Date.now() - t0
    expect(took).toBeGreaterThanOrEqual(450)
    expect(took).toBeLessThan(2_000)
    await run(pollUntil(Effect.sync(() => alive(grandchild)), (a) => !a, "2 seconds"))
    expect(await run(Host.use((h) => h.status(handle)))).toEqual({ _tag: "Exited", code: 137 })
  })

  test("an exit code is reported, also by a fresh layer given only the handle", async () => {
    const handle = await start(spec("exits-3", "exit 3"))
    const status = await run(pollUntil(Host.use((h) => h.status(handle)), (s) => s._tag === "Exited"))
    expect(status).toEqual({ _tag: "Exited", code: 3 })

    const copy = new SessionHandle({ host: handle.host, id: handle.id, where: handle.where })
    const other = tempDir("ab-headless-other")
    expect(await run(Host.use((h) => h.status(copy)), { logDir: other })).toEqual({ _tag: "Exited", code: 3 })
    expect(existsSync(join(logDir, "exits-3.exit"))).toBe(true)
  })

  test("a gone process with no exit file reports the unknown code", async () => {
    const handle = new SessionHandle({ host: "headless", id: "999999", where: `process 999999, log ${join(logDir, "never.log")}` })
    expect(await run(Host.use((h) => h.status(handle)))).toEqual({ _tag: "Exited", code: unknownExitCode })
  })

  test("a missing working directory fails with a HostError naming the path", async () => {
    const missing = join(cwd, "does-not-exist")
    const error = await run(Host.use((h) => h.start(new SessionSpec({ ...spec("nowhere", "true"), cwd: missing }))).pipe(Effect.flip))
    expect(error).toBeInstanceOf(HostError)
    expect(error.operation).toBe("start")
    expect(error.reason).toContain(missing)
  })

  test("stop twice succeeds, and show succeeds", async () => {
    const handle = await start(spec("twice", "sleep 30"))
    await run(Host.use((h) => h.show(handle)))
    await run(Host.use((h) => h.stop(handle)))
    await run(Host.use((h) => h.stop(handle)))
    await run(Host.use((h) => h.show(handle)))
  })
})
