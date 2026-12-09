/**
 * The directory the runner puts first on every session's PATH, so `agent-board` in a session is the
 * runner's own code, never an older install elsewhere on PATH.
 *
 * - A compiled binary named `agent-board`: its own directory.
 * - Anything else (run from source as `bun packages/cli/src/main.ts`, or a binary under another
 *   name): a shim, `$XDG_STATE_HOME/agent-board/bin/<hash>/agent-board` (default
 *   `~/.local/state`), a two-line sh script that runs this same code. From source it runs bun with
 *   `--no-env-file`, so no `.env` in the session's checkout is read. The hash is of the script, so
 *   runners of different checkouts never share one and a session started by an earlier runner keeps
 *   its shim.
 */
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"

type Env = Readonly<Record<string, string | undefined>>

/** Whether this process is a compiled binary (its entry point is in bun's embedded file system). */
export const compiled = (): boolean => Bun.main.startsWith("/$bunfs/") || /^[A-Z]:\\~BUN\\/.test(Bun.main)

const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`

/** The command that runs this process's agent-board. */
export const ownCommand = (): ReadonlyArray<string> =>
  compiled() ? [process.execPath] : [process.execPath, "--no-env-file", join(import.meta.dir, "main.ts")]

/** The shim script for a command. */
export const shimScript = (command: ReadonlyArray<string>): string =>
  `#!/bin/sh\nexec ${command.map(quote).join(" ")} "$@"\n`

/** Write the shim for this command (when not already there) and return its directory. */
export const writeShim = (command: ReadonlyArray<string>, env: Env = process.env): string => {
  const script = shimScript(command)
  const hash = createHash("sha256").update(script).digest("hex").slice(0, 12)
  const dir = join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "agent-board", "bin", hash)
  const file = join(dir, "agent-board")
  const current = existsSync(file) ? readFileSync(file, "utf8") : undefined
  if (current !== script) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, script, { mode: 0o755 })
    chmodSync(tmp, 0o755)
    renameSync(tmp, file)
  }
  return dir
}

/** The directory to put first on every session's PATH (see the top of this file). */
export const sessionBinDir = (env: Env = process.env): string =>
  compiled() && basename(process.execPath) === "agent-board" ? dirname(process.execPath) : writeShim(ownCommand(), env)
