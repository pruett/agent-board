/**
 * Where a session runs: headless with real processes; Herdr and Rex with fake commands.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { Effect, Layer } from "effect"
import { Host, HostError, SessionHandle, SessionSpec } from "@agent-board/runner"
import * as Headless from "@agent-board/host-headless"
import { alive, groupAlive, pollUntil, tempDir } from "./support/hosts/util.ts"
import * as Herdr from "@agent-board/host-herdr"
import { fakeHerdr, notFound, ok } from "./support/hosts/fakeHerdr.ts"
import * as Rex from "@agent-board/host-rex"
import { changedReports, items, nothingSent, render, snapshot, statusReports, worst } from "@agent-board/host-rex/map"

/** The headless host against real processes. No test prints an env value. */
describe("host-headless", () => {
  const { layer, unknownExitCode } = Headless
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
})

/**
 * The Herdr host with `HerdrCommands` replaced by a fake, plus one real run when this test is
 * itself inside a Herdr terminal. No test prints an env value.
 */
describe("host-herdr", () => {
  const { herdrName, layer, layerNoDeps, unknownExitCode } = Herdr
  type CommandResult = Herdr.CommandResult
  const spec = new SessionSpec({
    name: "suppco-412-implementer",
    role: "implementer",
    cwd: "/work/suppco",
    command: ["claude", "--model", "opus"],
    prompt: "Implement task 412",
    env: { BOARD_TASK: "412", BOARD_ROLE: "implementer" },
  })
  const handle = new SessionHandle({ host: "herdr", id: "t7", where: `Herdr tab "suppco-412-implementer" (t7)` })

  const withFake = <A, E>(answer: (argv: ReadonlyArray<string>) => CommandResult, effect: Effect.Effect<A, E, Host>) => {
    const fake = fakeHerdr(answer)
    const run = Effect.runPromise(effect.pipe(Effect.provide(layerNoDeps({ settleSeconds: 0 }).pipe(Layer.provide(fake.layer)))))
    return { calls: fake.calls, run }
  }

  describe("herdr names", () => {
    test("valid names pass through; others become valid and stable", async () => {
      const name = (text: string) => Effect.runPromise(herdrName(text))
      expect(await name("suppco-412-implementer")).toBe("suppco-412-implementer")
      const long = "Suppco Project/412: implement the very long task name here!!"
      expect(long.length).toBeGreaterThanOrEqual(60)
      const named = await name(long)
      expect(named).toMatch(/^[a-z0-9_-]{1,32}$/)
      expect(await name(long)).toBe(named)
      expect(await name(long + "x")).not.toBe(named)
      expect(await name("!!!")).toMatch(/^[a-z0-9_-]{1,32}$/)
      // The suffix is the first 16 hex digits of SHA-256("ABC"), as before: existing terminals keep their names.
      expect(await name("ABC")).toBe("abc-b5d4045c3f466fa9")
    })
  })

  describe("herdr host, fake hc", () => {
    test("start runs hc run with flags, name, env prefix, command and the prompt last", async () => {
      const { calls, run } = withFake(() => ok({ address: "t7", name: "suppco-412-implementer", state: "live" }), Host.use((h) => h.start(spec)))
      expect(await run).toEqual(handle)
      expect(calls).toEqual([[
        "hc", "run", "--bg", "--json", "--outlive-parent", "--no-notify", "--label", "agent-board.role=implementer",
        "--name", "suppco-412-implementer", "--cwd", "/work/suppco", "--",
        "env", "BOARD_TASK=412", "BOARD_ROLE=implementer", "claude", "--model", "opus", "Implement task 412",
      ]])
    })

    const inSpace = (labels: unknown) => (argv: ReadonlyArray<string>) =>
      argv[1] === "get" ? ok({ address: "t1", state: "live", labels }) : ok({ address: "t7" })
    const withTerminal = <A, E>(answer: (argv: ReadonlyArray<string>) => CommandResult, effect: Effect.Effect<A, E, Host>) => {
      const fake = fakeHerdr(answer)
      const run = Effect.runPromise(effect.pipe(Effect.provide(layerNoDeps({ terminal: "t1", settleSeconds: 0 }).pipe(Layer.provide(fake.layer)))))
      return { calls: fake.calls, run }
    }

    test("when the runner's terminal is in a Herdr space, each session opens as its own tab there", async () => {
      const { calls, run } = withTerminal(inSpace({ "herdr.space": "sp1", where: "x / 2" }), Host.use((h) => h.start(spec)))
      await run
      expect(calls[0]).toEqual(["hc", "get", "t1", "--json"])
      expect(calls[1]!.slice(0, 9)).toEqual([
        "hc", "run", "--bg", "--json", "--outlive-parent", "--no-notify", "--no-parent", "--label", "herdr.space=sp1",
      ])
    })

    /** A fake hc that keeps which named terminals are live. */
    const standingHc = (live: Set<string>) => (argv: ReadonlyArray<string>) => {
      if (argv[0] === "herdr-app") return ok({})
      if (argv[1] === "get" && argv[2] === "t1") return ok({ address: "t1", state: "live", labels: { "herdr.space": "sp1" } })
      if (argv[1] === "get") return live.has(argv[2]!) ? ok({ address: "t2", state: "live" }) : notFound(argv[2]!)
      if (argv[1] === "run") {
        live.add(argv[argv.indexOf("--name") + 1]!)
        return ok({ address: "t2" })
      }
      return ok({})
    }
    const lead = new SessionSpec({
      ...spec,
      name: "suppco-15-lead",
      role: "lead",
      project: "suppco",
      prompt: "Manual, role, task 15",
      followUp: "Task 15 alone",
      env: { AGENT_BOARD_ROLE: "lead", AGENT_BOARD_PROJECT: "suppco", AGENT_BOARD_TASK: "15" },
    })

    test("a lead is its project's standing session: the first pane of the project's space, with no task in its env", async () => {
      const { calls, run } = withTerminal(standingHc(new Set()), Host.use((h) => h.start(lead)))
      const started = await run
      expect(started.id).toBe("ab-lead-suppco")
      const runs = calls.filter((c) => c[0] === "hc" && c[1] === "run")
      expect(runs).toHaveLength(1)
      expect(runs[0]).toEqual(expect.arrayContaining(["--no-parent", "--keep", "--label", "herdr.space=ab-suppco", "--name", "ab-lead-suppco"]))
      expect(runs[0]).not.toContain("AGENT_BOARD_TASK=15")
      expect(runs[0]!.at(-1)).toBe("Manual, role, task 15")
      expect(calls).toContainEqual(["herdr-app", "do", "space.rename", "--id", "ab-suppco", "--name", "suppco"])
    })

    test("a later task for a running standing session is sent into it, the task alone", async () => {
      const { calls, run } = withTerminal(standingHc(new Set(["ab-lead-suppco"])), Host.use((h) => h.start(lead)))
      const started = await run
      expect(started.id).toBe("ab-lead-suppco")
      expect(calls.filter((c) => c[1] === "run")).toHaveLength(0)
      expect(calls).toContainEqual(["hc", "send", "ab-lead-suppco", "Task 15 alone"])
    })

    test("two tasks for one lead claimed together open it once", async () => {
      const { calls, run } = withTerminal(
        standingHc(new Set()),
        Effect.forEach([lead, lead], (s) => Host.use((h) => h.start(s)), { concurrency: 2 }),
      )
      await run
      expect(calls.filter((c) => c[1] === "run")).toHaveLength(1)
      expect(calls.filter((c) => c[1] === "send")).toHaveLength(1)
    })

    test("the orchestrator is standing in its own HQ space; stop leaves a standing session running", async () => {
      const orchestrator = new SessionSpec({ ...spec, name: "orchestrator-3-orchestrator", role: "orchestrator" })
      const { calls, run } = withTerminal(
        standingHc(new Set()),
        Host.use((h) => h.start(orchestrator).pipe(Effect.tap((handle) => h.stop(handle)))),
      )
      const started = await run
      expect(started.id).toBe("ab-orchestrator")
      expect(calls.find((c) => c[1] === "run")).toEqual(expect.arrayContaining(["--label", "herdr.space=ab-hq", "--name", "ab-orchestrator"]))
      expect(calls).toContainEqual(["herdr-app", "do", "space.rename", "--id", "ab-hq", "--name", "🧭 agent-board"])
      expect(calls.filter((c) => c[1] === "kill")).toHaveLength(0)
    })

    test("a contributor nests under its project's running lead; with no lead, it opens a tab in the project's space", async () => {
      const worker = new SessionSpec({ ...spec, project: "suppco" })
      const nested = withTerminal(standingHc(new Set(["ab-lead-suppco"])), Host.use((h) => h.start(worker)))
      expect((await nested.run).where).toContain("under the suppco lead")
      expect(nested.calls.find((c) => c[1] === "run")).toEqual(expect.arrayContaining(["--parent", "ab-lead-suppco"]))
      const alone = withTerminal(standingHc(new Set()), Host.use((h) => h.start(worker)))
      await alone.run
      expect(alone.calls.find((c) => c[1] === "run")).toEqual(expect.arrayContaining(["--no-parent", "--label", "herdr.space=ab-suppco"]))
    })

    test("a runner's terminal without a space, or one hc cannot find, leaves the session in the runner's tab", async () => {
      for (const answer of [inSpace(null), (argv: ReadonlyArray<string>) => (argv[1] === "get" ? notFound("t1") : ok({ address: "t7" }))]) {
        const { calls, run } = withTerminal(answer, Host.use((h) => h.start(spec)))
        await run
        expect(calls[1]).not.toContain("--no-parent")
      }
    })

    test("a 60-character name becomes a valid Herdr name; the original stays in where", async () => {
      const name = "x".repeat(20) + "-Implementer-For-A-Very-Long-Project-Nam"
      expect(name.length).toBe(60)
      const { calls, run } = withFake(() => ok({ address: "t9" }), Host.use((h) => h.start(new SessionSpec({ ...spec, name }))))
      const started = await run
      const sent = calls[0]![calls[0]!.indexOf("--name") + 1]!
      expect(sent).toMatch(/^[a-z0-9_-]{1,32}$/)
      expect(started.where).toBe(`Herdr tab "${name}" (t9)`)
    })

    test("two different 60-character names do not collide", async () => {
      const first = "x".repeat(50) + "0000007yzx"
      const second = "x".repeat(50) + "000000e6ad"
      const { calls, run } = withFake(
        () => ok({ address: "t9" }),
        Effect.forEach([first, second], (name) => Host.use((h) => h.start(new SessionSpec({ ...spec, name })))),
      )
      await run
      const nameOf = (c: ReadonlyArray<string>) => c[c.indexOf("--name") + 1]
      expect(nameOf(calls[0]!)).toMatch(/^[a-z0-9_-]{1,32}$/)
      expect(nameOf(calls[0]!)).not.toBe(nameOf(calls[1]!))
    })

    for (const shape of ["stderr", "json-error", "first-message"] as const) {
      test(`env values are redacted from the ${shape} HostError`, async () => {
        const token = "synthetic-check-token-123"
        const { run } = withFake(
          (argv) => {
            const assignment = argv.find((arg) => arg.startsWith("BOARD_TOKEN="))!
            if (shape === "stderr") return { exitCode: 1, stdout: "", stderr: `cannot execute ${assignment}` }
            if (shape === "json-error") {
              return { exitCode: 1, stdout: JSON.stringify({ error: { kind: "run_failed", message: `cannot execute ${assignment}` } }), stderr: "" }
            }
            return ok({ address: "t7", first_message: { sent: false, reason: `cannot send ${assignment}` } })
          },
          Host.use((h) => h.start(new SessionSpec({ ...spec, env: { ...spec.env, BOARD_TOKEN: token } }))).pipe(Effect.flip),
        )
        const error = await run
        expect(error).toBeInstanceOf(HostError)
        expect(error.reason).not.toContain(token)
        expect(error.reason).toContain("[redacted]")
      })
    }

    test("first message not sent becomes a HostError", async () => {
      const { run } = withFake(
        () => ok({ address: "t7", first_message: { sent: false, reason: "not ready" } }),
        Host.use((h) => h.start(spec)).pipe(Effect.flip),
      )
      const error = await run
      expect(error).toBeInstanceOf(HostError)
      expect(error.reason).toContain("first message not sent")
    })

    test("a failing hc run is a HostError that does not repeat the argv", async () => {
      const { run } = withFake(
        () => ({ exitCode: 2, stdout: JSON.stringify({ error: { kind: "name_taken", message: "name in use" } }), stderr: "" }),
        Host.use((h) => h.start(spec)).pipe(Effect.flip),
      )
      const error = await run
      expect(error.reason).toContain("name in use")
      expect(error.reason).not.toContain("BOARD_TASK")
    })

    test("status maps live, finished with a code, killed by a signal, and missing", async () => {
      const answers: Record<string, CommandResult> = {
        t1: ok({ address: "t1", state: "live", exit_code: null, signal: null }),
        t2: ok({ address: "t2", state: "finished", exit_code: 4, signal: null, reason: "exited" }),
        t3: ok({ address: "t3", state: "finished", exit_code: null, signal: 1, reason: "killed" }),
        t4: notFound("t4"),
      }
      const { calls, run } = withFake(
        (argv) => answers[argv[2]!]!,
        Effect.forEach(["t1", "t2", "t3", "t4"], (id) => Host.use((h) => h.status(new SessionHandle({ ...handle, id })))),
      )
      expect(await run).toEqual([
        { _tag: "Running" },
        { _tag: "Exited", code: 4 },
        { _tag: "Exited", code: 129 },
        { _tag: "Exited", code: unknownExitCode },
      ])
      expect(calls[0]).toEqual(["hc", "get", "t1", "--json"])
    })

    test("stop runs hc kill, and a missing terminal is already stopped", async () => {
      const { calls, run } = withFake(
        (argv) => (argv[2] === "t7" ? ok({ address: "t7", state: "finished" }) : notFound(argv[2]!)),
        Effect.all([Host.use((h) => h.stop(handle)), Host.use((h) => h.stop(new SessionHandle({ ...handle, id: "t8" })))]),
      )
      await run
      expect(calls).toEqual([["hc", "kill", "t7", "--json"], ["hc", "kill", "t8", "--json"]])
    })

    test("show focuses the terminal with herdr-app", async () => {
      const { calls, run } = withFake(() => ok({ ok: true }), Host.use((h) => h.show(handle)))
      await run
      expect(calls).toEqual([["herdr-app", "do", "agent.focus", "--terminal", "t7"]])
    })

    test("show succeeds without doing anything when the app is not running", async () => {
      const { calls, run } = withFake(() => ({ exitCode: 1, stdout: "", stderr: "no window" }), Host.use((h) => h.show(handle)))
      await run
      expect(calls).toEqual([["herdr-app", "do", "agent.focus", "--terminal", "t7"], ["herdr-app", "status"]])
    })

    test("show fails when the app runs but cannot focus", async () => {
      const { run } = withFake(
        (argv) => (argv[1] === "status" ? ok({}) : { exitCode: 1, stdout: JSON.stringify({ error: "no such terminal" }), stderr: "" }),
        Host.use((h) => h.show(handle)).pipe(Effect.flip),
      )
      expect((await run).operation).toBe("show")
    })
  })

  const realHc = Boolean(process.env.HC_TERMINAL_ID) && Bun.which("hc") !== null

  describe.skipIf(!realHc)("herdr host, real hc", () => {
    const started: Array<SessionHandle> = []
    const run = <A, E>(effect: Effect.Effect<A, E, Host>) => Effect.runPromise(effect.pipe(Effect.provide(layer({ settleSeconds: 0 }))))

    afterAll(async () => {
      for (const h of started) {
        await run(Host.use((host) => host.stop(h))).catch(() => undefined)
        Bun.spawnSync(["hc", "rm", h.id, "--json"], { stdout: "ignore", stderr: "ignore" })
      }
    })

    test("starts a terminal, sees it running, stops it, sees it gone", async () => {
      const name = `ab-hosts-test-${process.pid}`
      const h = await run(Host.use((host) => host.start(new SessionSpec({
        name,
        role: "implementer",
        cwd: process.cwd(),
        command: ["sh", "-c", "sleep 20"],
        prompt: "unused",
        env: { AB_HOSTS_TEST: "1" },
      }))))
      started.push(h)
      expect(h.host).toBe("herdr")
      expect(await run(Host.use((host) => host.status(h)))).toEqual({ _tag: "Running" })
      await run(Host.use((host) => host.stop(h)))
      const after = await run(pollUntil(Host.use((host) => host.status(h)), (s) => s._tag === "Exited"))
      expect(after._tag).toBe("Exited")
    }, 15_000)
  })

  describe("herdr host, Claude's folder trust", () => {
    test("a new session showing the trust question gets 'Yes, I trust this folder' chosen", async () => {
      const fake = fakeHerdr((argv) => {
        if (argv[1] === "read") return { exitCode: 0, stdout: " Is this a project you trust?\n ❯ No, exit\n   Yes, I trust this folder\n", stderr: "" }
        return ok({ address: "t7", state: "live" })
      })
      await Effect.runPromise(Host.use((h) => h.start(spec)).pipe(Effect.provide(layerNoDeps({ settleSeconds: 1 }).pipe(Layer.provide(fake.layer)))))
      expect(fake.calls).toContainEqual(["hc", "keys", "t7", "down", "enter"])
    })
  })

  describe("herdr host, projects", () => {
    test("projects are the standing leads' agent-board.project labels; closing one kills its lead and closes its space", async () => {
      const fake = fakeHerdr((argv) => {
        if (argv[1] === "ls") return ok({ terminals: [{ name: "ab-lead-suppco" }, { name: "ab-orchestrator" }, { name: "suppco-9-implementer" }] })
        if (argv[1] === "get") return ok({ address: "t2", state: "live", labels: { "agent-board.project": "suppco", "agent-board.role": "lead" } })
        return ok({})
      })
      const found = await Effect.runPromise(
        Host.use((h) => h.projects().pipe(Effect.tap(() => h.closeProject("suppco")))).pipe(
          Effect.provide(layerNoDeps({ settleSeconds: 0 }).pipe(Layer.provide(fake.layer))),
        ),
      )
      expect(found).toEqual(["suppco"])
      expect(fake.calls).toContainEqual(["hc", "kill", "ab-lead-suppco", "--json"])
      expect(fake.calls).toContainEqual(["herdr-app", "do", "space.close", "--id", "ab-suppco", "--confirmed", "true"])
    })
  })
})

