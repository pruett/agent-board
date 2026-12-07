/**
 * The process runners of the Rex host, the Herdr host and `up`'s sh, now on effect/process, against
 * what their Bun.spawn versions did before b7aadcbe3, 2db4c3b10 and 205f2603e: the same argv, env,
 * output and exit code; a signal exit as 128 plus the signal's number; spawn failures that never
 * show the arguments. Also Herdr's names and the Host layers' use of the program's spawner.
 */
import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Cause, Effect, Exit, Sink, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process"
// The repo root has no @effect/platform-bun of its own; the CLI's copy is the one the program runs with.
import { BunServices } from "../packages/cli/node_modules/@effect/platform-bun/dist/index.js"
import { Host } from "@agent-board/runner"
import { RexCommands } from "../packages/host-rex/src/rex.ts"
import * as Rex from "../packages/host-rex/src/index.ts"
import { HerdrCommands, herdrName, layer as herdrLayer } from "../packages/host-herdr/src/index.ts"
import { sh } from "../packages/cli/src/commands/up.ts"

/** What the runners did before: a plain Bun.spawn. */
const before = async (argv: ReadonlyArray<string>) => {
  const proc = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

const runners = [
  ["rex", (argv: ReadonlyArray<string>) => RexCommands.use((c) => c.run(argv)).pipe(Effect.provide(RexCommands.layer))],
  ["herdr", (argv: ReadonlyArray<string>) => HerdrCommands.use((c) => c.run(argv)).pipe(Effect.provide(HerdrCommands.layer))],
  ["up sh", sh],
] as const

/** The fields each runner returned before: the old `up` sh never returned stderr, so its stderr is not pinned. */
const comparable = (name: string, result: { stdout: string; stderr: string; exitCode: number }) =>
  name === "up sh" ? { stdout: result.stdout, exitCode: result.exitCode } : result

describe("host process runners keep the Bun.spawn behavior", () => {
  for (const [name, run] of runners) {
    test(`${name}: arguments, inherited env, output and a normal exit match Bun.spawn`, async () => {
      const argv = [process.execPath, "-e", 'console.log(JSON.stringify(process.argv.slice(1))); console.log(process.env.PATH); console.error("err 🌍"); process.exit(7)', "", "a b", "'\"$\\", "🌍"]
      const expected = await before(argv)
      const actual = await Effect.runPromise(run(argv).pipe(Effect.provide(BunServices.layer)))
      expect(comparable(name, actual)).toEqual(comparable(name, expected))
    })

    test(`${name}: a signal exit returns 128 plus the signal's number and the output`, async () => {
      const argv = ["/bin/sh", "-c", "printf out; printf err >&2; kill -TERM $$"]
      const expected = await before(argv)
      expect(expected.exitCode).toBe(143)
      const actual = await Effect.runPromiseExit(run(argv).pipe(Effect.provide(BunServices.layer)))
      expect(Exit.isFailure(actual) ? Cause.pretty(actual.cause) : undefined).toBeUndefined()
      if (Exit.isSuccess(actual)) expect(comparable(name, actual.value)).toEqual(comparable(name, expected))
    })

    test(`${name}: a spawn failure does not show the arguments`, async () => {
      const secret = "FAKE_TOKEN_12345"
      const result = await Effect.runPromiseExit(run(["/host-process-compat/missing-program", "TOKEN=" + secret]).pipe(Effect.provide(BunServices.layer)))
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) {
        // A HostError keeps its text in `reason`; up's defect is a plain Error.
        const error = Cause.squash(result.cause) as { reason?: unknown; message?: unknown }
        const text = String(typeof error.reason === "string" ? error.reason : error.message)
        expect(text).toBe("could not run /host-process-compat/missing-program: NotFound")
        expect(Cause.pretty(result.cause)).not.toContain(secret)
      }
    })
  }

  test("Herdr names match the pre-change algorithm, including Unicode and long names", async () => {
    for (const name of ["", "Project A", "🚀", "üß", "a".repeat(100), "a\ud800", "-_-", "valid_name", "two--dashes"]) {
      const clean = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "")
      const kept = clean.slice(0, 15).replace(/-+$/, "")
      const expected = clean === name && clean.length >= 1 && clean.length <= 32 ? clean : `${kept || "session"}-${createHash("sha256").update(name).digest("hex").slice(0, 16)}`
      expect(await Effect.runPromise(herdrName(name))).toBe(expected)
    }
  })

  // New with effect/process (the old hosts called Bun.spawn directly): the Host layers run through the program's spawner.
  for (const [name, hostLayer] of [["rex", Rex.layer()], ["herdr", herdrLayer()]] as const) {
    test(`${name}: the public Host layer uses the provided spawner`, async () => {
      const calls: Array<string> = []
      const spawner = ChildProcessSpawner.make((command) => Effect.sync(() => {
        if (command._tag !== "StandardCommand") throw new Error("unexpected pipeline")
        calls.push(command.command)
        const output = command.command === "rex" ? { sessions: [] } : { terminals: [] }
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123), exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false), kill: () => Effect.void, stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode(JSON.stringify(output))), stderr: Stream.empty, all: Stream.empty,
          getInputFd: () => Sink.drain, getOutputFd: () => Stream.empty, unref: Effect.succeed(Effect.void),
        })
      }))
      expect(await Effect.runPromise(Host.use((host) => host.projects()).pipe(
        Effect.provide(hostLayer),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ))).toEqual([])
      expect(calls.length).toBeGreaterThan(0)
      expect(calls.every((command) => command === (name === "rex" ? "rex" : "hc"))).toBe(true)
    })
  }
})
