/**
 * The runner shares the config file's `op://` values with this machine's other agent-board
 * processes, so 1Password asks to be unlocked once per runner instead of once per process: the Rex
 * palette's needs-you, the HQ map, board serve after a restart, the owner's own commands.
 *
 * The runner listens on a unix socket, `$XDG_STATE_HOME/agent-board/op/op.sock` (default
 * `~/.local/state`), in a directory only this user may open. A process sends one reference and a
 * newline; the runner answers `{"value": ...}` or `{"error": ...}` as one JSON line and closes. It
 * answers only references written in the config file (never any other 1Password item), reading one
 * it has not read yet with `op` itself, once. Values stay in memory: nothing is written to disk.
 *
 * A process without a runner, or whose runner cannot answer, runs `op` itself (opRef.ts). A session
 * never asks: the runner hands it its values in its environment.
 */
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { Result } from "effect"
import { cachedOpValue, inSession, isOpReference, readOpRef, readOpRefAsync, rememberOpValue } from "./opRef.ts"

type Env = Readonly<Record<string, string | undefined>>

/**
 * The runner's socket for this environment: under XDG_STATE_HOME, else HOME's `.local/state`; none
 * when the environment names neither (a bare test environment never reaches a real runner).
 */
export const opSocketPath = (env: Env): string | undefined => {
  const base = env.XDG_STATE_HOME || (env.HOME ? join(env.HOME, ".local", "state") : undefined)
  return base === undefined ? undefined : join(base, "agent-board", "op", "op.sock")
}

/** Every `op://` value in a parsed config file, at any depth. */
export const opRefsIn = (value: unknown, into: Set<string> = new Set()): Set<string> => {
  if (isOpReference(value)) into.add(value)
  else if (Array.isArray(value)) for (const v of value) opRefsIn(v, into)
  else if (typeof value === "object" && value !== null) for (const v of Object.values(value)) opRefsIn(v, into)
  return into
}

/** The `op://` values the config file at `path` holds now; none when it cannot be read. */
export const configOpRefs = (path: string): ReadonlySet<string> => {
  try {
    return opRefsIn(Bun.TOML.parse(readFileSync(path, "utf8")))
  } catch {
    return new Set()
  }
}

/** A running share: `stop` closes it and removes the socket. */
export interface OpShare {
  readonly path: string
  readonly stop: () => void
}

/**
 * Answer this machine's agent-board processes on `path`: a reference `allowed` holds gets `read`'s
 * value (concurrent asks for one reference share one read); any other is refused. Replaces a socket
 * left by an earlier runner.
 */
