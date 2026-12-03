/** The headless host against real processes. No test prints an env value. */
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs"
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
  new SessionSpec({ name, role: "implementer", cwd, command: ["sh", "-c", script, "agent"], prompt: "do the task", env })

const start = (s: SessionSpec) =>
  run(Host.use((h) => h.start(s))).then((handle) => {
    started.push(handle)
    return handle
  })

const logPathOf = (handle: SessionHandle) => handle.where.replace(/^process \d+, log /, "")
const logOf = (handle: SessionHandle) => readFileSync(logPathOf(handle), "utf8")
const exitFileOf = (handle: SessionHandle) => logPathOf(handle).replace(/\.log$/, ".exit")
const exited = (handle: SessionHandle) => run(pollUntil(Host.use((h) => h.status(handle)), (s) => s._tag === "Exited"))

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
    expect(handle.where).toMatch(new RegExp(`^process ${handle.id}, log ${logDir}/suppco-412-implementer-[0-9a-f]{8}\\.log$`))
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
    // An ended grandchild may linger a moment as a zombie until init reaps it.
    expect(await run(pollUntil(Effect.sync(() => alive(grandchild)), (a) => !a, "1 second"))).toBe(false)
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
    expect(existsSync(exitFileOf(handle))).toBe(true)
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

  test("names that clean up to the same stem get their own files: an old exit code stays", async () => {
    const old = await start(spec("task/a", "exit 3"))
    expect(await exited(old)).toEqual({ _tag: "Exited", code: 3 })
    const next = await start(spec("task?a", "echo second-ready; sleep 30"))
    await run(pollUntil(Effect.sync(() => logOf(next)), (log) => log.includes("second-ready")))
    expect(logPathOf(next)).not.toBe(logPathOf(old))
    expect(logOf(old)).not.toContain("second-ready")
    expect(await run(Host.use((h) => h.status(old)))).toEqual({ _tag: "Exited", code: 3 })
    await run(Host.use((h) => h.stop(next)))
  })

  test("names that clean up to the same stem get their own files: a live session stays running", async () => {
    const running = await start(spec("task/b", "echo first-ready; sleep 30"))
    await run(pollUntil(Effect.sync(() => logOf(running)), (log) => log.includes("first-ready")))
    const done = await start(spec("task?b", "exit 3"))
    expect(await exited(done)).toEqual({ _tag: "Exited", code: 3 })
    expect(await run(Host.use((h) => h.status(running)))).toEqual({ _tag: "Running" })
    await run(Host.use((h) => h.stop(running)))
  })

  test("the exit code is kept when the session's PATH has sh but no mv", async () => {
    const bin = join(tempDir("ab-headless-bin"), "bin")
    mkdirSync(bin)
    symlinkSync("/bin/sh", join(bin, "sh"))
    const handle = await start(new SessionSpec({ ...spec("restricted-path", "exit 3"), env: { PATH: bin } }))
    expect(await exited(handle)).toEqual({ _tag: "Exited", code: 3 })
    expect(existsSync(`${exitFileOf(handle)}.tmp`)).toBe(false)
  })

  test("an exited command's orphaned grandchild is stopped with only the handle", async () => {
    const handle = await start(spec("orphan", "sleep 30 & echo grandchild=$!; exit 3"))
    expect(await exited(handle)).toEqual({ _tag: "Exited", code: 3 })
    const grandchild = Number(/grandchild=(\d+)/.exec(logOf(handle))?.[1])
    expect(alive(grandchild)).toBe(true)
    await run(Host.use((h) => h.stop(new SessionHandle({ host: handle.host, id: handle.id, where: handle.where }))))
    await run(pollUntil(Effect.sync(() => alive(grandchild)), (a) => !a, "2 seconds"))
    expect(await run(Host.use((h) => h.status(handle)))).toEqual({ _tag: "Exited", code: 3 })
  })
})
