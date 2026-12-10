/**
 * 1Password references in the config file: a secret value written `op://vault/item/field` is read
 * with `op read` when the settings load, once per process (cached), and kept Redacted. Errors name
 * the reference, never a value: `op` not installed, signed out or locked, item or field missing.
 *
 * A session never calls `op`: an unlock prompt (Touch ID) would hang it with nobody there. The
 * runner resolves each reference once and hands sessions the values in their environment (the token
 * as `AGENT_BOARD_TOKEN`; an agents `env` value under its own name); inside a session a reference
 * the environment does not cover is a refusal naming it.
 *
 * Outside a session, a process first asks this machine's runner (opShare.ts), which read the config
 * file's references when it started: so 1Password asks to be unlocked once per runner, not once per
 * agent-board process (the Rex palette, the HQ map, board serve, the owner's commands).
 *
 * When `op` is signed in to more than one account, the config file's `opAccount` (op's `--account`,
 * e.g. `my.1password.com`) says which to read from.
 */
import { Result } from "effect"
import { isOpReference } from "@agent-board/runner"

export { isOpReference }

/** The variable the runner hands a session the resolved token in, when the file's token is `op://`. */
export const tokenEnvName = "AGENT_BOARD_TOKEN"

/**
 * Whether this process runs inside a session: any of AGENT_BOARD_ROLE, AGENT_BOARD_TASK or
 * AGENT_BOARD_PROJECT is set, even empty.
 */
export const inSession = (env: Readonly<Record<string, string | undefined>> = process.env): boolean =>
  env.AGENT_BOARD_ROLE !== undefined || env.AGENT_BOARD_TASK !== undefined || env.AGENT_BOARD_PROJECT !== undefined

/** How long one `op read` may take; an unlock prompt nobody answers ends here. */
const timeoutMs = 60_000

/** The config file's `opAccount`, if it names one: which account `op` reads from. */
export const opAccountOf = (raw: unknown): string | undefined => {
  const account = typeof raw === "object" && raw !== null ? (raw as { opAccount?: unknown }).opAccount : undefined
  return typeof account === "string" && account !== "" ? account : undefined
}

/** Values read this process, by reference: `op` runs once per reference per process. */
const cache = new Map<string, string>()

/** Forget every value read: for tests. */
export const clearOpCache = (): void => cache.clear()

/** The value a reference was read as in this process, if it was; never calls `op`. */
export const cachedOpValue = (ref: string): string | undefined => cache.get(ref)

/** Keep a value read for this process by another way (the runner, opShare.ts), so `op` is not run for it. */
export const rememberOpValue = (ref: string, value: string): void => {
  cache.set(ref, value)
}

/** What `op`'s error says went wrong, as a reason naming the reference; never quotes a value. */
const classify = (ref: string, stderr: string, code: number | null): string => {
  const said = stderr.trim()
  if (/multiple accounts/i.test(said)) {
    return `op is signed in to more than one 1Password account, so ${ref} could not be read: set opAccount in config.toml (op's --account, e.g. my.1password.com)`
  }
  if (/not (currently )?signed in|sign ?in|session (has )?expired|locked|unlock|authoriz|authenticat|no accounts? configured/i.test(said)) {
    return `1Password is signed out or locked, so ${ref} could not be read: unlock the 1Password app or run \`op signin\`, then try again`
  }
  if (/isn't an item|isn't a field|not a field|no item|no field|does not have a field|could not find|not found|isn't a vault|no vault/i.test(said)) {
    return `${ref}: no such vault, item or field in 1Password`
  }
  // op's own message names the reference, never the value.
  const line = said.split("\n").find((l) => l.trim() !== "") ?? "no output"
  return `op read ${ref} failed (exit ${code ?? "?"}): ${line.slice(0, 300)}`
}

/** How to run `op read` for a reference, or why it cannot run. */
const opRead = (
  ref: string,
  env: Readonly<Record<string, string | undefined>>,
  account: string | undefined,
): Result.Result<{ readonly argv: Array<string>; readonly env: Record<string, string> }, string> => {
  if (inSession(env)) {
    return Result.fail(
      `${ref} is a 1Password reference, and a session never runs op: the runner hands sessions the value in their environment`,
    )
  }
  const op = Bun.which("op", { PATH: env.PATH ?? "" })
  if (op === null) return Result.fail(`op (the 1Password CLI) is not installed or not on the PATH, so ${ref} could not be read`)
  return Result.succeed({
    argv: [op, "read", "--no-newline", ...(account === undefined ? [] : ["--account", account]), ref],
    env: Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined)),
  })
}

/** What one finished `op read` gave: the value (now cached) or the reason it failed. */
const opResult = (
  ref: string,
  ended: { readonly signal: unknown; readonly code: number | null; readonly stdout: string; readonly stderr: string },
): Result.Result<string, string> => {
  if (ended.signal !== null && ended.signal !== undefined) {
    return Result.fail(`op read ${ref} did not finish within ${timeoutMs / 1000} seconds (is 1Password waiting to be unlocked?)`)
  }
  if (ended.code !== 0) return Result.fail(classify(ref, ended.stderr, ended.code))
  if (ended.stdout === "") return Result.fail(`${ref} is empty in 1Password`)
  cache.set(ref, ended.stdout)
  return Result.succeed(ended.stdout)
}

/**
 * Read an `op://` reference with `op read` (from `account`, when given), once per process. Inside a
 * session it refuses without running `op`. The error is a reason naming the reference.
 */
export const readOpRef = (
  ref: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  account?: string,
): Result.Result<string, string> => {
  const known = cache.get(ref)
  if (known !== undefined) return Result.succeed(known)
  const how = opRead(ref, env, account)
  if (Result.isFailure(how)) return Result.fail(how.failure)
  let proc: ReturnType<typeof Bun.spawnSync>
  try {
    proc = Bun.spawnSync(how.success.argv, { env: how.success.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: timeoutMs })
  } catch (cause) {
    return Result.fail(`could not run op to read ${ref}: ${cause instanceof Error ? cause.name : "spawn failed"}`)
  }
  return opResult(ref, {
    signal: proc.signalCode,
    code: proc.exitCode,
    stdout: proc.stdout?.toString() ?? "",
    stderr: proc.stderr?.toString() ?? "",
  })
}

/** `readOpRef` without blocking: for the runner, which keeps claiming while 1Password waits to be unlocked. */
export const readOpRefAsync = async (
  ref: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  account?: string,
): Promise<Result.Result<string, string>> => {
  const known = cache.get(ref)
  if (known !== undefined) return Result.succeed(known)
  const how = opRead(ref, env, account)
  if (Result.isFailure(how)) return Result.fail(how.failure)
  try {
    const proc = Bun.spawn(how.success.argv, { env: how.success.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: timeoutMs })
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    return opResult(ref, { signal: proc.signalCode, code, stdout, stderr })
  } catch (cause) {
    return Result.fail(`could not run op to read ${ref}: ${cause instanceof Error ? cause.name : "spawn failed"}`)
  }
}