export const serveOpShare = (options: {
  readonly path: string
  readonly allowed: () => ReadonlySet<string>
  readonly read: (ref: string) => Promise<Result.Result<string, string>>
}): OpShare => {
  const dir = dirname(options.path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  rmSync(options.path, { force: true })
  const reading = new Map<string, Promise<Result.Result<string, string>>>()
  const answer = async (ref: string): Promise<string> => {
    if (!isOpReference(ref) || !options.allowed().has(ref)) {
      return JSON.stringify({ error: `${ref} is not in the config file; the runner shares only the config file's op:// values` })
    }
    let read = reading.get(ref)
    if (read === undefined) {
      read = options.read(ref).finally(() => reading.delete(ref))
      reading.set(ref, read)
    }
    const r = await read
    return JSON.stringify(Result.isSuccess(r) ? { value: r.success } : { error: r.failure })
  }
  const server = Bun.listen<{ buffer: string; asked: boolean }>({
    unix: options.path,
    socket: {
      open(socket) {
        socket.data = { buffer: "", asked: false }
      },
      data(socket, chunk) {
        if (socket.data.asked) return
        socket.data.buffer += chunk.toString()
        const end = socket.data.buffer.indexOf("\n")
        if (end === -1) {
          if (socket.data.buffer.length > 4096) socket.end()
          return
        }
        socket.data.asked = true
        void answer(socket.data.buffer.slice(0, end)).then((line) => {
          socket.write(line + "\n")
          socket.end()
        })
      },
    },
  })
  chmodSync(options.path, 0o600)
  return {
    path: options.path,
    stop: () => {
      server.stop(true)
      rmSync(options.path, { force: true })
    },
  }
}

/**
 * What the runner does at start: read every `op://` value the config file at `configPath` holds, at
 * any depth and under any key (so a new key cannot be left out), in the one unlock, then share them
 * on this environment's socket. `failed` holds the reason for each reference that could not be read
 * (a process that needs it runs `op` itself); `share` is undefined when the environment names no
 * state folder, or when the socket could not be opened: then `shareFailed` says why, and `failed` is
 * still told. A reference added to the file later is read on its first ask.
 */
export const startOpShare = (options: {
  readonly configPath: string
  readonly env: Env
  readonly account?: string | undefined
}): { readonly share: OpShare | undefined; readonly failed: ReadonlyArray<string>; readonly shareFailed?: string } => {
  const { configPath, env, account } = options
  const values = new Map<string, string>()
  const failed: Array<string> = []
  for (const ref of configOpRefs(configPath)) {
    const read = readOpRef(ref, env, account)
    if (Result.isSuccess(read)) values.set(ref, read.success)
    else failed.push(read.failure)
  }
  const path = opSocketPath(env)
  if (path === undefined) return { share: undefined, failed }
  try {
    const share = serveOpShare({
      path,
      allowed: () => configOpRefs(configPath),
      read: async (ref) => {
        const known = values.get(ref)
        if (known !== undefined) return Result.succeed(known)
        const read = await readOpRefAsync(ref, env, account)
        if (Result.isSuccess(read)) values.set(ref, read.success)
        return read
      },
    })
    return { share, failed }
  } catch (cause) {
    // The reads above are done either way: their failures are not lost with the socket's.
    return { share: undefined, failed, shareFailed: cause instanceof Error ? cause.message : String(cause) }
  }
}

/** How long a process waits for the runner: as long as the runner's own `op read` may take, and a little. */
const askTimeoutMs = 65_000

/**
 * The value this machine's runner has for `ref`, or undefined when there is no runner, the socket is
 * not this user's, or the runner could not read it.
 */
export const askRunner = (ref: string, env: Env, timeoutMs: number = askTimeoutMs): Promise<string | undefined> => {
  const path = opSocketPath(env)
  if (path === undefined) return Promise.resolve(undefined)
  try {
    const info = statSync(path)
    if (!info.isSocket() || info.uid !== process.getuid?.()) return Promise.resolve(undefined)
  } catch {
    return Promise.resolve(undefined)
  }
  return new Promise((resolve) => {
    let said = ""
    let settled = false
    const finish = (value: string | undefined) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(undefined), timeoutMs)
    const parse = () => {
      try {
        const m = JSON.parse(said) as { value?: unknown }
        finish(typeof m.value === "string" && m.value !== "" ? m.value : undefined)
      } catch {
        finish(undefined)
      }
    }
    Bun.connect({
      unix: path,
      socket: {
        open(socket) {
          socket.write(ref + "\n")
        },
        data(_socket, chunk) {
          said += chunk.toString()
        },
        close: parse,
        end: parse,
        error: () => finish(undefined),
        connectError: () => finish(undefined),
      },
    }).catch(() => finish(undefined))
  })
}

/** Whether a runner answers on this environment's socket now (a socket file a dead runner left does not). */
export const runnerAnswers = (env: Env): Promise<boolean> => {
  const path = opSocketPath(env)
  if (path === undefined) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 1000)
    const done = (ok: boolean) => {
      clearTimeout(timer)
      resolve(ok)
    }
    Bun.connect({
      unix: path,
      socket: {
        open(socket) {
          socket.end()
          done(true)
        },
        data() {},
        error: () => done(false),
        connectError: () => done(false),
      },
    }).catch(() => done(false))
  })
}

/**
 * Wait, up to `waitMs`, for a runner that is starting to answer on its socket: it listens only after
 * it has read the config file's `op://` values (the one unlock). What `up` does after it starts the
 * runner and before the servers, which have nobody to unlock 1Password for them. False: no runner
 * answered in time.
 */
export const waitForRunner = async (env: Env, waitMs: number, everyMs = 250): Promise<boolean> => {
  const until = Date.now() + waitMs
  for (;;) {
    if (await runnerAnswers(env)) return true
    if (Date.now() >= until) return false
    await Bun.sleep(everyMs)
  }
}

/**
 * Before reading `ref`: take the runner's value for it, when this process has none yet and is not a
 * session, so the read that follows needs no `op`.
 */
export const primeOpRef = async (ref: string, env: Env): Promise<void> => {
  if (cachedOpValue(ref) !== undefined || inSession(env)) return
  const value = await askRunner(ref, env)
  if (value !== undefined) rememberOpValue(ref, value)
}
