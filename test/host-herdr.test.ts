/**
 * The Herdr host with `HerdrCommands` replaced by a fake, plus one real run when this test is
 * itself inside a Herdr terminal. No test prints an env value.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Host, HostError, SessionHandle, SessionSpec } from "@agent-board/runner"
import { herdrName, layer, layerNoDeps, unknownExitCode, type CommandResult } from "@agent-board/host-herdr"
import { fakeHerdr, notFound, ok } from "./support/hosts/fakeHerdr.ts"
import { pollUntil } from "./support/hosts/util.ts"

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