/**
 * The Rex host and HQ map with `RexCommands` replaced by a fake Rex that keeps sessions, blocks and
 * exits in memory. No test prints an env value.
 */
describe("host-rex", () => {
  test("session.view of a session with every tab closed (Rex leaves windows out) decodes", async () => {
    const { decodeJson } = await import("@agent-board/runner")
    const { SessionView } = await import("../packages/host-rex/src/rex.ts")
    const out = decodeJson(SessionView, `{"revision":7,"session_id":"session:1","label":"📁 agent-board"}`)
    expect(out._tag).toBe("Some")
  })

  const { boardName, gatewayName, hq, hqLabel, layerNoDeps, postgresName, runnerName, projectLabel, RexCommands } = Rex
  type CommandResult = Rex.CommandResult
  interface FakeBlock { id: string; label: string; window: string; exit: number | null; status?: string }
  interface FakeSession { id: string; label: string; blocks: Array<FakeBlock> }

  /** A tiny in-memory Rex: enough of `rex` for the host. */
  const fakeRex = (sessions: Array<FakeSession> = []) => {
    const calls: Array<ReadonlyArray<string>> = []
    let n = 0
    const ok = (json: unknown): CommandResult => ({ exitCode: 0, stdout: JSON.stringify(json), stderr: "" })
    const bad: CommandResult = { exitCode: 1, stdout: "", stderr: "not found" }
    const blockById = (id: string) => sessions.flatMap((s) => s.blocks).find((b) => b.id === id)
    const answer = (argv: ReadonlyArray<string>): CommandResult => {
      const a = argv.slice(1)
      if (a[0] === "api" && a[1] === "call") {
        const args = JSON.parse(a[3] ?? "{}")
        // Rex's API takes only a session id here, though its CLI's -s takes a block (task #94).
        if (args.session_id !== undefined && !String(args.session_id).startsWith("session:")) {
          return { exitCode: 1, stdout: "", stderr: `Error: invalid session_id: session ID must start with "session:": "${args.session_id}"` }
        }
        switch (a[2]) {
          case "session.list":
            return ok({ sessions: sessions.map((s) => ({ session_id: s.id, label: s.label })) })
          case "session.view": {
            const s = sessions.find((x) => x.id === args.session_id)
            if (!s) return bad
            const windows = [...new Set(s.blocks.map((b) => b.window))].map((w) => ({
              window_id: `window:${w}`,
              label: w,
              layers: [{ blocks: s.blocks.filter((b) => b.window === w).map((b) => ({ block_id: b.id, label: b.label })) }],
            }))
            return ok({ session_id: s.id, label: s.label, windows })
          }
          case "session.set_label": {
            const x = sessions.find((y) => y.id === args.session_id)
            if (x) x.label = args.label
            return ok({})
          }
          case "session.set_block_label": {
            const b = blockById(args.block_id)
            if (b) b.label = args.label
            return ok({})
          }
          default:
            return ok({})
        }
      }
      if (a[0] === "new") {
        const id = `block:${++n}`
        sessions.push({ id: `session:${n}`, label: a[1]!, blocks: [{ id, label: "", window: a[a.indexOf("--window") + 1]!, exit: null }] })
        return ok({ session_id: `session:${n}`, initial_windows: [{ window_id: `window:${n}`, block_ids: [id] }] })
      }
      if (a[0] === "window" && a[1] === "new") {
        const s = sessions.find((x) => x.id === a[a.indexOf("-s") + 1])!
        const id = `block:${++n}`
        s.blocks.push({ id, label: "", window: a[2]!, exit: null })
        return ok({ window_id: `window:${n}`, block_ids: [id] })
      }
      if (a[0] === "run" && a.includes("--split")) {
        const anchor = a[a.indexOf("-b") + 1]!
        const s = sessions.find((x) => x.blocks.some((b) => b.id === anchor))
        if (!s) return bad
        const at = s.blocks.findIndex((b) => b.id === anchor)
        const id = `block:${++n}`
        const block = { id, label: a[a.indexOf("--label") + 1]!, window: s.blocks[at]!.window, exit: null }
        s.blocks.splice(a[a.indexOf("--split") + 1] === "above" ? at : at + 1, 0, block)
        return ok({ block_ids: [id] })
      }
      if (a[0] === "block" && a[1] === "call") {
        const b = blockById(a[a.indexOf("-b") + 1]!)
        if (!b) return bad
        if (a.at(-1) === "process") return ok({ last_exit: b.exit === null ? null : { exit_code: b.exit } })
        return ok({ records: b.status ? [{ state: b.status, msg: `doing ${b.label}` }] : [] })
      }
      if (a[0] === "block" && a[1] === "close") {
        for (const s of sessions) s.blocks = s.blocks.filter((b) => b.id !== a.at(-1))
        return ok({})
      }
      if (a[0] === "kill") {
        sessions.splice(sessions.findIndex((s) => s.id === a[1]), 1)
        return ok({})
      }
      return ok({})
    }
    const layer = Layer.succeed(RexCommands, RexCommands.of({ run: (argv) => Effect.sync(() => (calls.push(argv), answer(argv))) }))
    return { calls, sessions, layer }
  }

  const run = <A, E>(fake: ReturnType<typeof fakeRex>, effect: Effect.Effect<A, E, Host>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layerNoDeps({ settleSeconds: 0 }).pipe(Layer.provide(fake.layer)))))

  const spec = (role: string, project: string | undefined, task: string) =>
    new SessionSpec({
      name: `${project ?? "orchestrator"}-${task}-${role}`,
      role,
      ...(project === undefined ? {} : { project }),
      cwd: "/work",
      command: ["claude"],
      prompt: "the whole prompt",
      followUp: `## Task ${task}`,
      env: { AGENT_BOARD_ROLE: role, AGENT_BOARD_TASK: task, ...(project === undefined ? {} : { AGENT_BOARD_PROJECT: project }) },
    })

  describe("rex host", () => {
    test("a contributor opens its project's Rex session, then later ones open tabs in it", async () => {
      const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [] }])
      const first = await run(fake, Host.use((h) => h.start(spec("implementer", "demo", "12"))))
      const second = await run(fake, Host.use((h) => h.start(spec("reviewer", "demo", "13"))))
      const demo = fake.sessions.find((s) => s.label === projectLabel("demo"))!
      expect(demo.blocks.map((b) => [b.label, b.window])).toEqual([
        ["demo-12-implementer", "🔨 implementer 12"],
        ["demo-13-reviewer", "🔍 reviewer 13"],
      ])
      expect(first.id).toBe(demo.blocks[0]!.id)
      expect(second.where).toContain(`"📁 demo"`)
      const newCall = fake.calls.find((c) => c[1] === "new")!
      expect(newCall.slice(newCall.indexOf("--"))).toEqual(["--", "env", "AGENT_BOARD_ROLE=implementer", "AGENT_BOARD_TASK=12", "AGENT_BOARD_PROJECT=demo", "claude", "the whole prompt"])
    })

    test("a standing lead starts once, then each later task is pasted into it", async () => {
      const fake = fakeRex()
      const first = await run(fake, Host.use((h) => h.start(spec("lead", "demo", "1"))))
      expect(first.id).toBe("ab-lead-demo")
      const lead = fake.sessions[0]!.blocks[0]!
      expect([lead.label, lead.window]).toEqual(["ab-lead-demo", "⭐ lead"])
      await run(fake, Host.use((h) => h.start(spec("lead", "demo", "2"))))
      expect(fake.sessions[0]!.blocks).toHaveLength(1)
      const paste = fake.calls.find((c) => c[3] === "block.event")!
      expect(JSON.parse(paste[4]!).event).toEqual({ type: "paste", payload: { text: "## Task 2" } })
      // The standing session's environment names no task.
      expect(fake.calls.find((c) => c[1] === "new")!.some((x) => x.startsWith("AGENT_BOARD_TASK"))).toBe(false)
    })

    test("status reads the block's process; a gone block has exited", async () => {
      const fake = fakeRex([{ id: "session:1", label: projectLabel("demo"), blocks: [
        { id: "block:a", label: "x", window: "w", exit: null },
        { id: "block:b", label: "y", window: "w", exit: 3 },
      ] }])
      const status = (id: string) => run(fake, Host.use((h) => h.status(new SessionHandle({ host: "rex", id, where: "" }))))
      expect(await status("block:a")).toEqual({ _tag: "Running" })
      expect(await status("block:b")).toEqual({ _tag: "Exited", code: 3 })
      expect(await status("block:gone")).toEqual({ _tag: "Exited", code: -1 })
    })

    test("projects are the 📁 sessions with a live lead; closing one kills its session", async () => {
      const fake = fakeRex([
        { id: "session:1", label: projectLabel("live"), blocks: [{ id: "block:1", label: "ab-lead-live", window: "lead", exit: null }] },
        { id: "session:2", label: projectLabel("dead"), blocks: [{ id: "block:2", label: "ab-lead-dead", window: "lead", exit: 0 }] },
        { id: "session:3", label: "unrelated", blocks: [] },
      ])
      expect(await run(fake, Host.use((h) => h.projects()))).toEqual(["live"])
      await run(fake, Host.use((h) => h.closeProject("live")))
      expect(fake.sessions.map((s) => s.label)).toEqual([projectLabel("dead"), "unrelated"])
    })
  })

  describe("repair after a failed start (A7)", () => {
    const failure = new HostError({ host: "rex", operation: "start", reason: "rex session.view printed something unexpected" })
    const repair = (fake: ReturnType<typeof fakeRex>, s: SessionSpec) => run(fake, Host.use((h) => h.repair!(s, failure)))

    test("an empty project session (every tab closed) is dropped, and the next start makes it again", async () => {
      const fake = fakeRex([
        { id: "session:hq", label: hqLabel, blocks: [] },
        { id: "session:d", label: projectLabel("demo"), blocks: [] },
      ])
      await repair(fake, spec("implementer", "demo", "12"))
      expect(fake.sessions.map((s) => s.label)).toEqual([hqLabel])
      expect(fake.calls.some((c) => c[1] === "kill" && c[2] === "session:d")).toBe(true)
      const started = await run(fake, Host.use((h) => h.start(spec("implementer", "demo", "12"))))
      const demo = fake.sessions.find((s) => s.label === projectLabel("demo"))!
      expect(demo.blocks.map((b) => b.id)).toEqual([started.id])
    })

    test("a stale block named for the spec is closed; the project's other blocks and session stay", async () => {
      const fake = fakeRex([{ id: "session:d", label: projectLabel("demo"), blocks: [
        { id: "block:l", label: "ab-lead-demo", window: "lead", exit: null },
        { id: "block:old", label: "demo-12-implementer", window: "🔨 implementer 12", exit: null },
        { id: "block:other", label: "demo-13-reviewer", window: "🔍 reviewer 13", exit: null },
      ] }])
      await repair(fake, spec("implementer", "demo", "12"))
      expect(fake.sessions[0]!.blocks.map((b) => b.id)).toEqual(["block:l", "block:other"])
    })

    test("a live standing lead is left alone; a dead one is closed", async () => {
      const fake = fakeRex([{ id: "session:d", label: projectLabel("demo"), blocks: [
        { id: "block:l", label: "ab-lead-demo", window: "lead", exit: null },
        { id: "block:x", label: "demo-13-reviewer", window: "🔍 reviewer 13", exit: null },
      ] }])
      await repair(fake, spec("lead", "demo", "1"))
      expect(fake.sessions[0]!.blocks.map((b) => b.id)).toEqual(["block:l", "block:x"])
      fake.sessions[0]!.blocks[0]!.exit = 1
      await repair(fake, spec("lead", "demo", "1"))
      expect(fake.sessions[0]!.blocks.map((b) => b.id)).toEqual(["block:x"])
    })

    test("HQ is never dropped, even when empty; a missing project session is nothing to repair", async () => {
      const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [] }])
      await repair(fake, spec("orchestrator", undefined, "7"))
      await repair(fake, spec("implementer", "demo", "12"))
      expect(fake.sessions.map((s) => s.label)).toEqual([hqLabel])
      expect(fake.calls.some((c) => c[1] === "kill")).toBe(false)
    })
  })

  describe("session ids (#94)", () => {
    const apiArgs = (fake: ReturnType<typeof fakeRex>, method: string) =>
      fake.calls.filter((c) => c[1] === "api" && c[3] === method).map((c) => JSON.parse(c[4]!))

    test("pasting into a standing session, and showing a block name the session that holds the block, not the block", async () => {
      const fake = fakeRex([
        { id: "session:hq", label: hqLabel, blocks: [{ id: "block:o", label: "ab-orchestrator", window: "HQ", exit: null }] },
        { id: "session:d", label: projectLabel("demo"), blocks: [{ id: "block:l", label: "ab-lead-demo", window: "lead", exit: null }] },
      ])
      await run(fake, Host.use((h) => h.start(spec("lead", "demo", "2"))))
      expect(apiArgs(fake, "block.event")).toEqual([{ session_id: "session:d", block_id: "block:l", event: { type: "paste", payload: { text: "## Task 2" } } }])

      await run(fake, Host.use((h) => h.show(new SessionHandle({ host: "rex", id: "ab-orchestrator", where: "" }))))
      expect(apiArgs(fake, "session.focus_block")).toEqual([{ session_id: "session:hq", block_id: "block:o" }])
    })

    test("a block id in session_id fails as Rex fails it", async () => {
      const fake = fakeRex([{ id: "session:d", label: projectLabel("demo"), blocks: [{ id: "block:l", label: "ab-lead-demo", window: "lead", exit: null }] }])
      const out = await Effect.runPromise(RexCommands.use((r) => r.run(["rex", "api", "call", "block.event", JSON.stringify({ session_id: "block:l", block_id: "block:l", event: { type: "paste" } })])).pipe(Effect.provide(fake.layer)))
      expect(out.exitCode).toBe(1)
      expect(out.stderr).toContain(`session ID must start with "session:"`)
    })
  })

  describe("renamed sessions", () => {
    test("an agent renaming HQ or a project's session gets its name back, and the host still finds it", async () => {
      const fake = fakeRex([
        { id: "session:hq", label: "sup-5284-club-reorder", blocks: [{ id: "block:o", label: "ab-orchestrator", window: "HQ", exit: null }] },
        { id: "session:d", label: "fix-the-thing", blocks: [{ id: "block:l", label: "ab-lead-demo", window: "lead", exit: null }] },
      ])
      expect(await run(fake, Host.use((h) => h.projects()))).toEqual(["demo"])
      expect(fake.sessions.map((s) => s.label)).toEqual([hqLabel, projectLabel("demo")])
      // A standing orchestrator in a renamed HQ is found, not started a second time.
      fake.sessions[0]!.label = "renamed-again"
      await run(fake, Host.use((h) => h.start(spec("orchestrator", undefined, "7"))))
      expect(fake.sessions).toHaveLength(2)
      expect(fake.calls.some((c) => c[3] === "block.event")).toBe(true)
    })
  })

  describe("needs you", () => {
    test("questions first, then blocked agents, then failed ones; idle and working agents never", () => {
      const agent = (blockId: string, state: string, role = "implementer") => ({ blockId, role, task: "1", alive: true, status: { state, msg: `${state} msg` } })
      const list = items({
        hqContributors: [],
        projects: [{ project: "demo", sessionId: "s", lead: agent("l", "working", "lead"), contributors: [agent("e", "error"), agent("b", "blocked")] }],
        questions: [{ task: "94", project: "demo", question: "accept the recommendations?", at: new Date(0) }],
      })
      expect(list.map((i) => (i._tag === "Question" ? `q${i.ask.task}` : i.agent.blockId))).toEqual(["q94", "b", "e"])
      const snap = {
        hqContributors: [],
        projects: [{ project: "demo", sessionId: "s", lead: agent("l", "working", "lead"), contributors: [agent("e", "error"), agent("b", "blocked")] }],
        questions: [{ task: "94", project: "demo", question: "accept the recommendations?", at: new Date(0) }],
      }
      const answering = { task: "94", response: "r-0001", text: "yes" }
      const text = render(snap, { width: 80, frame: 0, now: new Date(3_600_000), answering })
        .join("\n").replace(/\x1b\[[0-9;]*m/g, "")
      expect(text).toContain("📥 needs you (3)")
      expect(text).toContain("[a] ❓ #94 📁 demo · 1h")
      expect(text).toContain("[b] 🔨 implementer 1 📁 demo ▲ blocked")
      expect(text).toContain("answer #94 › yes")
      expect(text).toContain("response r-0001")
    })
  })

  describe("hq map", () => {
    test("snapshot and render: the orchestrator over each project's lead and contributors", async () => {
      const fake = fakeRex([
        { id: "session:hq", label: hqLabel, blocks: [
          { id: "block:o", label: "ab-orchestrator", window: "🧭 HQ", exit: null, status: "idle" },
          { id: "block:m", label: "ab-map", window: "🧭 HQ", exit: null },
        ] },
        { id: "session:d", label: projectLabel("demo"), blocks: [
          { id: "block:l", label: "ab-lead-demo", window: "⭐ lead", exit: null, status: "working" },
          { id: "block:i", label: "demo-12-implementer", window: "🔨 implementer 12", exit: null, status: "blocked" },
        ] },
      ])
      const snap = await Effect.runPromise(snapshot.pipe(Effect.provide(fake.layer)))
      expect(snap.orchestrator?.status?.state).toBe("idle")
      expect(snap.projects).toHaveLength(1)
      expect(snap.projects[0]!.contributors[0]).toMatchObject({ role: "implementer", task: "12" })
      const text = render(snap, { width: 100, frame: 0, now: new Date(0) }).join("\n").replace(/\x1b\[[0-9;]*m/g, "")
      expect(text).toContain("📁 demo")
      expect(text).toContain("▲ blocked")
      expect(text).toContain("doing demo-12-implementer")

      const { reports, ids } = statusReports(snap, new Set(["old"]))
      expect([...ids]).toEqual(["demo"])
      expect(reports[0]).toStartWith("\x1b]7501;id=demo:state=blocked:")
      expect(reports[1]).toBe("\x1b]7501;id=old:state=clear\x1b\\")
      expect(reports[2]).toStartWith("\x1b]7501;state=blocked:app=agent-board:")
    })

    test("HQ's own panes (map, board serve, the Postgres log) are not agents on the map", async () => {
      const fake = fakeRex([
        { id: "session:hq", label: hqLabel, blocks: [
          { id: "block:o", label: "ab-orchestrator", window: "🧭 HQ", exit: null, status: "idle" },
          { id: "block:m", label: "ab-map", window: "🧭 HQ", exit: null },
          { id: "block:r", label: "ab-runner", window: "logs", exit: null },
          { id: "block:b", label: "ab-board", window: "logs", exit: null },
          { id: "block:p", label: "ab-postgres", window: "logs", exit: null },
        ] },
      ])
      const snap = await Effect.runPromise(snapshot.pipe(Effect.provide(fake.layer)))
      expect(snap.runner?.blockId).toBe("block:r")
      expect(snap.hqContributors).toEqual([])
    })

    test("questions waiting on the owner come first, flag their project, and each reports its own blocked record", () => {
      const snap = {
        hqContributors: [],
        projects: [{ project: "demo", sessionId: "session:d", contributors: [] }],
        questions: [{ task: "412", project: "demo", question: "staging or prod?", at: new Date(0) }],
      }
      const text = render(snap, { width: 80, frame: 0, now: new Date(120_000) }).join("\n").replace(/\x1b\[[0-9;]*m/g, "")
      expect(text.indexOf("📥 needs you (1)")).toBeLessThan(text.indexOf("orchestrator"))
      expect(text).toContain("[a] ❓ #412 📁 demo · 2m")
      expect(text).toContain("staging or prod?")
      expect(text).toMatch(/📁 demo .*❓ 1/)
      const { reports, ids } = statusReports(snap, new Set())
      expect(reports[0]).toStartWith("\x1b]7501;id=demo:state=idle:")
      expect(reports[1]).toStartWith("\x1b]7501;id=ask-412:state=blocked:kind=question:app=agent-board:")
      expect(reports.at(-1)).toStartWith("\x1b]7501;state=idle:app=agent-board:")
      // Answered, the question's record is cleared.
      const after = statusReports({ ...snap, questions: [] }, ids).reports
      expect(after).toContain("\x1b]7501;id=ask-412:state=clear\x1b\\")
    })

    test("the map sends Rex the same reports once, and again only when they change", () => {
      const snap = (state: string) => ({
        hqContributors: [],
        projects: [{ project: "demo", sessionId: "session:d", lead: { blockId: "block:l", role: "lead", alive: true, status: { state } }, contributors: [] }],
      })
      const first = changedReports(snap("done"), nothingSent)
      expect(first.send).toContain("id=demo:state=done")
      const same = changedReports(snap("done"), first.sent)
      expect(same.send).toBe("")
      expect([...same.sent.ids]).toEqual(["demo"])
      const changed = changedReports(snap("working"), same.sent)
      expect(changed.send).toContain("id=demo:state=working")
      // A project that is gone is cleared once, then nothing more is sent.
      const gone = changedReports({ hqContributors: [], projects: [] }, changed.sent)
      expect(gone.send).toContain("id=demo:state=clear")
      expect([...gone.sent.ids]).toEqual([])
      const after = changedReports({ hqContributors: [], projects: [] }, gone.sent)
      expect(after.send).toBe("")
    })

    test("worst picks the state that most needs a person", () => {
      expect(worst(["idle", "working", "blocked"])).toBe("blocked")
      expect(worst(["idle", "done"])).toBe("done")
      expect(worst([])).toBe("idle")
    })
  })

  describe("HQ's logs tab (#11028)", () => {
    const panes = [runnerName, boardName, postgresName].map((name) => ({ name, cwd: "/home", argv: ["run", name] }))
    const orchestrator = { id: "block:o", label: "ab-orchestrator", window: "🧭 HQ", exit: null }
    const logs = (fake: ReturnType<typeof fakeRex>) =>
      Effect.runPromise(Effect.gen(function*() {
        const h = yield* hq
        return yield* h.logs("block:o", panes)
      }).pipe(Effect.provide(fake.layer)))
    const tabOf = (fake: ReturnType<typeof fakeRex>, window: string) =>
      fake.sessions[0]!.blocks.filter((b) => b.window === window).map((b) => b.label)
    const creates = (fake: ReturnType<typeof fakeRex>) =>
      fake.calls.filter((c) => c[1] === "run" || (c[1] === "window" && c[2] === "new"))

    test("no logs tab: one tab with ab-board, ab-postgres, ab-runner top to bottom", async () => {
      const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [{ ...orchestrator }] }])
      const out = await logs(fake)
      expect(tabOf(fake, "logs")).toEqual([boardName, postgresName, runnerName])
      expect(fake.calls.filter((c) => c[1] === "window" && c[2] === "new")).toHaveLength(1)
      expect(out.every((p) => p.started)).toBe(true)
    })

    test("a logs tab with only ab-runner: board and postgres are added above it, no second tab", async () => {
      const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
        { ...orchestrator },
        { id: "block:r", label: runnerName, window: "logs", exit: null },
      ] }])
      const out = await logs(fake)
      expect(tabOf(fake, "logs")).toEqual([boardName, postgresName, runnerName])
      expect(fake.calls.some((c) => c[1] === "window" && c[2] === "new")).toBe(false)
      expect(out.find((p) => p.name === runnerName)).toEqual({ name: runnerName, blockId: "block:r", started: false })
    })

    test("all three live: up creates no pane", async () => {
      const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
        { ...orchestrator },
        { id: "block:b", label: boardName, window: "logs", exit: null },
        { id: "block:p", label: postgresName, window: "logs", exit: null },
        { id: "block:r", label: runnerName, window: "logs", exit: null },
      ] }])
      const out = await logs(fake)
      expect(creates(fake)).toEqual([])
      expect(out.map((p) => p.started)).toEqual([false, false, false])
    })

    test("an ab-runner in a different tab is left alone and not duplicated", async () => {
      const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
        { ...orchestrator },
        { id: "block:r", label: runnerName, window: "old", exit: null },
        { id: "block:b", label: boardName, window: "logs", exit: null },
      ] }])
      await logs(fake)
      expect(tabOf(fake, "old")).toEqual([runnerName])
      expect(tabOf(fake, "logs")).toEqual([boardName, postgresName])
      expect(fake.sessions[0]!.blocks.filter((b) => b.label === runnerName)).toHaveLength(1)
      expect(fake.calls.some((c) => c[1] === "window" && c[2] === "new")).toBe(false)
    })

    test("dead ab-runner alone in the logs tab: up restarts all three in one logs tab", async () => {
      const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
        { ...orchestrator },
        { id: "block:r", label: runnerName, window: "logs", exit: 1 },
      ] }])
      const out = await logs(fake)
      expect(tabOf(fake, "logs")).toEqual([boardName, postgresName, runnerName])
      expect(fake.sessions[0]!.blocks.some((b) => b.id === "block:r")).toBe(false)
      expect(fake.calls.filter((c) => c[1] === "window" && c[2] === "new")).toHaveLength(1)
      expect(out.every((p) => p.started)).toBe(true)
    })

    test("all three dead: restarted in one logs tab", async () => {
      const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
        { ...orchestrator },
        { id: "block:b", label: boardName, window: "logs", exit: 1 },
        { id: "block:p", label: postgresName, window: "logs", exit: 1 },
        { id: "block:r", label: runnerName, window: "logs", exit: 1 },
      ] }])
      const out = await logs(fake)
      expect(tabOf(fake, "logs")).toEqual([boardName, postgresName, runnerName])
      expect(fake.sessions[0]!.blocks.filter((b) => ["block:b", "block:p", "block:r"].includes(b.id))).toEqual([])
      expect(fake.calls.filter((c) => c[1] === "window" && c[2] === "new")).toHaveLength(1)
      expect(out.every((p) => p.started)).toBe(true)
    })

    describe("a pane whose program is not serving (task 17075)", () => {
      const live = () => fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
        { ...orchestrator },
        { id: "block:b", label: boardName, window: "logs", exit: null },
        { id: "block:g", label: gatewayName, window: "logs", exit: null },
        { id: "block:p", label: postgresName, window: "logs", exit: null },
        { id: "block:r", label: runnerName, window: "logs", exit: null },
      ] }])
      const logsServing = (fake: ReturnType<typeof fakeRex>, serving: Record<string, boolean>) =>
        Effect.runPromise(Effect.gen(function*() {
          const h = yield* hq
          const wanted = [runnerName, boardName, gatewayName, postgresName].map((name) => ({
            name,
            cwd: "/home",
            argv: ["run", name],
            ...(name in serving ? { serving: Effect.succeed(serving[name]!) } : {}),
          }))
          return yield* h.logs("block:o", wanted)
        }).pipe(Effect.provide(fake.layer)))

      test("ab-gateway's process runs but nothing listens: its block is closed and started again in its slot", async () => {
        const fake = live()
        const out = await logsServing(fake, { [boardName]: true, [gatewayName]: false })
        expect(fake.sessions[0]!.blocks.some((b) => b.id === "block:g")).toBe(false)
        expect(tabOf(fake, "logs")).toEqual([boardName, gatewayName, postgresName, runnerName])
        expect(creates(fake)).toHaveLength(1)
        const gateway = out.find((p) => p.name === gatewayName)!
        expect(gateway).toMatchObject({ started: true, restarted: true })
        expect(gateway.blockId).not.toBe("block:g")
        expect(out.filter((p) => p.name !== gatewayName).map((p) => p.started)).toEqual([false, false, false])
      })

      test("serving panes are left alone, and up again changes nothing", async () => {
        const fake = live()
        for (let i = 0; i < 2; i++) {
          const out = await logsServing(fake, { [boardName]: true, [gatewayName]: true })
          expect(out.map((p) => p.started)).toEqual([false, false, false, false])
        }
        expect(creates(fake)).toEqual([])
        expect(fake.calls.some((c) => c[1] === "block" && c[2] === "close")).toBe(false)
      })

      test("an exited ab-gateway is started again, without the not-listening note", async () => {
        const fake = live()
        fake.sessions[0]!.blocks.find((b) => b.id === "block:g")!.exit = 1
        const out = await logsServing(fake, { [boardName]: true, [gatewayName]: false })
        expect(out.find((p) => p.name === gatewayName)).toMatchObject({ started: true })
        expect(out.find((p) => p.name === gatewayName)?.restarted).toBeUndefined()
        expect(tabOf(fake, "logs")).toEqual([boardName, gatewayName, postgresName, runnerName])
      })

      test("up's check: a port with a listener is serving, one without is not, [gateway]'s address has serve's defaults", async () => {
        const { gatewayAddress, listening } = await import("../packages/cli/src/commands/up.ts")
        const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
        const port = server.port
        try {
          expect(await Effect.runPromise(listening("127.0.0.1", port, 0))).toBe(true)
        } finally {
          server.stop(true)
        }
        expect(await Effect.runPromise(listening("127.0.0.1", port, 300))).toBe(false)
        expect(gatewayAddress({ boardToken: "op://v/i/f" })).toEqual({ hostname: "127.0.0.1", port: 8790 })
        expect(gatewayAddress({ hostname: "100.64.0.1", port: 9000 })).toEqual({ hostname: "100.64.0.1", port: 9000 })
      })

      // #17079: up asked 127.0.0.1 whatever the board listened on, and restarted a healthy board on ::1.
      test("up's check asks the address board serve listens on: an IPv6 loopback url is checked on ::1", async () => {
        const { boardAddress, listening } = await import("../packages/cli/src/commands/up.ts")
        const { listenHostname } = await import("@agent-board/board-server")
        const cases: ReadonlyArray<{ readonly url: string; readonly hostname?: string }> = [
          { url: "http://[::1]:8788/api/board" },
          { url: "http://localhost:8788/api/board" },
          { url: "http://127.0.0.1:8788/api/board" },
          { url: "https://board.example/api/board", hostname: "0.0.0.0" },
          { url: "https://board.example/api/board", hostname: "::" },
          { url: "http://localhost:8788/api/board", hostname: "::1" },
        ]
        for (const c of cases) {
          // Listen where board serve would (its own listenHostname), on a free port.
          const server = Bun.serve({ hostname: listenHostname(c), port: 0, fetch: () => new Response("ok") })
          try {
            const at = boardAddress({ ...c, port: server.port! })
            expect(at.hostname).toBe(listenHostname(c))
            expect({ ...c, serving: await Effect.runPromise(listening(at.hostname, at.port, 0)) }).toEqual({ ...c, serving: true })
          } finally {
            await server.stop(true)
          }
        }
        expect(boardAddress({ url: "http://[::1]:8788/api/board", port: 8788 })).toEqual({ hostname: "::1", port: 8788 })
      })
    })

    // #17079 finding 2: a cold up started board and gateway before the runner's op socket existed.
    describe("a cold start: the runner first, then the servers (task 17157)", () => {
      const cold = () => fakeRex([{ id: "session:hq", label: hqLabel, blocks: [{ ...orchestrator }] }])
      const labelsStarted = (fake: ReturnType<typeof fakeRex>) =>
        fake.sessions[0]!.blocks.filter((b) => b.id !== "block:o").map((b) => b.label)
      const run = (fake: ReturnType<typeof fakeRex>, seen: Array<ReadonlyArray<string>>) =>
        Effect.runPromise(Effect.gen(function*() {
          const h = yield* hq
          // up's order: the runner first, with its wait; then board, postgres, gateway.
          const wanted = [runnerName, boardName, postgresName, gatewayName].map((name) => ({
            name,
            cwd: "/home",
            argv: ["run", name],
            ...(name === runnerName ? { started: Effect.sync(() => void seen.push(labelsStarted(fake))) } : {}),
          }))
          return yield* h.logs("block:o", wanted)
        }).pipe(Effect.provide(fake.layer)))

      test("nothing running: only the runner is started when its wait runs; the tab's order is unchanged", async () => {
        const fake = cold()
        const seen: Array<ReadonlyArray<string>> = []
        const out = await run(fake, seen)
        // The wait ran once, after the runner's pane and before any server's.
        expect(seen).toEqual([[runnerName]])
        expect(tabOf(fake, "logs")).toEqual([boardName, gatewayName, postgresName, runnerName])
        expect(out.map((p) => p.name)).toEqual([boardName, gatewayName, postgresName, runnerName])
        expect(out.every((p) => p.started)).toBe(true)
        expect(fake.calls.filter((c) => c[1] === "window" && c[2] === "new")).toHaveLength(1)
      })

      test("the runner already running: no wait, the servers are started", async () => {
        const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
          { ...orchestrator },
          { id: "block:r", label: runnerName, window: "logs", exit: null },
        ] }])
        const seen: Array<ReadonlyArray<string>> = []
        await run(fake, seen)
        expect(seen).toEqual([])
        expect(tabOf(fake, "logs")).toEqual([boardName, gatewayName, postgresName, runnerName])
      })

      test("only the runner missing: it is started, and up does not wait for it", async () => {
        const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
          { ...orchestrator },
          { id: "block:b", label: boardName, window: "logs", exit: null },
          { id: "block:g", label: gatewayName, window: "logs", exit: null },
          { id: "block:p", label: postgresName, window: "logs", exit: null },
        ] }])
        const seen: Array<ReadonlyArray<string>> = []
        const out = await run(fake, seen)
        expect(seen).toEqual([])
        expect(out.filter((p) => p.started).map((p) => p.name)).toEqual([runnerName])
        expect(tabOf(fake, "logs")).toEqual([boardName, gatewayName, postgresName, runnerName])
      })

      test("up's wait: over once the runner's socket answers, bounded when it never does, none without op:// values", async () => {
        const { afterRunnerStarted } = await import("../packages/cli/src/commands/up.ts")
        const { serveOpShare, opSocketPath, runnerAnswers } = await import("../packages/cli/src/opShare.ts")
        const { Result } = await import("effect")
        const { mkdtempSync, writeFileSync } = await import("node:fs")
        const home = mkdtempSync("/tmp/ab-upwait-")
        const env = { XDG_STATE_HOME: `${home}/state` }
        const withRefs = `${home}/config.toml`
        writeFileSync(withRefs, 'token = "op://v/i/token"\n[gateway]\nboardToken = "op://v/i/gateway"\n')
        const plain = `${home}/plain.toml`
        writeFileSync(plain, 'token = "$AGENT_BOARD_TOKEN"\n')
        const timed = async (effect: Effect.Effect<void>) => {
          const t = Date.now()
          await Effect.runPromise(effect)
          return Date.now() - t
        }
        // No op:// value in the file: nothing to wait for, though no runner answers.
        expect(await timed(afterRunnerStarted({ configPath: plain, env, waitMs: 5000 }))).toBeLessThan(1000)
        // A runner that never shares: the wait ends at its bound.
        const never = await timed(afterRunnerStarted({ configPath: withRefs, env, waitMs: 400 }))
        expect(never).toBeGreaterThanOrEqual(400)
        expect(never).toBeLessThan(3000)
        // A runner that shares after its unlock: the wait ends then, long before its bound.
        expect(await runnerAnswers(env)).toBe(false)
        let share: { stop: () => void } | undefined
        const later = setTimeout(() => {
          share = serveOpShare({ path: opSocketPath(env)!, allowed: () => new Set(), read: async () => Result.fail("no") })
        }, 300)
        try {
          const took = await timed(afterRunnerStarted({ configPath: withRefs, env, waitMs: 20_000 }))
          expect(took).toBeGreaterThanOrEqual(250)
          expect(took).toBeLessThan(5000)
          expect(await runnerAnswers(env)).toBe(true)
        } finally {
          clearTimeout(later)
          share?.stop()
        }
        expect(await runnerAnswers(env)).toBe(false)
      })
    })

    describe("with the gateway (#16776)", () => {
      const withGateway = [...panes, { name: gatewayName, cwd: "/home", argv: ["agent-board", "gateway", "serve"] }]
      const logsWith = (fake: ReturnType<typeof fakeRex>) =>
        Effect.runPromise(Effect.gen(function*() {
          const h = yield* hq
          return yield* h.logs("block:o", withGateway)
        }).pipe(Effect.provide(fake.layer)))

      test("no logs tab: ab-gateway opens under ab-board, in the one logs tab", async () => {
        const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [{ ...orchestrator }] }])
        const out = await logsWith(fake)
        expect(tabOf(fake, "logs")).toEqual([boardName, gatewayName, postgresName, runnerName])
        expect(fake.calls.filter((c) => c[1] === "window" && c[2] === "new")).toHaveLength(1)
        expect(out.find((p) => p.name === gatewayName)?.started).toBe(true)
      })

      test("board, postgres and runner live: only ab-gateway is started, split below ab-board's slot", async () => {
        const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
          { ...orchestrator },
          { id: "block:b", label: boardName, window: "logs", exit: null },
          { id: "block:p", label: postgresName, window: "logs", exit: null },
          { id: "block:r", label: runnerName, window: "logs", exit: null },
        ] }])
        const out = await logsWith(fake)
        expect(tabOf(fake, "logs")).toEqual([boardName, gatewayName, postgresName, runnerName])
        expect(out.filter((p) => p.started).map((p) => p.name)).toEqual([gatewayName])
        const made = creates(fake)
        expect(made).toHaveLength(1)
        expect(made[0]!.slice(-3)).toEqual(["agent-board", "gateway", "serve"])
      })

      test("ab-gateway already running: up creates no pane", async () => {
        const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
          { ...orchestrator },
          { id: "block:b", label: boardName, window: "logs", exit: null },
          { id: "block:g", label: gatewayName, window: "logs", exit: null },
          { id: "block:p", label: postgresName, window: "logs", exit: null },
          { id: "block:r", label: runnerName, window: "logs", exit: null },
        ] }])
        const out = await logsWith(fake)
        expect(creates(fake)).toEqual([])
        expect(out.find((p) => p.name === gatewayName)).toEqual({ name: gatewayName, blockId: "block:g", started: false })
      })

      test("up's gateway pane: only with [gateway], [board] and Postgres ready", async () => {
        const { gatewayPane } = await import("../packages/cli/src/commands/up.ts")
        const self = ["agent-board"]
        expect(gatewayPane({ gateway: false, board: true }, true, self, "/home")).toEqual({})
        expect(gatewayPane({ gateway: true, board: true }, true, self, "/home")).toEqual({
          pane: { name: gatewayName, cwd: "/home", argv: ["agent-board", "gateway", "serve"] },
        })
        expect(gatewayPane({ gateway: true, board: false }, true, self, "/home").pane).toBeUndefined()
        expect(gatewayPane({ gateway: true, board: false }, true, self, "/home").line).toStartWith("gateway: not started ([gateway] needs a [board] table")
        expect(gatewayPane({ gateway: true, board: true }, false, self, "/home")).toEqual({ line: "gateway: not started (Postgres is not ready)" })
      })
    })

    test("dead ab-runner beside a live ab-board: only the runner is restarted, below ab-postgres", async () => {
      const fake = fakeRex([{ id: "session:hq", label: hqLabel, blocks: [
        { ...orchestrator },
        { id: "block:b", label: boardName, window: "logs", exit: null },
        { id: "block:p", label: postgresName, window: "logs", exit: null },
        { id: "block:r", label: runnerName, window: "logs", exit: 1 },
      ] }])
      const out = await logs(fake)
      expect(tabOf(fake, "logs")).toEqual([boardName, postgresName, runnerName])
      expect(fake.sessions[0]!.blocks.some((b) => b.id === "block:r")).toBe(false)
      expect(out.map((p) => [p.name, p.started])).toEqual([[boardName, false], [postgresName, false], [runnerName, true]])
      const split = creates(fake)
      expect(split).toHaveLength(1)
      expect(split[0]!.slice(1, 7)).toEqual(["run", "-s", "block:p", "-b", "block:p", "--split"])
      expect(split[0]![7]).toBe("below")
    })
  })
})
