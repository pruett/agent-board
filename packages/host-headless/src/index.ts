/**
 * The headless host: the agent as a plain child process in its own process group, detached so it
 * outlives the runner. Output goes to `<logDir>/<name>-<random>.log`; a small `sh` wrapper writes
 * the exit code to the matching `.exit` file when the agent ends, so a restarted runner can still read it.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Duration, Effect, Layer } from "effect"
import { SecureRandom } from "effect/crypto"
import { Hex } from "effect/encoding"
import { Host, HostError, SessionHandle, type SessionSpec, type SessionStatus } from "@agent-board/runner"

export interface HeadlessConfig {
  /** Put between the command and the prompt when the harness gives no `printArgs`. Default `-p`. */
  readonly printFlag?: string
  /** Where `<name>.log` and `<name>.exit` go. Default `~/.local/state/agent-board/sessions`. */
  readonly logDir?: string
  /** How long the process group gets after SIGTERM before SIGKILL. Default 10 seconds. */
  readonly stopGrace?: Duration.Input
}

export const defaults = {
  printFlag: "-p",
  logDir: join(homedir(), ".local", "state", "agent-board", "sessions"),
  stopGrace: Duration.seconds(10),
} as const

/** The exit code reported when a session is gone and its code was never written. */
export const unknownExitCode = -1

const host = "headless"

/**
 * Runs the agent, then writes its exit code next to the log. `$1` is the exit file. Only shell
 * builtins after the agent, so a session PATH without the usual tools cannot lose the code.
 */
const wrapper = `exit_file=$1; shift; "$@"; code=$?; printf '%s\\n' "$code" > "$exit_file"; exit "$code"`

/** The wrapper's shell, by absolute path so the session's PATH does not matter. */
const shell = "/bin/sh"

const fail = (operation: string, reason: string, cause?: unknown) =>
  new HostError({ host, operation, reason, ...(cause === undefined ? {} : { cause }) })

/** A file name made from the session name: no slashes or other surprises. */
const fileStem = (name: string) => name.replace(/[^A-Za-z0-9._-]/g, "-") || "session"

const exitFileFor = (logPath: string) => logPath.replace(/\.log$/, "") + ".exit"

const whereOf = (pid: number, logPath: string) => `process ${pid}, log ${logPath}`

/** Reads the pid and log path back out of a handle, so any process can act on it. */
const parseHandle = (operation: string, handle: SessionHandle) =>
  Effect.gen(function*() {
    if (handle.host !== host) return yield* fail(operation, `not a headless session: host "${handle.host}"`)
    const match = /^process (\d+), log (.+)$/.exec(handle.where)
    const pid = Number(handle.id)
    if (!match || !Number.isInteger(pid) || pid <= 1 || String(pid) !== match[1]) {
      return yield* fail(operation, `not a headless handle: id "${handle.id}", where "${handle.where}"`)
    }
    return { pid, exitFile: exitFileFor(match[2]!) }
  })

/** Sends a signal to every process in the group; false when none is left. */
const signalGroup = (pid: number, signal: NodeJS.Signals | 0) => {
  try {
    process.kill(-pid, signal)
    return true
  } catch {
    return false
  }
}

const readExitCode = (exitFile: string): number | undefined => {
  try {
    const code = Number.parseInt(readFileSync(exitFile, "utf8").trim(), 10)
    return Number.isInteger(code) ? code : undefined
  } catch {
    return undefined
  }
}

const writeExitCode = (exitFile: string, code: number) => {
  try {
    if (!existsSync(exitFile)) writeFileSync(exitFile, `${code}\n`)
  } catch {
    // The status falls back to the unknown code.
  }
}

/** `bytes` random bytes from WebCrypto's `getRandomValues`, as hex. */
const randomHex = (bytes: number) =>
  SecureRandom.SecureRandom.use((random) => random.randomBytes(bytes)).pipe(
    Effect.map(Hex.encode),
    Effect.provide(SecureRandom.layerWebCrypto),
  )

