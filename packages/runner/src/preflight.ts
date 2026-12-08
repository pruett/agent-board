/**
 * Preflight: before a host starts a session, run `agent-board context show` with that session's
 * environment (PATH, AGENT_BOARD_*, the agents config's env) in its working directory. An agent
 * whose `agent-board` is missing, or older than the config file, would otherwise run for hours
 * without reaching the board; this fails its task at once with the command's own error.
 *
 * It wraps any host, so it works the same for Rex, Herdr and headless.
 */
import { Duration, Effect, Layer } from "effect"
import { Host, HostError, type SessionSpec } from "./Host.ts"

export interface PreflightOptions {
  /** The command to run; default `agent-board context show`. Its first word is looked up on the session's PATH. */
  readonly command?: ReadonlyArray<string>
  /** How long it may take; default 20 seconds. */
  readonly timeout?: Duration.Input
  /** The environment the session's own is laid over; default this process's. */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>
}

const defaultCommand = ["agent-board", "context", "show"] as const

/** The last part of a command's output that fits in a task's failure, trimmed. */
const tail = (text: string, max = 2000): string => {
  const t = text.trim()
  return t.length <= max ? t : `…${t.slice(-max)}`
}

const fail = (reason: string, cause?: unknown) =>
  new HostError({ host: "preflight", operation: "start", reason, ...(cause === undefined ? {} : { cause }) })

/**
 * Run the check for one session. Fails with a HostError whose reason is the command's stderr (or
 * why it could not run), so the runner fails the task with it.
 */
export const preflight = Effect.fnUntraced(function*(spec: SessionSpec, options: PreflightOptions = {}) {
  const command = options.command ?? defaultCommand
  const env = Object.fromEntries(
    Object.entries({ ...(options.baseEnv ?? process.env), ...spec.env }).filter((e): e is [string, string] => e[1] !== undefined),
  )
  const timeout = Duration.toMillis(Duration.fromInputUnsafe(options.timeout ?? Duration.seconds(20)))
  const shown = command.join(" ")
  const program = Bun.which(command[0]!, { PATH: env.PATH ?? "", cwd: spec.cwd })
  if (program === null) {
    return yield* fail(`${command[0]} is not on the session's PATH (${env.PATH ?? "unset"}); the agent could not reach the board`)
  }
  const result = yield* Effect.tryPromise({
    try: async () => {
      const proc = Bun.spawn([program, ...command.slice(1)], {
        cwd: spec.cwd,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout,
        killSignal: "SIGKILL",
      })
      const out = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      const code = await proc.exited
      // A process it left behind may hold the pipes open: take what came within a second.
      let timer: ReturnType<typeof setTimeout> | undefined
      const [stdout, stderr] = await Promise.race([
        out,
        new Promise<[string, string]>((resolve) => {
          timer = setTimeout(() => resolve(["", ""]), 1000)
        }),
      ]).finally(() => clearTimeout(timer))
      return { stdout, stderr, code, signal: proc.signalCode }
    },
    catch: (cause) => fail(`could not run ${shown} in ${spec.cwd}: ${String(cause)}`, cause),
  })
  if (result.signal !== null) {
    return yield* fail(`${shown} did not finish within ${Math.round(timeout / 1000)} seconds (${result.signal})${
      result.stderr.trim() === "" ? "" : `: ${tail(result.stderr)}`
    }`)
  }
  if (result.code !== 0) {
    const said = tail(result.stderr) || tail(result.stdout) || "no output"
    return yield* fail(`${shown} failed in the session's environment (exit ${result.code}): ${said}`)
  }
})

/** A host that runs the preflight before every start; a failed check starts nothing. */
export const withPreflight = (options: PreflightOptions = {}): Layer.Layer<Host, never, Host> =>
  Layer.effect(
    Host,
    Effect.gen(function*() {
      const host = yield* Host
      return Host.of({
        ...host,
        start: (spec) => preflight(spec, options).pipe(Effect.andThen(host.start(spec))),
      })
    }),
  )