/** Builds the headless Host from a config. */
export const make = (config: HeadlessConfig = {}): Host["Service"] => {
  const printFlag = config.printFlag ?? defaults.printFlag
  const logDir = config.logDir ?? defaults.logDir
  const grace = Duration.fromInputUnsafe(config.stopGrace ?? defaults.stopGrace)

  const start = Effect.fn("HeadlessHost.start")(function*(spec: SessionSpec) {
    const isDir = (() => {
      try {
        return statSync(spec.cwd).isDirectory()
      } catch {
        return false
      }
    })()
    if (!isDir) return yield* fail("start", `working directory does not exist: ${spec.cwd}`)
    // Unique per session: two names that clean up to the same stem never share files.
    const suffix = yield* randomHex(4)
    const logPath = join(logDir, `${fileStem(spec.name)}-${suffix}.log`)
    const exitFile = exitFileFor(logPath)
    const argv = [...spec.command, ...(spec.printArgs ?? (printFlag === "" ? [] : [printFlag])), spec.prompt]
    const pid = yield* Effect.try({
      try: () => {
        mkdirSync(logDir, { recursive: true })
        if (existsSync(exitFile)) unlinkSync(exitFile)
        const fd = openSync(logPath, "wx")
        try {
          // Its own process group (detached), so stop reaches every process it started and it outlives us.
          // Bun.spawn, not effect/process: the agent's output goes straight to the log file's descriptor
          // (ChildProcess offers only pipe, inherit, ignore or a Sink), and this Host layer is built
          // without a ChildProcessSpawner (the runner and the tests provide none).
          const proc = Bun.spawn([shell, "-c", wrapper, "agent-board-session", exitFile, ...argv], {
            cwd: spec.cwd,
            env: { ...process.env, ...spec.env },
            stdin: "ignore",
            stdout: fd,
            stderr: fd,
            detached: true,
          })
          proc.unref()
          return proc.pid
        } finally {
          closeSync(fd)
        }
      },
      catch: (cause) => fail("start", `could not start ${spec.command[0] ?? "(no command)"}: ${String(cause)}`, cause),
    })
    return new SessionHandle({ host, id: String(pid), where: whereOf(pid, logPath) })
  })

  const status = Effect.fn("HeadlessHost.status")(function*(handle: SessionHandle) {
    const { pid, exitFile } = yield* parseHandle("status", handle)
    const code = readExitCode(exitFile)
    if (code !== undefined) return { _tag: "Exited", code } satisfies SessionStatus
    if (signalGroup(pid, 0)) return { _tag: "Running" } satisfies SessionStatus
    return { _tag: "Exited", code: unknownExitCode } satisfies SessionStatus
  })

  const waitGone = (pid: number) =>
    Effect.sync(() => signalGroup(pid, 0)).pipe(
      Effect.flatMap((alive) => (alive ? Effect.sleep(Duration.millis(100)).pipe(Effect.as(true)) : Effect.succeed(false))),
      Effect.repeat({ while: (alive) => alive }),
      Effect.timeoutOption(grace),
    )

  const stop = Effect.fn("HeadlessHost.stop")(function*(handle: SessionHandle) {
    const { pid, exitFile } = yield* parseHandle("stop", handle)
    if (!signalGroup(pid, "SIGTERM")) return
    const gone = yield* waitGone(pid)
    if (gone._tag === "None") {
      signalGroup(pid, "SIGKILL")
      yield* Effect.sync(() => writeExitCode(exitFile, 128 + 9))
    } else {
      // The wrapper was terminated too, so it may not have written the code.
      yield* Effect.sync(() => writeExitCode(exitFile, 128 + 15))
    }
  })

  /** Nothing to bring forward: the output is in the log. */
  const show = (_handle: SessionHandle) => Effect.void

  // Every headless session ends with its task: nothing stays open for a project.
  return Host.of({ start, status, stop, show, projects: () => Effect.succeed([]), closeProject: () => Effect.void })
}

/** The headless Host. */
export const layer = (config: HeadlessConfig = {}): Layer.Layer<Host> => Layer.succeed(Host, make(config))
